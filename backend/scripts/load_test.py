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


async def _sync_measurement(factory, game_id, seat_ids, *, sample: int = 25):
    """Measure the private-account path: snapshot build, publish and delivery.

    The incident's third cause was *how account state reached the client*. The
    requirement is now explicit: one complete, versioned snapshot per change, no
    per-participant REST polling, and no frame that leaves a slow client behind.
    Those are the three numbers measured here:

    ``snapshot_build_ms``
        Building one snapshot -- one valuation over the participant's own rows.
        This is the per-changed-account cost of a sync, i.e. the marginal cost of a
        fill. If this is O(participants) rather than O(1), the design is wrong.
    ``publish_ms``
        Writing the resulting frames into real ``ClientConnection`` queues through
        the real hub. Cost is a dict lookup plus ``put_nowait`` per participant; it
        must not grow with queue depth.
    ``websocket_latency_ms``
        Frame offered -> frame read by the client's own writer task, over the same
        hub, so it includes the queue and the writer's scheduling. Measured with
        headroom (a consumer is draining), then again with a deliberately backed-up
        consumer to report dropped frames instead of hiding them.
    ``REST requests avoided``
        The old design called ``/portfolio`` once per fill per participant. Counting
        the frames published against the requests that used to be issued makes the
        saving explicit rather than claimed.
    """
    import asyncio as _asyncio

    from sqlalchemy import select

    from app.models.game import Game
    from app.modules.accounting.sync import (
        build_account_snapshot,
        publish_pending_account_syncs,
        record_account_change,
    )
    from app.modules.realtime.hub import ClientConnection, RealtimeGameHub

    picked = seat_ids[: max(1, min(sample, len(seat_ids)))]
    build_latencies: list[float] = []
    async with factory() as session:
        async with session.begin():
            game = (await session.execute(select(Game).where(Game.id == game_id))).scalar_one()
            for pid in picked:
                started = time.perf_counter()
                await build_account_snapshot(session, game=game, participant_id=pid)
                build_latencies.append((time.perf_counter() - started) * 1000.0)

    # -- publish + delivery through the real hub ---------------------------
    async def run_publish(consumer_delay: float, queue_size: int, *, rounds: int = 1,
                          participants: list | None = None, drain_wait_sec: float = 10.0):
        hub = RealtimeGameHub()
        #: (connection id, time the writer task finished handing the frame to the
        #: socket). Paired with the per-connection offer timestamp below, this is the
        #: transport latency proper -- queue wait plus writer scheduling -- not the
        #: time the server spent *building* the snapshots, which would otherwise
        #: dominate and tell us nothing about the websocket path.
        delivered: list[tuple[int, float]] = []
        conns: list[ClientConnection] = []

        class Sink:
            def __init__(self, conn: ClientConnection) -> None:
                self.conn = conn

            async def send_text(self, _message: str) -> None:
                if consumer_delay:
                    await _asyncio.sleep(consumer_delay)
                delivered.append((id(self.conn), time.perf_counter()))

        target_seats = participants if participants is not None else seat_ids
        for pid in target_seats:
            conn = ClientConnection(
                websocket=None,  # replaced by the sink below
                user_id=pid,
                role="PLAYER",
                game_participant_id=pid,
                queue_size=queue_size,
            )
            conn.websocket = Sink(conn)
            conns.append(conn)
            await hub.register(game_id, conn)
            conn.start_writer()

        offs: dict[int, list[float]] = {}
        original_offer = ClientConnection.offer

        def timed_offer(self, raw_message: str) -> bool:
            offs.setdefault(id(self), []).append(time.perf_counter())
            return original_offer(self, raw_message)

        ClientConnection.offer = timed_offer  # type: ignore[method-assign]
        try:
            publish_started = None
            publish_ms = 0.0
            published = 0
            passes = 0
            for _round in range(rounds):
                async with factory() as session:
                    async with session.begin():
                        for pid in target_seats:
                            await record_account_change(
                                session, game_id=game_id, participant_id=pid, reason="LOAD_TEST"
                            )
                        if publish_started is None:
                            publish_started = time.perf_counter()
                        # The engine drains the outbox within a bounded budget per
                        # pass; the harness mirrors that, so it reports real per-pass
                        # cost and how many passes a full wave needs.
                        round_passes = 0
                        while round_passes < 20:
                            batch = await publish_pending_account_syncs(
                                session, game_id=game_id, hub=hub, phase="MAIN_TRADING",
                                game_elapsed_ms=1000, budget_ms=250.0,
                            )
                            round_passes += 1
                            passes += 1
                            published += batch
                            if batch == 0:
                                break
            if publish_started is not None:
                publish_ms = (time.perf_counter() - publish_started) * 1000.0
        finally:
            ClientConnection.offer = original_offer  # type: ignore[method-assign]

        # Give the writers a bounded window to drain, then measure.
        deadline = time.perf_counter() + drain_wait_sec
        while len(delivered) < published and time.perf_counter() < deadline:
            await _asyncio.sleep(0.005)
        # Pair each delivery with the offer that produced it, per connection: frames
        # for one client are delivered in order, so the i-th delivery consumed the
        # i-th offer.
        latencies: list[float] = []
        seen: dict[int, int] = {}
        for conn_id, at in delivered:
            offers = offs.get(conn_id) or []
            index = seen.get(conn_id, 0)
            if index < len(offers):
                latencies.append((at - offers[index]) * 1000.0)
            seen[conn_id] = index + 1
        stats = hub.stats()
        for conn in conns:
            await conn.close()
        return {
            "published": published,
            "latency_paired": len(latencies),
            "publish_passes": passes,
            "publish_ms": round(publish_ms, 2),
            "publish_ms_per_pass": round(publish_ms / max(1, passes), 2),
            "latency_ms": {
                "p50": _pct(latencies, 0.5),
                "p95": _pct(latencies, 0.95),
                "p99": _pct(latencies, 0.99),
                "max": round(max(latencies), 2) if latencies else 0.0,
            },
            "dropped_frames_total": stats["dropped_frames_total"],
            "pending_frames_total": stats["pending_frames_total"],
            "delivered": len(delivered),
        }

    healthy = await run_publish(consumer_delay=0.0, queue_size=256)
    # A consumer that cannot keep up: 250 ms per frame against a 4-frame queue, so
    # the burst genuinely overflows it. The requirement is that those frames are
    # *counted and dropped*, never buffered without bound and never allowed to hold
    # up the engine or the other participants.
    # Six ticks' worth of frames to fifty connections that cannot drain them: the
    # queue (4) must overflow and the overflow must be counted.
    # The consumer needs 2 s per frame; six publish rounds are offered in ~1.3 s, so
    # the 4-slot queue overflows and the overflow must be counted, not absorbed.
    slow = await run_publish(
        consumer_delay=2.0, queue_size=4, rounds=6, participants=seat_ids[:50],
        drain_wait_sec=3.0,
    )

    return {
        "snapshot_build_ms": {
            "p50": _pct(build_latencies, 0.5),
            "p95": _pct(build_latencies, 0.95),
            "max": round(max(build_latencies), 2) if build_latencies else 0.0,
            "sampled": len(build_latencies),
        },
        "healthy_client": healthy,
        "backed_up_client": slow,
        # What the old per-fill REST refresh would have cost for this one publish.
        "rest_calls_avoided": healthy["published"],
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

    # ------------------------------------------------------------------
    # SQL statement accounting, per tick.
    #
    # "The device feels slow" is untestable; "the tick issues N statements and
    # spends X ms in them" is not. Counting through SQLAlchemy's own `before_cursor_execute`
    # hook keeps the measurement inside the same engine the tick uses, so it counts the
    # real statements including the ones inside savepoints and the audit upserts.
    # ------------------------------------------------------------------
    from sqlalchemy import event
    import app.db.session as db_session

    sql_statements = 0
    sql_time_ms = 0.0

    def _before(conn, cursor, statement, params, context, executemany):
        conn.info["stmt_started"] = time.monotonic()

    def _after(conn, cursor, statement, params, context, executemany):
        nonlocal sql_statements, sql_time_ms
        sql_statements += 1
        started_at = conn.info.pop("stmt_started", None)
        if started_at is not None:
            sql_time_ms += (time.monotonic() - started_at) * 1000.0

    sync_engine = db_session._engine.sync_engine
    event.listen(sync_engine, "before_cursor_execute", _before)
    event.listen(sync_engine, "after_cursor_execute", _after)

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

    event.remove(sync_engine, "before_cursor_execute", _before)
    event.remove(sync_engine, "after_cursor_execute", _after)

    snapshot = runtime.metrics.snapshot()
    # Redis latency during the same measured window: the tick's frames go through
    # INCR + PUBLISH, so this is part of the tick's true cost, measured rather than
    # assumed.
    try:
        from app.core.redis_bus import redis_bus

        redis_ops = redis_bus.stats()
        snapshot["redis"] = {
            "p99": round(
                max((v.get("p99", 0.0) for v in redis_ops.get("operations", {}).values()), default=0.0),
                3,
            ),
            "operations": redis_ops.get("operations", {}),
            "total_calls": redis_ops.get("total_calls", 0),
        }
    except Exception:
        snapshot["redis"] = {"p99": 0.0, "operations": {}, "total_calls": 0}
    snapshot["harness_wall_sec"] = round(time.perf_counter() - started, 2)
    snapshot["ticks_requested"] = ticks
    snapshot["tick_budget_ms"] = TICK_INTERVAL_SEC * 1000.0
    snapshot["sql"] = {
        "statements_total": sql_statements,
        "statements_per_tick": round(sql_statements / max(1, ticks), 1),
        "sql_ms_per_tick": round(sql_time_ms / max(1, ticks), 1),
        "sql_share_of_work_pct": round(
            100.0 * (sql_time_ms / max(1, ticks)) / max(0.1, snapshot["tick_work_ms"]["p50"]), 1
        ),
    }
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

    print(f"  [{size}] measuring account sync...", flush=True)
    sync_stats = await _sync_measurement(factory, game_id, seat_ids)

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
        "sync": sync_stats,
        "tick": {
            "count": tick_stats["tick_count"],
            "period_ms": tick_stats["tick_period_ms"],
            "work_ms": tick_stats["tick_work_ms"],
            "phase_p50_ms": tick_stats["tick_phase_p50_ms"],
            "phase_p95_ms": tick_stats["tick_phase_p95_ms"],
            "phase_p99_ms": tick_stats.get("tick_phase_p99_ms"),
            "overruns": tick_stats["tick_overruns"],
            "skipped_ticks": tick_stats.get("skipped_ticks"),
            "skipped_ticks_recent": tick_stats.get("skipped_ticks_recent"),
            "broadcast_ms": tick_stats.get("broadcast_ms"),
            "redis": tick_stats.get("redis"),
            "broadcast_frames_last": tick_stats["broadcast_frames_last"],
            "candle_completions": tick_stats["candle_completions"],
            "websocket": tick_stats["websocket"],
            "harness_wall_sec": tick_stats["harness_wall_sec"],
            "sql": tick_stats.get("sql"),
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
        "## Account sync (PORTFOLIO_SNAPSHOT)",
        "",
        "| Participants | snapshot build p50/p95 ms | publish ms | WS latency p50/p95/p99 ms | dropped (healthy) | dropped (backed up) | REST calls avoided |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for row in results:
        sy = row.get("sync") or {}
        if not sy:
            continue
        build = sy["snapshot_build_ms"]
        healthy = sy["healthy_client"]
        slow = sy["backed_up_client"]
        lat = healthy["latency_ms"]
        lines.append(
            f"| {row['participants']} | {build['p50']}/{build['p95']} | {healthy['publish_ms']} "
            f"| {lat['p50']}/{lat['p95']}/{lat.get('p99', '-')} "
            f"| {healthy['dropped_frames_total']} | {slow['dropped_frames_total']} "
            f"| {sy['rest_calls_avoided']} |"
        )
    lines += [
        "",
        "`snapshot build` is the marginal cost of one participant's account changing --",
        "it must not grow with the number of participants. `publish` is the cost of",
        "offering one frame per changed account. The backed-up column is a client that",
        "cannot keep up: its frames are **dropped and counted**, never buffered without",
        "bound, and it never delays the tape.",
        "",
        "## Replay tick (the engine's own instrumentation)",
        "",
        "| Participants | Ticks | period p50/p95/p99 ms | work p50/p95/p99 ms | overruns "
        "| skipped (recent) | wall s | SQL stmts/tick | SQL ms/tick | SQL share of work "
        "| Redis p99 ms | WS delivery p95 ms |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for row in results:
        t = row["tick"]
        sql = t.get("sql") or {}
        ws = t.get("websocket") or {}
        redis = t.get("redis") or {}
        lines.append(
            f"| {row['participants']} | {t['count']} "
            f"| {t['period_ms']['p50']}/{t['period_ms']['p95']}/{t['period_ms'].get('p99', '-')} "
            f"| {t['work_ms']['p50']}/{t['work_ms']['p95']}/{t['work_ms'].get('p99', '-')} "
            f"| {t['overruns']} | {t.get('skipped_ticks_recent', '-')} | {t['harness_wall_sec']} "
            f"| {sql.get('statements_per_tick', '-')} | {sql.get('sql_ms_per_tick', '-')} "
            f"| {sql.get('sql_share_of_work_pct', '-')}% "
            f"| {redis.get('p99', 0.0)} | {ws.get('delivery_ms', {}).get('p95', 0.0)} |"
        )
    lines += [
        "",
        "`SQL stmts/tick` and `SQL ms/tick` come from a `before/after_cursor_execute`",
        "listener on the engine during the measured ticks -- every statement the tick",
        "issues, counted and timed. A tick's latency is made of its round trips: each",
        "statement pays a round trip and the previous one's sequential fsync, so a",
        "statement count that grows with participants (it once did: 206 / 305 / 507 at",
        "25 / 50 / 100 seats) is a tick whose cost scales with the number of people in",
        "the game. It should be flat in the participant count, because the work is",
        "per-instrument, not per-participant.",
    ]
    lines += [
        "",
        "The tick target is a 1000 ms period. `work p95` is the number that matters: if it",
        "approaches the period, the loop cannot keep time and every participant sees a",
        "stale tape. `overruns` counts periods that exceeded the target; `skipped (recent)`",
        "is the slots the timer dropped inside its rolling 60-tick window, so a recovery is",
        "visible and not hidden by a lifetime counter. `Redis p99 ms` is the worst rolling",
        "p99 across Redis operations (INCR/PUBLISH on the broadcast path, the rate limiter).",
        "`WS delivery p95 ms` is offer-to-socket-write across every connection: this tick",
        "harness drives the engine with no WebSocket clients attached, so it reads 0.0 here;",
        "the account-sync table above measures the same path with real connections.",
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
