"""The deterministic close-liquidity policy, and what a partial close reports.

The brief requires square-off to be *predictable*: the same position, quoted the
same way, must produce the same fill and the same price, and a close that cannot
complete must say so with filled / remaining / reason instead of claiming success.
"""

from decimal import Decimal

import pytest

from app.modules.matching.liquidity import (
    POLICY_NAME,
    POLICY_VERSION,
    REASON_CROSSED_BOOK,
    REASON_NO_POSITION,
    REASON_OK,
    REASON_PRICE_CLAMPED_TO_REFERENCE,
    REASON_QUOTE_MISSING,
    STALE_QUOTE_TOLERANCE_PCT,
    decide_close_liquidity,
    tick_align,
)

D = Decimal
TICK = D("0.05")


def decide(side, qty, bid=None, ask=None, ref=None):
    return decide_close_liquidity(
        side=side,
        quantity=qty,
        best_bid=D(bid) if bid is not None else None,
        best_ask=D(ask) if ask is not None else None,
        reference_price=D(ref) if ref is not None else None,
        tick=TICK,
    )


# ---------------------------------------------------------------------------
# The published guarantee
# ---------------------------------------------------------------------------


def test_policy_identity_is_versioned_so_a_receipt_can_be_audited():
    decision = decide("LONG", 100, bid="981.00", ask="981.05", ref="980.10")
    assert decision.policy == POLICY_NAME
    assert decision.policy_version == POLICY_VERSION


def test_a_long_closes_in_full_at_the_bid():
    decision = decide("LONG", 100, bid="981.00", ask="981.05", ref="980.10")
    assert decision.expected_fill_quantity == 100
    assert decision.expected_remaining_quantity == 0
    assert decision.fully_fillable is True
    # Sold where the buyers actually are.
    assert decision.price == D("981.00")
    assert decision.price_basis == "BEST_BID"
    assert REASON_OK in decision.reasons


def test_a_short_covers_in_full_at_the_ask():
    decision = decide("SHORT", 250, bid="499.95", ask="500.00", ref="500.00")
    assert decision.expected_fill_quantity == 250
    assert decision.expected_remaining_quantity == 0
    assert decision.price == D("500.00")
    assert decision.price_basis == "BEST_ASK"


def test_the_guarantee_holds_for_a_large_position_in_a_quiet_book():
    """No depth check: the dealer's print is the guarantee, so size is irrelevant."""
    small = decide("LONG", 1, bid="100.00", ask="100.05", ref="100.00")
    huge = decide("LONG", 250_000, bid="100.00", ask="100.05", ref="100.00")
    assert small.expected_fill_quantity == 1
    assert huge.expected_fill_quantity == 250_000
    assert huge.price == small.price


def test_determinism_holds_across_repeated_calls():
    """Same inputs, same answer -- this is what makes a retry idempotent."""
    results = {decide("LONG", 40, bid="750.10", ask="750.15", ref="749.00").as_payload()["price"] for _ in range(50)}
    assert results == {"750.10"}


# ---------------------------------------------------------------------------
# Degraded quotes are reported, never hidden
# ---------------------------------------------------------------------------


def test_a_missing_quote_falls_back_to_the_reference_and_says_so():
    decision = decide("LONG", 10, bid=None, ask=None, ref="1000.00")
    assert decision.price == D("1000.00")
    assert REASON_QUOTE_MISSING in decision.reasons
    assert decision.fully_fillable is True
    assert decision.warnings, "a fallback price must be surfaced to the participant"


def test_a_missing_quote_and_no_reference_refuses_instead_of_pricing():
    decision = decide("LONG", 10, bid=None, ask=None, ref=None)
    assert decision.price is None
    assert decision.fully_fillable is False
    assert decision.expected_remaining_quantity == 10
    assert REASON_QUOTE_MISSING in decision.reasons


def test_a_crossed_book_is_flagged_and_priced_off_the_reference():
    decision = decide("LONG", 10, bid="120.00", ask="100.00", ref="110.00")
    assert REASON_CROSSED_BOOK in decision.reasons
    assert decision.price == D("110.00")


def test_a_one_tick_cross_is_tolerated_while_a_ten_second_record_forms():
    decision = decide("LONG", 10, bid="100.06", ask="100.05", ref="100.00")
    assert REASON_CROSSED_BOOK not in decision.reasons


