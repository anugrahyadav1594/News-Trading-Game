from functools import lru_cache
from pathlib import Path
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    APP_NAME: str = "NEWS TRADING — MTT"
    ENVIRONMENT: str = "development"
    LOG_LEVEL: str = "INFO"
    LOG_JSON: bool = True
    CORS_ORIGINS: str = "*"

    SECRET_KEY: str = "mtt-super-secret-jwt-key-change-in-production-2026-quantrelic"
    JWT_ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 480

    DATABASE_URL: str = "postgresql+asyncpg://mtt_user:mtt_password@localhost:5432/mtt_exchange"
    USE_EMBEDDED_POSTGRES: bool = True
    EMBEDDED_POSTGRES_DIR: str = str(Path.home() / ".cache" / "mtt_pgdata")
    MARKET_DATA_DIR: str | None = None
    DB_POOL_SIZE: int = Field(default=10, ge=1, le=1000)
    DB_MAX_OVERFLOW: int = Field(default=5, ge=0, le=1000)
    DB_POOL_TIMEOUT_SEC: float = Field(default=30, gt=0)
    ENABLE_SIMULATION_WORKER: bool = True
    RUN_STARTUP_MIGRATIONS: bool = True
    RUN_STARTUP_BOOTSTRAP: bool = True

    REDIS_URL: str = "redis://localhost:6379/0"
    USE_FAKE_REDIS_FALLBACK: bool = True

    # Rate Limiting & Broadcast Conflation
    # When enabled, only the server-side frontend proxy may reach trading endpoints.
    TRADING_PROXY_REQUIRED: bool = False
    TRADING_PROXY_SECRET: str = Field(default="", repr=False)
    ORDER_RATE_LIMIT_PER_10S: int = 60
    WS_MARKET_TICK_MS: int = 150
    # The replay worker publishes once per second; allow up to three missed ticks.
    DEALER_QUOTE_MAX_AGE_SEC: float = 3.0

    # Seed Demo Tournament on Startup (for local/preview convenience)
    AUTO_SEED_DEMO: bool = False
    DEFAULT_ADMIN_EMAIL: str = "admin@quantrelic-mtt.in"
    DEFAULT_ADMIN_PASSWORD: str = "MttAdmin@2026!"
    BOOTSTRAP_ADMIN_EMAIL: str | None = None
    BOOTSTRAP_ADMIN_PASSWORD: str | None = None


@lru_cache
def get_settings() -> Settings:
    return Settings()
