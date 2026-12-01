from decimal import Decimal

from app.modules.scenarios.engine import generate_pre_session_history, generate_price_trajectory
from app.modules.scenarios.catalog import starter_scenarios


def test_seeded_scenario_paths_and_history_are_reproducible_and_stock_specific():
    scenario = next(item for item in starter_scenarios() if item["scenario_key"] == "MIXED")
    definition = scenario["definition"]
    args = dict(opening_price=Decimal("1000.0000"), tick_size=Decimal("0.0500"),
                duration_sec=900, seed=81357, definition=definition)
    first = generate_price_trajectory(symbol="INFY", **args)
    replay = generate_price_trajectory(symbol="INFY", **args)
    other_stock = generate_price_trajectory(symbol="RELIANCE", **args)
    other_seed = generate_price_trajectory(symbol="INFY", **{**args, "seed": 81358})

    assert first == replay
    assert first != other_stock
    assert first != other_seed
    assert first[0]["price"] == Decimal("1000.0000")
    assert first[-1]["elapsed_sec"] == 900
    assert len(first) > 100
    assert all(point["price"] > 0 for point in first)
    assert any(point["event_ids"] for point in first)

    history = generate_pre_session_history(symbol="INFY", opening_price=Decimal("1000.0000"),
        tick_size=Decimal("0.0500"), minutes=120, seed=81357, definition=definition)
    assert len(history) == 120
    assert history[-1][1] == Decimal("1000.0000")
    assert len({price for _, price in history}) > 10


def test_scenario_definitions_are_data_driven_for_all_five_instruments():
    templates = starter_scenarios()
    assert {item["scenario_key"] for item in templates} >= {
        "BULL", "BEAR", "MIXED", "HIGH_VOLATILITY", "EVENT_DRIVEN"
    }
    expected = {"RELIANCE", "ICICIBANK", "TATAMOTORS", "SUNPHARMA", "INFY"}
    for item in templates:
        assert set(item["definition"]["stocks"]) == expected
        assert isinstance(item["definition"].get("events"), list)