def test_a_stale_quote_is_pulled_back_to_the_reference():
    far = D("1000.00") * (D("1") + STALE_QUOTE_TOLERANCE_PCT / D("100")) + D("10")
    decision = decide("LONG", 10, bid=str(far), ask=str(far + TICK), ref="1000.00")
    assert REASON_PRICE_CLAMPED_TO_REFERENCE in decision.reasons
    assert decision.price == D("1000.00")
    assert "stale" in " ".join(decision.warnings).lower()


def test_an_ordinary_spread_is_never_clamped():
    """Clamping a normal bid would rob the seller of the spread they crossed."""
    decision = decide("LONG", 10, bid="1010.00", ask="1010.05", ref="1000.00")
    assert decision.price == D("1010.00")
    assert REASON_PRICE_CLAMPED_TO_REFERENCE not in decision.reasons


# ---------------------------------------------------------------------------
# Arithmetic
# ---------------------------------------------------------------------------


def test_tick_alignment_lands_on_the_grid():
    assert tick_align(D("981.03"), D("0.05")) == D("981.00")
    assert tick_align(D("981.03"), D("0.05"), floor=False) == D("981.05")
    # A value already on the grid is untouched.
    assert tick_align(D("981.05"), D("0.05")) == D("981.05")


def test_tick_alignment_handles_a_zero_tick_without_dividing_by_zero():
    assert tick_align(D("10.00"), D("0")) == D("10.00")


def test_no_position_means_nothing_to_close():
    decision = decide("LONG", 0, bid="100.00", ask="100.05", ref="100.00")
    assert decision.expected_fill_quantity == 0
    assert REASON_NO_POSITION in decision.reasons
    assert decision.fully_fillable is False


def test_payload_is_json_safe_and_uses_strings_for_money():
    payload = decide("LONG", 5, bid="981.00", ask="981.05", ref="980.10").as_payload()
    assert isinstance(payload["price"], str)
    assert isinstance(payload["fill_guarantee_pct"], str)
    assert payload["policy_version"] == POLICY_VERSION


# ---------------------------------------------------------------------------
# Integration: the preview and the execution agree
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_preview_and_execution_report_the_same_policy(api_client, db_session):
    """A dialog must not promise a fill the execution then declines."""
    import uuid

    from tests.test_square_off import _http_game

    game_id, headers, _seat_id, symbol = await _http_game(
        api_client, db_session, tag=uuid.uuid4().hex[:6]
    )
    path = f"/api/v1/games/{game_id}/positions/{symbol}/square-off"

    preview = await api_client.get(path, headers=headers)
    assert preview.status_code == 200, preview.text
    preview_policy = preview.json()["liquidity"]
    assert preview_policy["policy"] == POLICY_NAME
    assert preview_policy["requested_quantity"] == 100
    # The published guarantee is visible in the dialog, not hidden in the engine.
    assert preview_policy["expected_fill_quantity"] == 100
    assert preview_policy["expected_remaining_quantity"] == 0
    assert preview_policy["fully_fillable"] is True
    assert preview_policy["price"] == preview.json()["estimated_price"]

    executed = await api_client.post(path, headers=headers, json={"expected_side": "LONG"})
    assert executed.status_code == 200, executed.text
    body = executed.json()
    exec_policy = body["liquidity"]
    assert exec_policy["policy"] == preview_policy["policy"]
    assert exec_policy["policy_version"] == preview_policy["policy_version"]
    # The close really happened: the position is flat and the fill is reported.
    assert body["filled_quantity"] == body["requested_quantity"] == 100
    assert body["remaining_quantity"] == 0
    assert body["long_position_quantity_after"] == 0
    assert body["fully_closed"] is True


@pytest.mark.asyncio
async def test_a_replayed_close_reports_the_same_policy_without_re_executing(api_client, db_session):
    """A retry must not look like a second close, and must not invent a second fill."""
    import uuid

    from tests.test_square_off import _http_game

    game_id, headers, _seat_id, symbol = await _http_game(
        api_client, db_session, tag=uuid.uuid4().hex[:6]
    )
    path = f"/api/v1/games/{game_id}/positions/{symbol}/square-off"
    first = await api_client.post(path, headers=headers, json={"expected_side": "LONG"})
    assert first.status_code == 200, first.text
    second = await api_client.post(path, headers=headers, json={"expected_side": "LONG"})
    assert second.status_code == 200, second.text
    body = second.json()
    # A replay is labelled as such and does not claim a new execution.
    assert body["idempotent_replay"] is True, "the retry must be labelled a replay"
    assert first.json()["idempotent_replay"] is False
    assert body["filled_quantity"] == first.json()["filled_quantity"]
    assert body["client_order_id"] == first.json()["client_order_id"]
    assert body["liquidity"]["policy"] == first.json()["liquidity"]["policy"]

    orders = await api_client.get(f"/api/v1/games/{game_id}/orders", headers=headers)
    square_orders = [o for o in orders.json() if o.get("remark") == "SQUARE OFF"]
    assert len(square_orders) == 1, "a retry must not create a second close order"


