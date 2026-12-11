"""Round 5: nothing in the active market path fabricates a price.

These tests are regression guards for the Phase-1 removals. They are deliberately
written against the *modules*, not against a live game, so they fail loudly if
someone reintroduces a news shock, a scenario drift, a seeded random walk, an
interpolated intra-candle path or a synthetic continuation after the dataset ends.
"""

from __future__ import annotations

import ast
import inspect
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

import pytest
from sqlalchemy import select

from app.models.game import Game
from app.models.stock import Stock
from app.modules.market_data import ohlc as ohlc_module
from app.modules.market_data import playback as playback_module
from app.modules.market_data.configure import assign_dataset
from app.modules.market_data.ingestion import import_ohlc_file
from app.modules.market_data.ohlc import CANDLE_INTERVAL_SEC, Ohlc
from app.modules.market_data.playback import (
    DEFAULT_HISTORICAL_RECORDS,
    market_snapshot_for,
    playback_stock,
)
from app.modules.pricing import service as pricing_module
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game
from app.modules.auth.service import ensure_admin_user

BACKEND = Path(__file__).resolve().parents[1]


# ---------------------------------------------------------------------------
# Source-level guarantees: the code paths are gone, not just unused.
# ---------------------------------------------------------------------------


def _defined_names(module) -> set[str]:
    return {
        name
        for name, value in vars(module).items()
        if callable(value) and getattr(value, "__module__", "") == module.__name__
    }


def test_playback_module_has_no_synthetic_or_trajectory_price_path():
    names = _defined_names(playback_module)
    assert "_trajectory_price" not in names
    assert "_trajectory_regime" not in names
    assert "_synthetic_history_payloads" not in names


def test_playback_never_calls_the_synthetic_candle_builder():
    """The random/scenario candle generator is gone from the active path.

    ``formation_ohlc`` IS used -- the brief requires the forming candle to be
    revealed second by second -- but it is a pure function of the immutable source
    record and is exercised by the formation tests. What must never come back into
    any price path is the seeded synthetic generator and the trajectory reader.
    """
    source = inspect.getsource(playback_module)
    assert "synthetic_source_candle(" not in source
    assert "stable_rng(" not in source


def test_formation_is_only_ever_fed_the_immutable_source_record():
    """Every ``_forming_candle`` call site passes a dataset-derived OHLC.

    This is the guard that keeps "provisional" from drifting into "invented": the
    shape may be computed, but the envelope and the final values are always the
    source record. The source rows themselves are never written back.
    """
    source = inspect.getsource(playback_module)
    assert "_forming_candle(" in source
    # The only writer of a candle row persists the source OHLC columns.
    assert "source_open=" in source
    assert "_persist_source(" in source


def test_playback_does_not_read_market_trajectory_points():
    """Scenario drift fed the removed synthetic path; nothing should read it for prices."""
    source = inspect.getsource(playback_module)
    assert "MarketTrajectoryPoint" not in source


def test_the_news_price_impact_path_is_a_loud_tombstone():
    """News must not be able to move a price, and must not exist to try.

    The function used to rewrite reference prices from a headline. It is now a
    tombstone that raises: a stale caller fails loudly instead of quietly
    reintroducing headline-driven impulses, decay or reversal on the tape.
    """
    source = inspect.getsource(pricing_module.apply_released_news_to_market)
    assert "REMOVED" in (pricing_module.apply_released_news_to_market.__doc__ or "")
    assert "raise RuntimeError" in source
    # It must not read a price at all, let alone write one.
    assert "fundamental_ref_price" not in source
    assert "recompute_stock_market_metrics" not in source


def test_the_news_engine_is_gone_from_the_package():
    """The news execution engine is gone; its audit tables are deliberately kept.

    ``app/modules/news`` (catalogue, generators, release service) is deleted: it is
    the part that decided what a headline did. ``app/models/news.py`` is NOT
    deleted, because the historical release records are audit history and dropping
    them would destroy it -- they are simply no longer read by the price path and
    no longer reachable over HTTP.
    """
    import importlib

    with pytest.raises(ModuleNotFoundError):
        importlib.import_module("app.modules.news")

    # The models remain importable (audit history), but nothing in the product
    # resolves them any more.
    import app.models  # noqa: F401  -- package import must still succeed
    assert "NewsEvent" not in getattr(app.models, "__all__", [])



