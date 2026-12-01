"""Starter scenario *data*. Engine behavior is generic and does not branch on these keys."""
from __future__ import annotations

from typing import Any


SYMBOLS = ("RELIANCE", "ICICIBANK", "TATAMOTORS", "SUNPHARMA", "INFY")


def _stock(drift: float, vol: float, sector: str) -> dict[str, Any]:
    return {
        "drift_pct_per_hour": drift,
        "volatility_pct_per_hour": vol,
        "sector": sector,
        "regimes": [
            {"start_sec": 0, "end_sec": 900, "name": "OPENING", "drift_multiplier": 0.65, "volatility_multiplier": 0.85},
            {"start_sec": 900, "end_sec": 2100, "name": "TREND", "drift_multiplier": 1.0, "volatility_multiplier": 1.15},
            {"start_sec": 2100, "end_sec": 3600, "name": "LATE_SESSION", "drift_multiplier": 0.45, "volatility_multiplier": 1.0},
        ],
    }


def starter_scenarios() -> list[dict[str, Any]]:
    """Versioned templates stored as JSON; add scenarios by data, not engine branches."""
    profiles = {
        "BULL": {
            "name": "Bull Market",
            "description": "Broad optimism with stock-specific earnings, intermittent corrections, and an afternoon macro caution.",
            "sentiment": 0.65,
            "stocks": {"RELIANCE": (1.8, 1.25, "Energy"), "ICICIBANK": (1.25, 1.05, "Financials"), "TATAMOTORS": (2.2, 2.0, "Automotive"), "SUNPHARMA": (0.7, 1.15, "Healthcare"), "INFY": (1.7, 1.5, "IT")},
            "events": [{"key": "INFY_CONTRACT", "at_sec": 720, "headline": "SIMULATED: Infosys wins a multi-year international digital transformation contract", "body": "A fictional tournament announcement indicates a material new contract; market expectations were partly elevated ahead of the release.", "category": "CONTRACTS", "symbol": "INFY", "sector": "IT", "sentiment": "POSITIVE", "severity": 0.72, "price_shocks": {"INFY": 0.012}}, {"key": "MACRO_CAUTION", "at_sec": 2280, "headline": "SIMULATED: Global rate outlook introduces uncertainty across growth shares", "body": "A fictional macro update prompts a measured risk-off response and a temporary correction.", "category": "MACROECONOMIC", "symbol": None, "sector": "Broad Market", "sentiment": "MIXED", "severity": 0.55, "price_shocks": {"INFY": -0.008, "TATAMOTORS": -0.006}}],
        },
        "BEAR": {
            "name": "Bear Market",
            "description": "Risk-off conditions, tightening financial conditions, uneven company pressure, and short-lived relief rallies.",
            "sentiment": -0.7,
            "stocks": {"RELIANCE": (-1.1, 1.7, "Energy"), "ICICIBANK": (-2.0, 1.55, "Financials"), "TATAMOTORS": (-2.7, 2.6, "Automotive"), "SUNPHARMA": (-0.35, 1.05, "Healthcare"), "INFY": (-1.8, 1.95, "IT")},
            "events": [{"key": "BANK_POLICY", "at_sec": 840, "headline": "SIMULATED: Credit conditions tighten as funding costs rise", "body": "A fictional policy development weighs on lenders and cyclical companies.", "category": "RBI_POLICY", "symbol": "ICICIBANK", "sector": "Financials", "sentiment": "NEGATIVE", "severity": 0.78, "price_shocks": {"ICICIBANK": -0.014, "TATAMOTORS": -0.006}}, {"key": "RELIEF_RALLY", "at_sec": 2160, "headline": "SIMULATED: Selective bargain buying follows an extended decline", "body": "A fictional follow-up describes a temporary relief rally without reversing the broader risk-off setting.", "category": "MARKET_SENTIMENT", "symbol": None, "sector": "Broad Market", "sentiment": "MIXED", "severity": 0.4, "price_shocks": {"RELIANCE": 0.005, "INFY": 0.004}}],
        },
        "MIXED": {
            "name": "Mixed Market",
            "description": "Sector rotation and conflicting company-specific outcomes produce distinct stock trajectories.",
            "sentiment": 0.05,
            "stocks": {"RELIANCE": (0.7, 1.35, "Energy"), "ICICIBANK": (-0.7, 1.2, "Financials"), "TATAMOTORS": (2.1, 2.35, "Automotive"), "SUNPHARMA": (1.0, 0.95, "Healthcare"), "INFY": (-1.25, 1.7, "IT")},
            "events": [{"key": "TATA_EXPORTS", "at_sec": 600, "headline": "SIMULATED: Tata Motors export orders exceed expectations", "body": "A fictional company update supports the auto trajectory, though input-cost risks remain.", "category": "CONTRACTS", "symbol": "TATAMOTORS", "sector": "Automotive", "sentiment": "POSITIVE", "severity": 0.7, "price_shocks": {"TATAMOTORS": 0.015}}, {"key": "PHARMA_PATENT", "at_sec": 1500, "headline": "SIMULATED: Sun Pharma receives a favorable regulatory milestone", "body": "A fictional company development improves the outlook for a product program.", "category": "REGULATORY", "symbol": "SUNPHARMA", "sector": "Healthcare", "sentiment": "POSITIVE", "severity": 0.6, "price_shocks": {"SUNPHARMA": 0.009}}, {"key": "IT_SPENDING", "at_sec": 2400, "headline": "SIMULATED: Enterprise technology spending guidance is revised lower", "body": "A fictional industry update creates uncertainty for IT services demand.", "category": "SECTOR_DEVELOPMENT", "symbol": "INFY", "sector": "IT", "sentiment": "NEGATIVE", "severity": 0.68, "price_shocks": {"INFY": -0.012}}],
        },
        "HIGH_VOLATILITY": {
            "name": "High Volatility Market",
            "description": "Volatility clusters around abrupt announcements, reversals, and uncertain market direction.",
            "sentiment": 0.0,
            "stocks": {"RELIANCE": (0.1, 3.0, "Energy"), "ICICIBANK": (-0.1, 2.7, "Financials"), "TATAMOTORS": (0.2, 4.1, "Automotive"), "SUNPHARMA": (0.0, 2.25, "Healthcare"), "INFY": (0.15, 3.3, "IT")},
            "events": [{"key": "TARIFF_SHOCK", "at_sec": 780, "headline": "SIMULATED BREAKING: Unexpected import tariff proposal rattles manufacturers", "body": "A fictional policy proposal triggers a sharp cross-sector repricing and elevated volatility.", "category": "TRADE_POLICY", "symbol": "TATAMOTORS", "sector": "Automotive", "sentiment": "NEGATIVE", "severity": 0.92, "price_shocks": {"TATAMOTORS": -0.027, "RELIANCE": -0.009}}, {"key": "TARIFF_CLARIFICATION", "at_sec": 1320, "headline": "SIMULATED FOLLOW-UP: Officials clarify scope of tariff proposal", "body": "A fictional clarification reverses part of the initial market reaction.", "category": "GOVERNMENT_POLICY", "symbol": "TATAMOTORS", "sector": "Automotive", "sentiment": "MIXED", "severity": 0.72, "price_shocks": {"TATAMOTORS": 0.019, "RELIANCE": 0.006}}],
        },
        "EVENT_DRIVEN": {
            "name": "Event-Driven Market",
            "description": "A scheduled sequence of company, sector, and macroeconomic catalysts with follow-up developments.",
            "sentiment": 0.15,
            "stocks": {"RELIANCE": (0.45, 1.55, "Energy"), "ICICIBANK": (0.3, 1.4, "Financials"), "TATAMOTORS": (0.25, 2.1, "Automotive"), "SUNPHARMA": (0.4, 1.2, "Healthcare"), "INFY": (0.45, 1.65, "IT")},
            "events": [{"key": "RELIANCE_CAPEX", "at_sec": 540, "headline": "SIMULATED: Reliance announces an accelerated clean-energy investment plan", "body": "A fictional capital-allocation announcement lifts long-term optionality while increasing execution questions.", "category": "CORPORATE_DEVELOPMENT", "symbol": "RELIANCE", "sector": "Energy", "sentiment": "MIXED", "severity": 0.66, "price_shocks": {"RELIANCE": 0.008}}, {"key": "RBI_DECISION", "at_sec": 1260, "headline": "SIMULATED: RBI policy decision leaves markets weighing growth and inflation", "body": "A fictional central-bank decision has divergent effects across lenders and rate-sensitive companies.", "category": "RBI_POLICY", "symbol": "ICICIBANK", "sector": "Financials", "sentiment": "MIXED", "severity": 0.8, "price_shocks": {"ICICIBANK": -0.006, "TATAMOTORS": 0.004}}, {"key": "INFY_GUIDANCE", "at_sec": 2040, "headline": "SIMULATED: Infosys management commentary tempers earlier optimism", "body": "A fictional follow-up moderates the previous outlook and causes a partial retracement.", "category": "FOLLOW_UP", "symbol": "INFY", "sector": "IT", "sentiment": "NEGATIVE", "severity": 0.58, "price_shocks": {"INFY": -0.01}}],
        },
    }
    out: list[dict[str, Any]] = []
    for key, item in profiles.items():
        scenario_stocks = {
            symbol: _stock(*item["stocks"][symbol]) for symbol in SYMBOLS
        }
        out.append({
            "scenario_key": key,
            "version": 1,
            "name": item["name"],
            "description": item["description"],
            "status": "APPROVED",
            "duration_sec": 3000,
            "history_minutes": 120,
            "default_seed": 20261112 + list(profiles).index(key),
            "definition": {
                "market_sentiment": item["sentiment"],
                "initial_market_conditions": {"status": "PREOPEN", "baseline_spread_bps": 12, "liquidity_profile": "INFINITE_SIMULATED_COUNTERPARTY"},
                "stocks": scenario_stocks,
                "sector_conditions": {s["sector"]: {"sentiment": item["sentiment"] * 0.5} for s in scenario_stocks.values()},
                "macroeconomic_conditions": {"market_sentiment": item["sentiment"], "volatility_regime": "NORMAL"},
                "events": item["events"],
            },
        })
    return out
