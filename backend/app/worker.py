"""Standalone simulation worker; run with ``python -m app.worker``."""
import asyncio
import logging
import signal

from app.core.config import get_settings
from app.main import app, lifespan

logger = logging.getLogger(__name__)


async def main() -> None:
    if not get_settings().ENABLE_SIMULATION_WORKER:
        raise RuntimeError("ENABLE_SIMULATION_WORKER must be true for the worker process")
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    async with lifespan(app):
        logger.info("Standalone simulation worker ready")
        await stop.wait()


if __name__ == "__main__":
    asyncio.run(main())