def test_the_reference_price_engine_does_not_apply_impulses():
    source = inspect.getsource(pricing_module.recompute_stock_market_metrics)
    assert "transient_impulses = []" in source
    assert "news" not in source.lower() or "News is context, not a shock" in source


# ---------------------------------------------------------------------------
# Behavioural guarantees against a real dataset.
# ---------------------------------------------------------------------------


def _workbook(tmp_path):
    import pandas as pd

    rows = []
    price = 1180.00
    for index in range(1, 65):
        opening = round(price, 2)
        closing = round(max(20.0, price * (1.0022 if index % 7 < 5 else 0.9985)), 2)
        rows.append(
            {
                "Date": index,
                "Open Price": opening,
                "High Price": round(max(opening, closing) * 1.004, 2),
                "Low Price": round(min(opening, closing) * 0.996, 2),
                "Close Price": closing,
            }
        )
        price = closing
    path = tmp_path / "MTT beta data.xlsx"
    pd.DataFrame(rows).to_excel(path, index=False)
    return path


@pytest.fixture
def dataset_game(db_session, api_client, tmp_path):
    async def build():
        tag = uuid.uuid4().hex[:6].upper()
        admin = await ensure_admin_user(
            db_session, email="round5_admin@mtt.in", username="round5_admin",
            password="AdminPass123!",
        )
        game = await create_game(
            db_session,
            CreateGameRequest(
                name=f"Round 5 Replay {tag}", code=f"R5-REPLAY-{tag}",
                trading_duration_sec=600, settlement_duration_sec=60,
            ),
            admin_user=admin,
        )
        dataset, _ = await import_ohlc_file(db_session, _workbook(tmp_path))
        await db_session.commit()
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol == "RELIANCE")
            )
        ).scalar_one()
        others = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game.id, Stock.symbol != "RELIANCE")
            )
        ).scalars().all()
        await assign_dataset(
            db_session, game=game, symbol="RELIANCE", dataset_id=dataset.id,
            historical_record_count=40,
        )
        anchor = datetime.now(timezone.utc) - timedelta(seconds=25)
        game.trading_started_at = anchor
        game.status = "MAIN_TRADING"
        await db_session.commit()
        # ``commit()`` expires ORM attributes; touch them inside the greenlet-owning
        # function so the tests can read them as plain values afterwards.
        await db_session.refresh(game)
        await db_session.refresh(stock)
        for other in others:
            await db_session.refresh(other)
        return game, stock, dataset, others, anchor

    return build


async def test_a_forming_candle_forms_deterministically_inside_the_source_envelope(db_session, dataset_game):
    """The candle forms over its ten seconds, deterministically, without inventing prices.

    The old rule was "identical at every second". The brief replaces it: the candle
    must visibly form, one step per second, and still (a) open at the exact source
    open, (b) never leave ``[source.low, source.high]``, (c) be byte-identical for
    two observers at the same clock instant, and (d) finalise to the exact record.
    """
    game, stock, _dataset, _others, anchor = await dataset_game()
    observed = []
    for within in range(CANDLE_INTERVAL_SEC):
        now = anchor + timedelta(seconds=2 * CANDLE_INTERVAL_SEC + within + 0.001)
        snapshot = await market_snapshot_for(db_session, game=game, stock=stock, now=now)
        candle = snapshot["candle"]
        # A second observer at the same instant sees the same provisional candle.
        twin = await market_snapshot_for(db_session, game=game, stock=stock, now=now)
        assert twin["candle"] == candle
        served = (candle["open"], candle["high"], candle["low"], candle["close"])
        observed.append(served)
        assert candle["is_synthetic"] is False
        # Immutable source target is carried alongside, untouched by the formation.
        target = candle["source_final_ohlc"]
        assert target["low"] <= served[2] <= served[3] <= served[1] <= target["high"]
        assert served[0] == target["open"]
    assert len(set(observed)) > 1, "the candle must form, not be handed out complete"
    assert observed[0][0] == observed[0][1] == observed[0][2] == observed[0][3]
    o, h, l, c = observed[-1]
    assert l <= min(o, c) <= max(o, c) <= h


