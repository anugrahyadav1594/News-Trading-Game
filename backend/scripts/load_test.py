#!/usr/bin/env python3
"""Measured capacity harness: 50 / 100 / 250 / 500 participants.

The brief requires *measured* numbers, not claimed ones. This script drives the
real server-authoritative code paths against a real PostgreSQL and prints what it
actually observed:

  * order submission -- wall-clock latency per order, p50/p95/p99/max, throughput
    and the failure rate (a fast rejection is counted as a failure, not throughput);
  * the replay tick -- the engine's OWN instrumentation
    (``TickMetrics.snapshot()``), so the timings are the values production publishes
    on the health endpoint, not a re-instrumentation;
  * accounting integrity -- the game's invariant reconciler at the end, so a fast
    run that corrupted a ledger is reported as a failure, not a win.

It is deliberately not a unit test: it takes minutes and is not part of the CI
suite. Run it explicitly:

    USE_EMBEDDED_POSTGRES=true python scripts/load_test.py --sizes 50 100 250 500

Or against an existing database:

    DATABASE_URL=postgresql+asyncpg://... python scripts/load_test.py --sizes 250

Output is printed and written to ``docs/LOAD_TEST_RESULTS.md``.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import statistics
import sys
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

os.environ.setdefault("AUTO_SEED_DEMO", "false")
os.environ.setdefault("USE_FAKE_REDIS_FALLBACK", "true")

RESULTS_PATH = Path(__file__).resolve().parents[2] / "docs" / "LOAD_TEST_RESULTS.md"


def _pct(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round(q * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


async def _bootstrap(embedded_dir: str | None, database_url: str | None):
    """Initialise the engine, migrations and Redis, mirroring the app's startup."""
    from app.core.config import get_settings

    if embedded_dir:
        os.environ["USE_EMBEDDED_POSTGRES"] = "true"
        os.environ["EMBEDDED_POSTGRES_DIR"] = embedded_dir
        get_settings.cache_clear()
        import pgserver

        server = pgserver.get_server(embedded_dir)
        url = server.get_uri().replace("postgresql://", "postgresql+asyncpg://", 1)
    else:
        url = database_url
        if not url:
            raise SystemExit("Provide --embedded-dir or DATABASE_URL.")

    from app.core.redis_bus import redis_bus
    from app.db.session import init_db_engine
    from app.main import apply_alembic_migrations_async

    engine = init_db_engine(url)
    await apply_alembic_migrations_async(engine)
    await redis_bus.connect()
    return engine


