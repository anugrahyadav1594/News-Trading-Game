import uuid

import pytest
from httpx import ASGITransport, AsyncClient

from app.core.config import get_settings
from app.main import create_app, lifespan


@pytest.mark.asyncio
@pytest.mark.parametrize(('method', 'path'), [
    ('POST', '/orders'),
    ('PUT', f'/orders/{uuid.uuid4()}'),
    ('DELETE', f'/orders/{uuid.uuid4()}'),
    ('POST', '/positions/RELIANCE/square-off'),
])
async def test_trade_routes_reject_direct_calls_and_preserve_auth(monkeypatch, method, path):
    settings = get_settings()
    secret = 'a' * 40
    monkeypatch.setattr(settings, 'TRADING_PROXY_REQUIRED', True)
    monkeypatch.setattr(settings, 'TRADING_PROXY_SECRET', secret)
    app = create_app()
    url = f'/api/v1/games/{uuid.uuid4()}{path}'
    async with AsyncClient(transport=ASGITransport(app=app), base_url='http://test') as client:
        for supplied in (None, 'wrong', 'b' * 40):
            headers = {'X-Trading-Proxy-Secret': supplied} if supplied else {}
            response = await client.request(method, url, headers=headers, json={})
            assert response.status_code == 403
            assert secret not in response.text
        response = await client.request(method, url, headers={'X-Trading-Proxy-Secret': secret}, json={})
        assert response.status_code == 401


@pytest.mark.asyncio
async def test_guard_fails_closed_on_missing_secret(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, 'TRADING_PROXY_REQUIRED', True)
    monkeypatch.setattr(settings, 'TRADING_PROXY_SECRET', '')
    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url='http://test') as client:
        response = await client.post(f'/api/v1/games/{uuid.uuid4()}/orders', json={})
        assert response.status_code == 403
    with pytest.raises(RuntimeError, match='TRADING_PROXY_SECRET'):
        async with lifespan(app):
            pass


@pytest.mark.asyncio
async def test_unguarded_reads_still_available(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, 'TRADING_PROXY_REQUIRED', True)
    monkeypatch.setattr(settings, 'TRADING_PROXY_SECRET', 'a' * 40)
    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url='http://test') as client:
        assert (await client.get('/api/v1/health')).status_code == 200