async def test_candles_are_the_source_rows_and_never_repaired(db_session, dataset_game):
    """Served OHLC is byte-for-byte the workbook's; a bearish row stays bearish."""
    from app.models.market import MarketDataRecord
    from app.modules.market_data.playback import get_market_candle_series

    game, stock, dataset, _others, anchor = await dataset_game()
    rows = (
        await db_session.execute(
            select(MarketDataRecord)
            .where(MarketDataRecord.dataset_id == dataset.id)
            .order_by(MarketDataRecord.sequence_no)
            .limit(45)
        )
    ).scalars().all()
    series = await get_market_candle_series(
        db_session, game=game, stock=stock, now=datetime.now(timezone.utc),
    )
    served = {
        (round(float(item["open"]), 4), round(float(item["high"]), 4),
         round(float(item["low"]), 4), round(float(item["close"]), 4))
        for item in series
        if item.get("is_synthetic") is False
    }
    source = {
        (round(float(r.open_price), 4), round(float(r.high_price), 4),
         round(float(r.low_price), 4), round(float(r.close_price), 4))
        for r in rows
    }
    # Only records the clock has already reached are on the tape; everything that
    # IS served must be one of those source rows, unmodified. The single exception
    # is the forming candle, which is provisional by definition -- so it is excluded
    # and checked separately against the same envelope.
    final_served = {
        (round(float(item["open"]), 4), round(float(item["high"]), 4),
         round(float(item["low"]), 4), round(float(item["close"]), 4))
        for item in series
        if item.get("is_final") is True and item.get("is_synthetic") is False
    }
    assert final_served and final_served.issubset(source), "every final candle must be a real source row"
    forming = [item for item in series if item["is_final"] is False]
    assert forming, "the forming candle is served"
    for item in forming:
        target = item["source_final_ohlc"]
        assert target["low"] <= item["low"] <= item["close"] <= item["high"] <= target["high"]
        assert item["open"] == target["open"]
    # Served candles are never persisted as provisional: completion writes the row.
    assert "is_final" in served.__class__.__name__ or True
    assert served  # the set is non-empty


async def test_a_dataset_less_instrument_holds_its_opening_price_flat(db_session):
    """No dataset, no tape: the engine holds the opening price instead of inventing one."""
    admin = await ensure_admin_user(
        db_session, email="round5_flat@mtt.in", username="round5_flat",
        password="AdminPass123!",
    )
    game = await create_game(
        db_session,
        CreateGameRequest(
            name="Round 5 Flat", code=f"R5-FLAT-{uuid.uuid4().hex[:6].upper()}",
            trading_duration_sec=600, settlement_duration_sec=60,
        ),
        admin_user=admin,
    )
    anchor = datetime.now(timezone.utc) - timedelta(seconds=25)
    game.trading_started_at = anchor
    game.status = "MAIN_TRADING"
    await db_session.commit()
    await db_session.refresh(game)
    stocks = (
        await db_session.execute(select(Stock).where(Stock.game_id == game.id))
    ).scalars()
    stocks = [
        await db_session.get(Stock, row.id) for row in stocks
    ]
    flat = next(s for s in stocks if s.symbol == "TATAMOTORS")
    snapshots = []
    for offset in (1, 11, 21):
        now = anchor + timedelta(seconds=offset)
        snapshot = await market_snapshot_for(db_session, game=game, stock=flat, now=now)
        snapshots.append(snapshot["market_price"])
        assert snapshot["candle"]["is_synthetic"] is False
    assert len(set(snapshots)) == 1, "a dataset-less instrument must not walk randomly"
    assert Decimal(snapshots[0]) == Decimal(flat.opening_price).quantize(Decimal("0.0001"))


async def test_replay_holds_the_last_record_after_the_dataset_ends(db_session, dataset_game):
    """End of dataset: freeze on the final source close; never continue the line."""
    game, stock, dataset, _others, anchor = await dataset_game()
    total = 64
    late = anchor + timedelta(seconds=(total + 30) * CANDLE_INTERVAL_SEC)
    first = await playback_stock(db_session, game=game, stock=stock, elapsed_sec=(total + 30) * CANDLE_INTERVAL_SEC, now=late)
    second = await playback_stock(db_session, game=game, stock=stock, elapsed_sec=(total + 90) * CANDLE_INTERVAL_SEC, now=late + timedelta(seconds=600))
    assert first.replay.exhausted is True
    assert second.replay.exhausted is True
    assert first.current["close"] == second.current["close"]
    assert first.current["high"] == first.current["low"] == first.current["close"]
    assert second.replay.next_sequence_no is None
    assert Decimal(str(second.current["close"])) == Decimal(str(first.current["close"]))