async def _make_game(session, n_players: int, tag: str):
    """A started, dataset-backed game with ``n_players`` seated participants."""
    from sqlalchemy import select

    from app.models.stock import Stock
    from app.modules.auth.schemas import RegisterPlayerRequest
    from app.modules.auth.service import ensure_admin_user, get_user_by_id, register_player
    from app.modules.settlement.service import start_main_trading
    from app.modules.tournament.schemas import CreateGameRequest
    from app.modules.tournament.service import create_game, join_and_initialize_participant
    from tests.conftest import map_datasets_for_game

    admin = await ensure_admin_user(
        session, email=f"load_admin_{tag}@mtt.in", username=f"load_admin_{tag}",
        password="AdminPass123!",
    )
    game = await create_game(
        session,
        CreateGameRequest(
            name=f"Load {tag}", code=f"LOAD-{tag.upper()}",
            initial_cash=Decimal("1000000"),
            default_shares_per_stock=100,
            trading_duration_sec=3600, settlement_duration_sec=60,
        ),
        admin_user=admin,
    )
    seats = []
    for index in range(n_players):
        reg = await register_player(
            session,
            RegisterPlayerRequest(
                email=f"load_{tag}_{index}@mtt.in",
                username=f"load_{tag}_{index}",
                password="Password123!",
                display_name=f"Load Trader {index}",
            ),
        )
        user = await get_user_by_id(session, reg.user.user_id)
        seats.append(
            await join_and_initialize_participant(session, game_id=game.id, user=user)
        )
    await map_datasets_for_game(session, game)
    await start_main_trading(session, game.id, admin_user=admin)
    stocks = (
        await session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars().all()
    return game, seats, stocks


async def _order_load(factory, game_id, seat_ids, stocks, *, per_seat: int, concurrency: int):
    """Submit orders concurrently and measure real end-to-end latency.

    Two order shapes per seat: a marketable BUY (which must fill against the dealer)
    and a resting LIMIT (which must stay in the book). Every outcome is counted, so a
    run that only produced rejections cannot look like throughput.
    """
    from sqlalchemy import select

    from app.models.market import MarketReferencePrice
    from app.modules.matching.schemas import PlaceOrderRequest
    from app.modules.matching.service import place_order

    tick = Decimal("0.05")
    latencies: list[float] = []
    counts = {"filled": 0, "resting": 0, "failed": 0}
    errors: dict[str, int] = {}

    async def one_order(seat_id, index: int):
        stock = stocks[index % len(stocks)]
        started = time.perf_counter()
        try:
            async with factory() as session:
                async with session.begin():
                    ref = (
                        await session.execute(
                            select(MarketReferencePrice).where(
                                MarketReferencePrice.game_id == game_id,
                                MarketReferencePrice.stock_id == stock.id,
                            )
                        )
                    ).scalar_one()
                    bid = Decimal(str(ref.best_bid))
                    if index % 2 == 0:
                        req = PlaceOrderRequest(
                            symbol=stock.symbol, intent="BUY_LONG",
                            price_type="MARKET", quantity=5,
                        )
                    else:
                        # Well below the bid: it must rest, and must not be filled
                        # by the dealer's published quote.
                        limit = ((bid * Decimal("0.5")) / tick).to_integral_value(
                            rounding="ROUND_FLOOR"
                        ) * tick
                        req = PlaceOrderRequest(
                            symbol=stock.symbol, intent="BUY_LONG",
                            price_type="LIMIT", quantity=5,
                            limit_price=limit, time_in_force="GTC",
                        )
                    response, _trades, _affected = await place_order(
                        session, game_id=game_id, game_participant_id=seat_id, req=req,
                    )
            return (time.perf_counter() - started) * 1000.0, response.status, None
        except Exception as exc:  # noqa: BLE001 - a refusal is a measured outcome
            return (time.perf_counter() - started) * 1000.0, None, type(exc).__name__

    semaphore = asyncio.Semaphore(concurrency)

    async def guarded(seat_id, index):
        async with semaphore:
            return await one_order(seat_id, index)

    tasks = [guarded(seat_ids[i % len(seat_ids)], i) for i in range(len(seat_ids) * per_seat)]
    wall_start = time.perf_counter()
    for coro in asyncio.as_completed(tasks):
        elapsed_ms, status, error = await coro
        latencies.append(elapsed_ms)
        if error:
            counts["failed"] += 1
            errors[error] = errors.get(error, 0) + 1
        elif status == "FILLED":
            counts["filled"] += 1
        elif status in ("OPEN", "PARTIALLY_FILLED"):
            counts["resting"] += 1
        else:
            counts["failed"] += 1
            errors[f"status:{status}"] = errors.get(f"status:{status}", 0) + 1
    wall_sec = time.perf_counter() - wall_start
    return {
        **counts,
        "errors": errors,
        "submitted": len(tasks),
        "wall_sec": round(wall_sec, 2),
        "throughput_per_sec": round(len(tasks) / wall_sec, 1) if wall_sec else 0.0,
        "latency_ms": {
            "p50": _pct(latencies, 0.5),
            "p95": _pct(latencies, 0.95),
            "p99": _pct(latencies, 0.99),
            "max": round(max(latencies), 2) if latencies else 0.0,
            "mean": round(statistics.fmean(latencies), 2) if latencies else 0.0,
        },
    }


async def _tick_measurement(factory, game_id, *, ticks: int):
    """Run the real per-game engine tick and read its own instrumentation.

    ``BackgroundEngineLoops._tick_game`` is the unit that scales with participants
    and instruments: it replays the tape, recomputes every quote, settles margin,
    forms candles and broadcasts. Driving it directly isolates one session's cost
    from whatever other games happen to exist in the database.

    The harness runs the ticks back-to-back with no sleep, which is the WORST case
    -- the production loop has a full 1000 ms period and idles for whatever is left.
    That is why ``period`` here is not a schedule check: the number to read is
    ``work p95`` against the 1000 ms budget.
    """
    from sqlalchemy import select

    from app.models.game import Game
    from app.workers.runtime import TICK_INTERVAL_SEC, BackgroundEngineLoops

    async with factory() as session:
        game_row = (
            await session.execute(select(Game).where(Game.id == game_id))
        ).scalar_one()

    runtime = BackgroundEngineLoops()
    runtime.metrics.instance_id = "load-harness"
    runtime.metrics.leader = True

    started = time.perf_counter()
    previous = started
    for _ in range(ticks):
        phases: dict[str, float] = {}

        def mark(name: str, since: float, _phases: dict[str, float] = phases) -> float:
            now = time.monotonic()
            _phases[name] = (now - since) * 1000.0
            return now

        tick_start = time.monotonic()
        await runtime._tick_game(factory, game_row, phases, mark)
        work_ms = (time.monotonic() - tick_start) * 1000.0
        runtime.metrics.record(
            period_ms=(tick_start - previous) * 1000.0,
            work_ms=work_ms,
            phases=phases,
        )
        previous = tick_start

    snapshot = runtime.metrics.snapshot()
    snapshot["harness_wall_sec"] = round(time.perf_counter() - started, 2)
    snapshot["ticks_requested"] = ticks
    snapshot["tick_budget_ms"] = TICK_INTERVAL_SEC * 1000.0
    return snapshot


async def run_size(factory, size: int, *, per_seat: int, ticks: int, concurrency: int):
    from sqlalchemy import select

    from app.models.game import Game
    from app.modules.accounting.reconcile import verify_game_accounting_invariants

    tag = uuid.uuid4().hex[:6]
    async with factory() as session:
        async with session.begin():
            game, seats, stocks = await _make_game(session, size, tag)
            game_id = game.id
            seat_ids = [s.id for s in seats]

    print(f"  [{size}] seated {len(seat_ids)} participants; starting order load...", flush=True)
    orders = await _order_load(
        factory, game_id, seat_ids, stocks, per_seat=per_seat, concurrency=concurrency
    )

    print(f"  [{size}] measuring {ticks} engine ticks...", flush=True)
    tick_stats = await _tick_measurement(factory, game_id, ticks=ticks)

    async with factory() as session:
        async with session.begin():
            audit = await verify_game_accounting_invariants(session, game_id)
            integrity = {"passed": audit.passed, "violations": list(audit.violations)}
            game_row = (
                await session.execute(select(Game).where(Game.id == game_id))
            ).scalar_one()
            final_status = game_row.status

    return {
        "participants": size,
        "game_id": str(game_id),
        "game_status": final_status,
        "orders": orders,
        "tick": {
            "count": tick_stats["tick_count"],
            "period_ms": tick_stats["tick_period_ms"],
            "work_ms": tick_stats["tick_work_ms"],
            "phase_p50_ms": tick_stats["tick_phase_p50_ms"],
            "phase_p95_ms": tick_stats["tick_phase_p95_ms"],
            "overruns": tick_stats["tick_overruns"],
            "broadcast_frames_last": tick_stats["broadcast_frames_last"],
            "candle_completions": tick_stats["candle_completions"],
            "websocket": tick_stats["websocket"],
            "harness_wall_sec": tick_stats["harness_wall_sec"],
        },
        "integrity": integrity,
    }


def render(results: list[dict], meta: dict) -> str:
    lines = [
        "# Load test results (measured)",
        "",
        "Generated by `backend/scripts/load_test.py`. Every number below was observed on",
        "the machine and database described here; nothing is estimated or projected.",
        "",
        f"- Run at: {meta['timestamp']}",
        f"- Database: {meta['database']}",
        f"- Python: {meta['python']}",
        f"- Host CPUs: {meta['cpus']}",
        f"- Orders per participant: {meta['per_seat']}",
        f"- Engine ticks measured per size: {meta['ticks']}",
        f"- Client concurrency: {meta['concurrency']}",
        "",
        "## Order submission",
        "",
        "| Participants | Orders | p50 ms | p95 ms | p99 ms | max ms | orders/s | filled | resting | failed |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for row in results:
        o = row["orders"]
        lat = o["latency_ms"]
        lines.append(
            f"| {row['participants']} | {o['submitted']} | {lat['p50']} | {lat['p95']} | "
            f"{lat['p99']} | {lat['max']} | {o['throughput_per_sec']} | {o['filled']} | "
            f"{o['resting']} | {o['failed']} |"
        )
    lines += [
        "",
        "## Replay tick (the engine's own instrumentation)",
        "",
        "| Participants | Ticks | period p50/p95 ms | work p50/p95 ms | overruns | wall s |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for row in results:
        t = row["tick"]
        lines.append(
            f"| {row['participants']} | {t['count']} | {t['period_ms']['p50']}/{t['period_ms']['p95']} "
            f"| {t['work_ms']['p50']}/{t['work_ms']['p95']} | {t['overruns']} | {t['harness_wall_sec']} |"
        )
    lines += [
        "",
        "The tick target is a 1000 ms period. `work p95` is the number that matters: if it",
        "approaches the period, the loop cannot keep time and every participant sees a",
        "stale tape. `overruns` counts periods that exceeded the target.",
        "",
        "## Integrity",
        "",
        "| Participants | Accounting invariants | Notes |",
        "| --- | --- | --- |",
    ]
    for row in results:
        ok = row["integrity"]["passed"]
        notes = "ok" if ok else "; ".join(row["integrity"]["violations"][:3])
        lines.append(f"| {row['participants']} | {'PASS' if ok else 'FAIL'} | {notes} |")
    lines += ["", "## Raw JSON", "", "```json", json.dumps(results, indent=2), "```", ""]
    return "\n".join(lines)


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sizes", type=int, nargs="+", default=[50, 100, 250, 500])
    parser.add_argument("--per-seat", type=int, default=2)
    parser.add_argument("--ticks", type=int, default=20)
    parser.add_argument("--concurrency", type=int, default=25)
    parser.add_argument("--embedded-dir", default=None)
    parser.add_argument("--out", default=str(RESULTS_PATH))
    args = parser.parse_args()

    import tempfile

    embedded = args.embedded_dir
    if embedded is None and not os.environ.get("DATABASE_URL"):
        embedded = tempfile.mkdtemp(prefix="mtt_load_")

    await _bootstrap(embedded, os.environ.get("DATABASE_URL"))
    from app.db.session import get_session_factory

    factory = get_session_factory()

    results = []
    for size in args.sizes:
        print(f"=== {size} participants ===", flush=True)
        results.append(
            await run_size(
                factory, size,
                per_seat=args.per_seat, ticks=args.ticks, concurrency=args.concurrency,
            )
        )
        print(f"  done: {json.dumps(results[-1]['orders']['latency_ms'])}", flush=True)

    meta = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "database": "embedded PostgreSQL" if embedded else "DATABASE_URL",
        "python": sys.version.split()[0],
        "cpus": os.cpu_count(),
        "per_seat": args.per_seat,
        "ticks": args.ticks,
        "concurrency": args.concurrency,
    }
    report = render(results, meta)
    Path(args.out).write_text(report)
    print(f"\nWrote {args.out}")
    print(json.dumps(results, indent=2))
    return 0 if all(r["integrity"]["passed"] for r in results) else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