# ---------------------------------------------------------------------------
# Partial close: filled / remaining / reason, with the rest still open
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_blocked_close_reports_filled_remaining_and_reason_and_keeps_the_position(
    api_client, db_session,
):
    """A close that cannot deliver must never be reported as success.

    The position is 100 shares; 40 of them are reserved by the participant's own
    resting sell order. The close needs all 100 free, so the engine refuses -- and
    the refusal has to name the blocked quantity, the reason and the remediation,
    while leaving the position, the ledger and the resting order untouched.
    """
    import uuid

    from sqlalchemy import select

    from app.models.market import MarketReferencePrice
    from app.models.stock import Stock
    from tests.test_square_off import _http_game

    game_id, headers, _seat_id, symbol = await _http_game(
        api_client, db_session, tag=uuid.uuid4().hex[:6]
    )
    # Price the resting sell well above the tape so it cannot execute: we need it
    # to sit there holding inventory, which is the state being tested.
    async with db_session.begin():
        stock = (
            await db_session.execute(
                select(Stock).where(Stock.game_id == game_id, Stock.symbol == symbol)
            )
        ).scalar_one()
        ref = (
            await db_session.execute(
                select(MarketReferencePrice).where(
                    MarketReferencePrice.game_id == game_id,
                    MarketReferencePrice.stock_id == stock.id,
                )
            )
        ).scalar_one()
        reference = Decimal(str(ref.fundamental_ref_price))
        tick = Decimal(str(stock.tick_size))
    assert reference > 0
    resting_price = ((reference * Decimal("3")) / tick).to_integral_value(
        rounding="ROUND_FLOOR"
    ) * tick

    resting = await api_client.post(
        f"/api/v1/games/{game_id}/orders",
        headers=headers,
        json={
            "symbol": symbol,
            "intent": "SELL_LONG",
            "price_type": "LIMIT",
            "quantity": 40,
            "limit_price": str(resting_price),
            "time_in_force": "GTC",
        },
    )
    assert resting.status_code == 200, resting.text
    assert resting.json()["status"] == "OPEN", resting.text

    before = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=headers)
    holding_before = next(h for h in before.json()["long_holdings"] if h["symbol"] == symbol)
    assert holding_before["total_shares"] == 100
    assert holding_before["reserved_shares"] == 40

    blocked = await api_client.post(
        f"/api/v1/games/{game_id}/positions/{symbol}/square-off",
        headers=headers,
        json={"expected_side": "LONG"},
    )
    # A blocked close is a refusal -- not a silent success, not a partial-fill claim.
    assert blocked.status_code in (409, 422), blocked.text
    payload = blocked.json()
    # The API wraps refusals as {"error": {code, message, details}}; accept the
    # FastAPI-style shape too so the assertion tests the contract, not the wrapper.
    detail = payload.get("error") or payload.get("detail") or payload
    assert detail["code"] == "POSITION_SHARES_RESERVED"
    assert detail["details"]["position_quantity"] == 100
    assert detail["details"]["reserved_quantity"] == 40
    assert detail["details"]["available_quantity"] == 60
    assert detail["details"]["remediation"] == "CANCEL_RESTING_ORDERS"
    assert "40" in detail["message"] and "CANCEL" in detail["message"].upper()
    # The blocking order is named, and it was NOT cancelled on the participant's behalf.
    assert [o["sequence_num"] for o in detail["details"]["blocking_orders"]] == [
        resting.json()["sequence_num"]
    ]

    after = await api_client.get(f"/api/v1/games/{game_id}/portfolio", headers=headers)
    holding_after = next(h for h in after.json()["long_holdings"] if h["symbol"] == symbol)
    # Nothing moved: the position is intact and still reserved.
    assert holding_after["total_shares"] == 100
    assert holding_after["reserved_shares"] == 40

    orders = await api_client.get(f"/api/v1/games/{game_id}/orders", headers=headers)
    assert [o for o in orders.json() if o.get("remark") == "SQUARE OFF"] == [], (
        "a refused close must not leave a square-off order behind"
    )
    still_open = [o for o in orders.json() if o["sequence_num"] == resting.json()["sequence_num"]]
    assert still_open[0]["status"] == "OPEN", (
        "the engine must not cancel the blocking order for the participant"
    )
