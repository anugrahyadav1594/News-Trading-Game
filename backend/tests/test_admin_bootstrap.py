import uuid

import pytest

from app.main import _bootstrap_admin_account


@pytest.mark.asyncio
async def test_admin_bootstrap_is_idempotent_and_does_not_reset_existing_password(api_client):
    email = f"bootstrap_{uuid.uuid4().hex[:8]}@mtt.test"
    original_password = "LongSecureBootstrap!2026"
    await _bootstrap_admin_account(email, original_password)
    # A later environment value must not silently rotate an established password.
    await _bootstrap_admin_account(email, "AnotherDifferentPassword!2026")

    original_login = await api_client.post("/api/v1/auth/login", json={
        "identifier": email, "password": original_password,
    })
    assert original_login.status_code == 200
    replacement_login = await api_client.post("/api/v1/auth/login", json={
        "identifier": email, "password": "AnotherDifferentPassword!2026",
    })
    assert replacement_login.status_code == 401

    with pytest.raises(RuntimeError, match="must be set together"):
        await _bootstrap_admin_account(email, None)
    with pytest.raises(RuntimeError, match="at least 12"):
        await _bootstrap_admin_account(f"short_{uuid.uuid4().hex[:8]}@mtt.test", "short")
