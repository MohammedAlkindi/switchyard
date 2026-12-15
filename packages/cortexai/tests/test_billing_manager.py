import json
import importlib
import sys
import os
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))


def _make_manager(tmp_dir):
    import services.billing as mod
    importlib.reload(mod)  # reset module state first
    mod._BILLING_PATH = Path(tmp_dir) / "billing.jsonl"  # patch after reload, before creating manager
    return mod.BillingManager()


def test_log_usage_writes_to_file():
    with tempfile.TemporaryDirectory() as tmp:
        mgr = _make_manager(tmp)
        mgr.log_usage("user", "claude-sonnet-4", 100, 0.0003)
        mgr.close()
        path = Path(tmp) / "billing.jsonl"
        assert path.exists()
        record = json.loads(path.read_text().strip())
        assert record["user"] == "user"
        assert record["tokens"] == 100
        assert record["model"] == "claude-sonnet-4"


def test_get_report_all():
    with tempfile.TemporaryDirectory() as tmp:
        mgr = _make_manager(tmp)
        mgr.log_usage("alice", "model-a", 100, 0.01)
        mgr.log_usage("bob", "model-b", 200, 0.02)
        mgr.close()
        assert len(mgr.get_report()) == 2


def test_get_report_filters_by_user():
    with tempfile.TemporaryDirectory() as tmp:
        mgr = _make_manager(tmp)
        mgr.log_usage("alice", "model-a", 100, 0.01)
        mgr.log_usage("bob", "model-b", 200, 0.02)
        mgr.close()
        assert len(mgr.get_report("alice")) == 1
        assert mgr.get_report("alice")[0]["user"] == "alice"


def test_close_is_idempotent():
    with tempfile.TemporaryDirectory() as tmp:
        mgr = _make_manager(tmp)
        mgr.close()
        mgr.close()  # should not raise


def test_export_creates_json():
    with tempfile.TemporaryDirectory() as tmp:
        mgr = _make_manager(tmp)
        mgr.log_usage("alice", "model-a", 100, 0.01)
        out = str(Path(tmp) / "billing_export.json")
        mgr.export(out)
        mgr.close()
        data = json.loads(Path(out).read_text(encoding="utf-8"))
        assert len(data) == 1
        assert data[0]["user"] == "alice"


def _table_rate(model):
    import services.billing as mod
    entry = json.loads(mod._PRICES_PATH.read_text(encoding="utf-8"))["models"][model]
    return {"input": float(entry["input"]), "output": float(entry["output"])}


def test_rate_is_the_models_own_and_not_a_shorter_name_inside_it():
    with tempfile.TemporaryDirectory() as tmp:
        mgr = _make_manager(tmp)
        for model in ("claude-opus-4", "claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5"):
            assert mgr.get_model_rate(model) == _table_rate(model), model
        assert mgr.get_model_rate("claude-haiku-4-5-20251001") == _table_rate("claude-haiku-4-5")
        assert mgr.get_model_rate("claude-opus-4-5@20251101") == _table_rate("claude-opus-4-5")
        mgr.close()


def test_a_model_without_a_price_is_not_billed_at_a_guess():
    with tempfile.TemporaryDirectory() as tmp:
        mgr = _make_manager(tmp)
        for model in ("gpt-4o", "llama-3", "claude-opus-4-99", ""):
            assert mgr.get_model_rate(model) is None, model
            assert mgr.calculate_cost(model, 1_000_000, 1_000_000) == 0.0
        mgr.close()
