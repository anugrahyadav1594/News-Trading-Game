"""The deadlock retry must retry deadlocks -- and nothing else.

The interesting property is not "it works" but "it does not swallow real errors":
a validation failure, a domain rejection or a serialization failure has to surface
unchanged, and a bounded number of attempts must be honoured.
"""

from __future__ import annotations

import asyncio
from decimal import Decimal

import pytest
from sqlalchemy.exc import OperationalError

from app.core.exceptions import InsufficientSharesError
from app.db.retry import is_deadlock, run_with_deadlock_retry


def _deadlock_error() -> OperationalError:
    """The shape SQLAlchemy raises for PostgreSQL 40P01."""

    class _Orig(Exception):
        sqlstate = "40P01"

    orig = _Orig("deadlock detected")
    return OperationalError("SELECT 1", {}, orig)


def test_recognises_a_deadlock_through_the_exception_chain():
    assert is_deadlock(_deadlock_error())


def test_recognises_a_deadlock_from_its_message():
    assert is_deadlock(Exception("deadlock detected"))
    assert not is_deadlock(Exception("syntax error at or near 'SELEC'"))


def test_does_not_mistake_a_domain_error_for_a_deadlock():
    assert not is_deadlock(InsufficientSharesError("only 5 shares available"))
    assert not is_deadlock(ValueError("bad quantity"))


@pytest.mark.asyncio
async def test_retries_a_deadlock_and_returns_the_third_attempt():
    attempts = {"n": 0}

    async def op():
        attempts["n"] += 1
        if attempts["n"] < 3:
            raise _deadlock_error()
        return "committed"

    retried: list[int] = []
    result = await run_with_deadlock_retry(
        op, backoff_sec=0.0, on_retry=lambda n, _e: retried.append(n)
    )
    assert result == "committed"
    assert attempts["n"] == 3
    assert retried == [1, 2]


@pytest.mark.asyncio
async def test_gives_up_after_the_attempt_budget():
    async def op():
        raise _deadlock_error()

    with pytest.raises(OperationalError):
        await run_with_deadlock_retry(op, attempts=3, backoff_sec=0.0)


@pytest.mark.asyncio
async def test_never_retries_a_real_error():
    calls = {"n": 0}

    async def op():
        calls["n"] += 1
        raise InsufficientSharesError("cannot sell what you do not hold")

    with pytest.raises(InsufficientSharesError):
        await run_with_deadlock_retry(op, attempts=5, backoff_sec=0.0)
    assert calls["n"] == 1, "a domain error must surface immediately"


@pytest.mark.asyncio
async def test_a_successful_operation_is_not_repeated():
    calls = {"n": 0}

    async def op():
        calls["n"] += 1
        return Decimal("1.0000")

    assert await run_with_deadlock_retry(op) == Decimal("1.0000")
    assert calls["n"] == 1


@pytest.mark.asyncio
async def test_cancellation_is_never_swallowed():
    async def op():
        raise asyncio.CancelledError()

    with pytest.raises(asyncio.CancelledError):
        await run_with_deadlock_retry(op, attempts=3, backoff_sec=0.0)


@pytest.mark.asyncio
async def test_zero_attempts_is_rejected():
    async def op():  # pragma: no cover - never called
        return None

    with pytest.raises(ValueError):
        await run_with_deadlock_retry(op, attempts=0)
