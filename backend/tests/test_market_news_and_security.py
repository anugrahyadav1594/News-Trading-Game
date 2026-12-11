from decimal import Decimal
import uuid
import pytest
from sqlalchemy import select

from app.models.market import MarketReferencePrice
from app.models.stock import Stock
from app.modules.accounting.reconcile import verify_game_accounting_invariants
from app.modules.settlement.service import start_main_trading
from app.modules.tournament.schemas import CreateGameRequest
from app.modules.tournament.service import create_game
from app.modules.auth.service import ensure_admin_user, get_user_by_id, register_player
from app.modules.auth.schemas import RegisterPlayerRequest
from app.modules.tournament.service import join_and_initialize_participant


@pytest.mark.asyncio
async def test_rbac_security_and_anti_cheating_via_http(api_client):
    tag = uuid.uuid4().hex[:6]
    # Register two players
    r1 = await api_client.post(
        "/api/v1/auth/register",
        json={
            "email": f"sec1_{tag}@mtt.in",
            "username": f"sec1_{tag}",
            "password": "Password123!",
            "display_name": "Sec One",
        },
    )
    assert r1.status_code == 200
    tok1 = r1.json()["access_token"]

    # Player attempting to access Admin Game Creation MUST receive 403 FORBIDDEN!
    forb = await api_client.post(
        "/api/v1/admin/games",
        headers={"Authorization": f"Bearer {tok1}"},
        json={"name": "Unauthorized Hack Game"},
    )
    assert forb.status_code == 403


@pytest.mark.asyncio
async def test_demo_tournament_seeder_and_accounting_invariants(db_session, api_client):
    from app.models.game import Game
    from app.modules.accounting.reconcile import verify_game_accounting_invariants
    from app.modules.tournament.seed_demo import ensure_demo_tournament_seeded
    from sqlalchemy import select

    async with db_session.begin():
        await ensure_demo_tournament_seeded(db_session)
        # Idempotency check: second invocation must be a clean no-op
        await ensure_demo_tournament_seeded(db_session)

        live_game = (
            await db_session.execute(select(Game).where(Game.code == "MTT-ROUND1"))
        ).scalar_one()
        inv = await verify_game_accounting_invariants(db_session, live_game.id)
        assert inv.passed, f"Demo seeded game violated invariants: {inv.violations}"

    # Verify HTTP endpoints for seeded demo player & admin surveillance
    p_login = await api_client.post(
        "/api/v1/auth/login",
        json={"email": "aarav@mtt.in", "password": "MttPlayer@2026!"},
    )
    assert p_login.status_code == 200
    p_tok = p_login.json()["access_token"]

    games_res = await api_client.get(
        "/api/v1/games", headers={"Authorization": f"Bearer {p_tok}"}
    )
    assert games_res.status_code == 200
    round1 = next(g for g in games_res.json() if g["code"] == "MTT-ROUND1")

    pf_res = await api_client.get(
        f"/api/v1/games/{round1['id']}/portfolio",
        headers={"Authorization": f"Bearer {p_tok}"},
    )
    assert pf_res.status_code == 200
    assert len(pf_res.json()["long_holdings"]) == 5

    # Exercise all remaining Player & Admin HTTP endpoints end-to-end
    for path in (
        f"/api/v1/games/{round1['id']}/lobby",
        f"/api/v1/games/{round1['id']}/stocks",
        f"/api/v1/games/{round1['id']}/stocks/RELIANCE",
        f"/api/v1/games/{round1['id']}/stocks/RELIANCE/candles?interval_sec=5",
        f"/api/v1/games/{round1['id']}/orders",
        f"/api/v1/games/{round1['id']}/trades",
        f"/api/v1/games/{round1['id']}/state",
    ):
        r = await api_client.get(path, headers={"Authorization": f"Bearer {p_tok}"})
        assert r.status_code == 200, f"Failed GET {path}: {r.text}"

    player_board = await api_client.get(
        f"/api/v1/games/{round1['id']}/leaderboard",
        headers={"Authorization": f"Bearer {p_tok}"},
    )
    assert player_board.status_code == 403

    a_login = await api_client.post(
        "/api/v1/auth/login",
        json={"email": "admin@quantrelic-mtt.in", "password": "MttAdmin@2026!"},
    )
    assert a_login.status_code == 200
    a_tok = a_login.json()["access_token"]
    admin_board = await api_client.get(
        f"/api/v1/games/{round1['id']}/leaderboard",
        headers={"Authorization": f"Bearer {a_tok}"},
    )
    assert admin_board.status_code == 200

    # The news desk is gone from the product, so its endpoints are asserted to be
    # GONE rather than merely reachable. A stale client that still calls them gets a
    # 404, which is the correct contract for a removed feature.
    for removed_news_path in (
        f"/api/v1/games/{round1['id']}/news",
        f"/api/v1/admin/games/{round1['id']}/news",
        "/api/v1/admin/news/categories",
    ):
        gone = await api_client.get(
            removed_news_path, headers={"Authorization": f"Bearer {a_tok}"}
        )
        assert gone.status_code == 404, (
            f"{removed_news_path} must be removed, got {gone.status_code}"
        )

    for admin_path in (
        f"/api/v1/admin/games/{round1['id']}/surveillance",
        f"/api/v1/admin/games/{round1['id']}/audit-logs",
    ):
        ar = await api_client.get(admin_path, headers={"Authorization": f"Bearer {a_tok}"})
        assert ar.status_code == 200, f"Failed GET {admin_path}: {ar.text}"

    # Verify HTTP POST/PUT/DELETE order placement, modification, and cancellation
    ord_post = await api_client.post(
        f"/api/v1/games/{round1['id']}/orders",
        headers={"Authorization": f"Bearer {p_tok}"},
        json={
            "symbol": "RELIANCE",
            "intent": "BUY_LONG",
            "price_type": "LIMIT",
            "quantity": 5,
            "limit_price": "1.00",
        },
    )
    assert ord_post.status_code == 200, ord_post.text
    oid = ord_post.json()["id"]

    ord_put = await api_client.put(
        f"/api/v1/games/{round1['id']}/orders/{oid}",
        headers={"Authorization": f"Bearer {p_tok}"},
        json={"quantity": 6, "limit_price": "1.05"},
    )
    assert ord_put.status_code == 200, ord_put.text
    new_oid = ord_put.json()["id"]

    ord_del = await api_client.delete(
        f"/api/v1/games/{round1['id']}/orders/{new_oid}",
        headers={"Authorization": f"Bearer {p_tok}"},
    )
    assert ord_del.status_code == 200, ord_del.text

