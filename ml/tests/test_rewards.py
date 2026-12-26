from __future__ import annotations

from rewards import reward_report


def call(call_id: int, caller: str, certified: bool = True) -> dict:
    return {"record_type": "call", "call_id": call_id, "mint": f"mint-{call_id}",
            "caller_id": caller, "caller_certified_at_call": int(certified),
            "ret_24h_mult": 2 if call_id == 1 else 0.5, "pair_dead_24h": int(call_id == 2)}


def position(call_id: int, buy: int, sell: int, fee: int = 0) -> dict:
    return {"wallet_address": "wallet", "mint": f"mint-{call_id}", "call_id": call_id,
            "position_first_buy_at": "2026-12-25T01:00:00+00:00",
            "closed_at": "2026-12-25T02:00:00+00:00", "status": "closed",
            "total_buy_sol": buy, "total_sell_sol": sell,
            "realized_pnl_sol": sell - buy, "total_fee_lamports": fee}


def accept(call_id: int, when: str = "2026-12-25T00:30:00+00:00") -> dict:
    return {"action": "BUY", "decided_at": when, "recorded_at": when}


def test_losses_reduce_share_and_fees_reduce_bag() -> None:
    calls = [call(1, "a"), call(2, "a"), call(3, "b"), call(4, "c", False)]
    positions = [position(1, 1, 3, 100_000_000), position(2, 1, 0),
                 position(3, 1, 2), position(4, 1, 2)]
    decisions = {i: [accept(i)] for i in range(1, 5)}
    report = reward_report(calls, positions, decisions)
    assert report["accepted_closed_bag_net_sol"] == "2.9"
    a, b = report["callers"]
    assert a["net_contribution_sol"] == "0.9"
    assert b["net_contribution_sol"] == "1"
    assert a["positive_contribution_weight_pct"].startswith("47.368421")
    assert report["excluded_position_counts"]["accepted_but_not_certified"] == 1
    assert a["mature_certified_calls"] == 2
    assert a["dead_24h"] == 1


def test_only_a_recorded_pretrade_acceptance_counts() -> None:
    calls = [call(1, "a"), call(2, "b"), call(3, "c")]
    positions = [position(1, 1, 2), position(2, 1, 2), position(3, 1, 2)]
    decisions = {1: [accept(1)], 2: [accept(2, "2026-12-25T01:30:00+00:00")],
                 3: [{"action": "SKIP", "decided_at": "2026-12-25T00:30:00+00:00",
                      "recorded_at": "2026-12-25T00:30:00+00:00"}]}
    report = reward_report(calls, positions, decisions)
    assert report["accepted_closed_bag_net_sol"] == "1"
    assert report["excluded_position_counts"]["no_pretrade_acceptance"] == 2
    assert next(c for c in report["callers"] if c["caller_id"] == "a")["settled_trades"] == 1


def test_negative_caller_gets_zero_positive_weight() -> None:
    report = reward_report([call(1, "a"), call(2, "b")],
                           [position(1, 2, 1), position(2, 1, 4)],
                           {1: [accept(1)], 2: [accept(2)]})
    assert report["accepted_closed_bag_net_sol"] == "2"
    assert report["callers"][0]["signed_bag_influence_pct"] == "-50.0"
    assert report["callers"][0]["positive_contribution_weight_pct"] == "0"
    assert report["callers"][1]["positive_contribution_weight_pct"] == "100"


def test_one_call_can_attribute_only_one_trade() -> None:
    first = position(1, 1, 2)
    second = {**position(1, 1, 10), "wallet_address": "another-wallet",
              "position_first_buy_at": "2026-12-25T03:00:00+00:00"}
    report = reward_report([call(1, "a")], [second, first], {1: [accept(1)]})
    assert report["accepted_closed_bag_net_sol"] == "1"
    assert report["excluded_position_counts"]["subsequent_position_for_call"] == 1
