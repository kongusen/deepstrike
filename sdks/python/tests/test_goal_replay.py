"""The same verified ledgers are also consumed through Rust, Node and WASM."""

import json
from pathlib import Path

import pytest

from deepstrike.advanced import replay_goal

SUITES = json.loads(
    (Path(__file__).resolve().parents[3] / "fixtures/goal_replay_cases.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize(
    "suite,case",
    [pytest.param(s, c, id=c["name"]) for s in SUITES for c in s["cases"]],
)
def test_goal_replay(suite, case):
    ledger = {**suite["contract"], "events": [suite["pool"][key] for key in case["order"]]}
    if "error" in case:
        with pytest.raises(RuntimeError) as error:
            replay_goal(ledger)
        assert str(error.value) == case["error"]
    else:
        assert replay_goal(ledger) == case["expect"]