import uuid

import pytest
from sqlalchemy import select

from app.models.game import Game
from app.models.user import User
from app.modules.tournament import seed_demo


@pytest.mark.asyncio
async def test_demo_player_provisioning_is_not_skipped_when_game_already_exists(db_session, api_client, monkeypatch):
    # Simulate a legacy database where the game exists but the demo player never
    # got created because the old seeder returned before provisioning accounts.
    tag = uuid.uuid4().hex[:8]
    email = f"late_seed_{tag}@mtt.in"
    username = f"late_seed_{tag}"
    monkeypatch.setattr(seed_demo, "DEMO_PLAYERS", [(email, username, "Late Seed Player", "MTT Test")])

    async with db_session.begin():
        existing_game = (await db_session.execute(select(Game).where(Game.code == "MTT-ROUND1"))).scalar_one_or_none()
        if existing_game is None:
            # An existing code is enough to exercise the idempotent early-return path.
            existing_game = Game(code="MTT-ROUND1", name="Existing Tournament", status="LOBBY")
            db_session.add(existing_game)
            await db_session.flush()
        await seed_demo.ensure_demo_tournament_seeded(db_session)
        created = (await db_session.execute(select(User).where(User.email == email))).scalar_one_or_none()
        assert created is not None
        assert created.participant is not None

    login = await api_client.post("/api/v1/auth/login", json={
        "identifier": email, "password": "MttPlayer@2026!"
    })
    assert login.status_code == 200, login.text
    assert login.json()["user"]["role"] == "PLAYER"