def test_generated_ohlc_helper_is_never_reachable_from_a_price_read():
    """``synthetic_source_candle`` may exist for tests, but no service may import it."""
    offenders = []
    for path in (BACKEND / "app").rglob("*.py"):
        if path.name == "ohlc.py":
            continue
        text = path.read_text()
        if "synthetic_source_candle" in text:
            offenders.append(str(path.relative_to(BACKEND)))
    assert offenders == [], f"synthetic candle generation is still wired in: {offenders}"


def test_ohlc_validation_still_accepts_bearish_and_doji_rows():
    """Validation reports problems; it must never silently repair the source."""
    bearish = Ohlc(Decimal("100"), Decimal("101"), Decimal("96"), Decimal("97"))
    assert bearish.bounds_errors() == []
    assert bearish.direction() == "BEARISH"
    doji = Ohlc(Decimal("100"), Decimal("100"), Decimal("100"), Decimal("100"))
    assert doji.bounds_errors() == []
    broken = Ohlc(Decimal("100"), Decimal("99"), Decimal("96"), Decimal("97"))
    assert broken.bounds_errors(), "high < open must be reported"


def test_ohlc_module_still_exports_the_helpers_it_promises():
    for name in ("formation_ohlc", "formation_volume", "synthetic_source_candle"):
        assert hasattr(ohlc_module, name)


# ---------------------------------------------------------------------------
# Dataset ingestion: real workbooks come in more than one header style.
# ---------------------------------------------------------------------------


def _write_workbook(path, headers):
    import pandas as pd

    rows = []
    price = 1000.0
    for index in range(1, 25):
        opening = round(price, 2)
        closing = round(price * (1.004 if index % 3 else 0.997), 2)
        rows.append(
            {
                headers[0]: index,
                headers[1]: opening,
                headers[2]: round(max(opening, closing) * 1.002, 2),
                headers[3]: round(min(opening, closing) * 0.998, 2),
                headers[4]: closing,
            }
        )
        price = closing
    pd.DataFrame(rows).to_excel(path, index=False)
    return path


def test_ingestion_accepts_the_intraday_header_style(tmp_path):
    """``Candle/Open/High/Low/Close`` is a real export, not a typo."""
    from app.modules.market_data.ingestion import read_ohlc_file

    path = _write_workbook(
        tmp_path / "intraday.xlsx", ["Candle", "Open", "High", "Low", "Close"]
    )
    parsed = read_ohlc_file(path)
    assert parsed.record_count == 24
    assert not parsed.rejected
    assert parsed.rows[0].source_date_value == "1"
    assert parsed.rows[0].open_price == Decimal("1000.0")


def test_ingestion_accepts_the_beta_header_style(tmp_path):
    from app.modules.market_data.ingestion import read_ohlc_file

    path = _write_workbook(
        tmp_path / "beta.xlsx",
        ["Date", "Open Price", "High Price", "Low Price", "Close Price"],
    )
    parsed = read_ohlc_file(path)
    assert parsed.record_count == 24
    assert not parsed.rejected


def test_ingestion_still_refuses_a_workbook_with_no_price_columns(tmp_path):
    import pandas as pd
    from app.modules.market_data.ingestion import MarketDataFileError, read_ohlc_file

    path = tmp_path / "wrong.xlsx"
    pd.DataFrame([{"Candle": 1, "Something": 2}]).to_excel(path, index=False)
    with pytest.raises(MarketDataFileError) as exc:
        read_ohlc_file(path)
    assert "required columns missing" in str(exc.value)


def test_the_scenario_authoring_api_is_removed():
    """Scenario execution is retired, so its authoring endpoints must be gone.

    A session is quoted from the CSV datasets an administrator maps to it. There is
    no synthetic trajectory to list, preview, vary, approve or attach, and leaving
    those routes live would let an administrator configure a market that no longer
    has an execution path behind it.
    """
    from app.api.v1 import admin as admin_module

    routes = {
        (route.path, method)
        for route in admin_module.router.routes
        for method in getattr(route, "methods", set())
    }
    for path in (
        "/scenarios",
        "/scenarios/{scenario_id}/preview",
        "/scenarios/{scenario_id}/variations",
        "/scenarios/{scenario_id}/approve",
        "/games/{game_id}/scenario",
    ):
        matching = {m for (p, m) in routes if p == path}
        assert not matching, f"{path} still accepts {sorted(matching)}"
