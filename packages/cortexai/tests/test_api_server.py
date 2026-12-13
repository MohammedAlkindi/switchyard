import json
from unittest.mock import MagicMock
import pytest
from fastapi.testclient import TestClient
from api.server import create_api_app, estimate_tokens


TOKEN = "test-token-" + "x" * 32
PORT = "8000"


@pytest.fixture(autouse=True)
def _gateway_env(monkeypatch, tmp_path):
    monkeypatch.setenv("FLEET_GATEWAY_TOKEN", TOKEN)
    monkeypatch.setenv("FLEET_GATEWAY_PORT", PORT)
    monkeypatch.setenv("FLEET_GATEWAY_TOKEN_FILE", str(tmp_path / "gateway-token"))
    monkeypatch.delenv("CORTEXAI_MAX_BODY_BYTES", raising=False)
    monkeypatch.delenv("CORTEXAI_RATE_LIMIT", raising=False)


def _client(app, token=TOKEN, host="127.0.0.1:8000"):
    # The Host header is set directly, not through base_url: older Starlette
    # test clients cannot parse a bracketed IPv6 host in a URL.
    headers = {"Host": host}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return TestClient(app, base_url="http://127.0.0.1:8000", headers=headers)


def test_estimate_tokens():
    assert estimate_tokens("hello") >= 1
    assert estimate_tokens("a" * 100) == 25


def test_health_endpoint():
    app = create_api_app()
    client = _client(app)
    res = client.get("/health")
    assert res.status_code == 200
    data = res.json()
    assert data["status"] == "ok"
    assert data["service"] == "switchyard-cortexai-gateway"


def test_fleet_endpoints():
    app = create_api_app()
    client = _client(app)
    res = client.get("/fleet/status")
    assert res.status_code == 200
    assert "activeAgents" in res.json()

    res_agents = client.get("/fleet/agents")
    assert res_agents.status_code == 200
    assert res_agents.json()["ok"] is True


def test_models_endpoint():
    mock_core = MagicMock()
    mock_core.model_manager.list_models.return_value = ["local-llama"]
    app = create_api_app(mock_core)
    client = _client(app)
    res = client.get("/v1/models")
    assert res.status_code == 200
    model_ids = [m["id"] for m in res.json()["data"]]
    assert "gpt-4o" in model_ids
    assert "local-llama" in model_ids


def test_chat_completions_simulation_and_billing():
    mock_core = MagicMock()
    mock_core.anthropic_client.ready = False
    mock_core.openai_client.ready = False
    mock_core.billing.calculate_cost.return_value = 0.0001

    app = create_api_app(mock_core)
    client = _client(app)

    payload = {
        "model": "claude-sonnet-4-20250514",
        "messages": [{"role": "user", "content": "Hello fleet"}],
    }
    res = client.post("/v1/chat/completions", json=payload, headers={"x-fleet-agent": "agent-test"})
    assert res.status_code == 200
    data = res.json()
    assert data["object"] == "chat.completion"
    assert len(data["choices"]) == 1
    assert "usage" in data
    assert mock_core.billing.log_usage.called


def _sse_data(res):
    return [ln[len("data: "):] for ln in res.text.splitlines() if ln.startswith("data: ")]


def test_chat_completions_stream_simulation():
    mock_core = MagicMock()
    mock_core.anthropic_client.ready = False
    mock_core.openai_client.ready = False
    mock_core.billing.calculate_cost.return_value = 0.0
    client = _client(create_api_app(mock_core))
    # model with no matching prefix and no ready client falls back to the simulation
    res = client.post("/v1/chat/completions", json={"model": "local-x", "stream": True,
                      "messages": [{"role": "user", "content": "hi"}]})
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("text/event-stream")
    events = _sse_data(res)
    assert events[-1] == "[DONE]"
    chunks = [json.loads(e) for e in events[:-1]]
    assert all(c["object"] == "chat.completion.chunk" for c in chunks)
    assert chunks[0]["choices"][0]["delta"] == {"role": "assistant"}
    assert chunks[-1]["choices"][0]["finish_reason"] == "stop"
    text = "".join(c["choices"][0]["delta"].get("content", "") for c in chunks)
    assert "Gateway Simulation" in text
    assert mock_core.billing.log_usage.called


def test_chat_completions_stream_uses_client_stream():
    def fake_stream(messages, system, model, max_tokens, on_token, stop_check):
        for t in ["Hel", "lo"]:
            on_token(t)

    mock_core = MagicMock()
    mock_core.anthropic_client.stream_chat.side_effect = fake_stream
    mock_core.billing.calculate_cost.return_value = 0.0
    client = _client(create_api_app(mock_core))
    res = client.post("/v1/chat/completions", json={"model": "claude-sonnet-4-20250514", "stream": True,
                      "messages": [{"role": "user", "content": "hi"}]})
    chunks = [json.loads(e) for e in _sse_data(res)[:-1]]
    text = "".join(c["choices"][0]["delta"].get("content", "") for c in chunks)
    assert text == "Hello"


def test_chat_completions_stream_error_event():
    mock_core = MagicMock()
    mock_core.anthropic_client.stream_chat.side_effect = RuntimeError("boom")
    client = _client(create_api_app(mock_core))
    res = client.post("/v1/chat/completions", json={"model": "claude-x", "stream": True,
                      "messages": [{"role": "user", "content": "hi"}]})
    events = _sse_data(res)
    assert "boom" in events[-2]
    assert events[-1] == "[DONE]"


def test_chat_completions_stream_include_usage_chunk():
    def fake_stream(messages, system, model, max_tokens, on_token, stop_check):
        for t in ["Hello ", "world"]:
            on_token(t)

    mock_core = MagicMock()
    mock_core.anthropic_client.stream_chat.side_effect = fake_stream
    mock_core.billing.calculate_cost.return_value = 0.0
    client = _client(create_api_app(mock_core))
    res = client.post("/v1/chat/completions", json={"model": "claude-x", "stream": True,
                      "stream_options": {"include_usage": True},
                      "messages": [{"role": "user", "content": "hi there"}]})
    events = _sse_data(res)
    assert events[-1] == "[DONE]"
    chunks = [json.loads(e) for e in events[:-1]]
    final = chunks[-1]
    assert final["choices"] == []
    assert final["usage"]["total_tokens"] == final["usage"]["prompt_tokens"] + final["usage"]["completion_tokens"]
    assert final["usage"]["completion_tokens"] > 0
    assert all(c["usage"] is None for c in chunks[:-1])
    assert chunks[-2]["choices"][0]["finish_reason"] == "stop"
    assert mock_core.billing.log_usage.call_count == 1


def test_chat_completions_stream_without_include_usage_has_no_usage_field():
    mock_core = MagicMock()
    mock_core.anthropic_client.ready = False
    mock_core.openai_client.ready = False
    mock_core.billing.calculate_cost.return_value = 0.0
    client = _client(create_api_app(mock_core))
    res = client.post("/v1/chat/completions", json={"model": "local-x", "stream": True,
                      "messages": [{"role": "user", "content": "hi"}]})
    chunks = [json.loads(e) for e in _sse_data(res)[:-1]]
    assert all("usage" not in c for c in chunks)


def test_chat_completions_stream_error_bills_partial_output_once():
    def fake_stream(messages, system, model, max_tokens, on_token, stop_check):
        on_token("partial output ")
        raise RuntimeError("upstream reset")

    mock_core = MagicMock()
    mock_core.anthropic_client.stream_chat.side_effect = fake_stream
    mock_core.billing.calculate_cost.return_value = 0.0
    client = _client(create_api_app(mock_core))
    res = client.post("/v1/chat/completions", json={"model": "claude-x", "stream": True,
                      "messages": [{"role": "user", "content": "hi"}]})
    events = _sse_data(res)
    err = json.loads(events[-2])
    assert err["error"]["message"] == "upstream reset"
    assert err["choices"][0]["finish_reason"] == "error"
    assert mock_core.billing.log_usage.call_count == 1
    total_tokens = mock_core.billing.log_usage.call_args[0][2]
    assert total_tokens > estimate_tokens("hi")


# ---- gateway hardening ----

ROUTES = [
    ("get", "/health"),
    ("get", "/fleet/agents"),
    ("get", "/fleet/status"),
    ("get", "/v1/models"),
    ("post", "/v1/chat/completions"),
    ("post", "/v1/completions"),
]


def _billing_core():
    core = MagicMock()
    core.anthropic_client.ready = False
    core.openai_client.ready = False
    core.billing.calculate_cost.return_value = 0.0
    return core


@pytest.mark.parametrize("method,path", ROUTES)
def test_every_route_requires_the_token(method, path):
    app = create_api_app(_billing_core())
    no_auth = _client(app, token=None)
    assert getattr(no_auth, method)(path).status_code == 401
    wrong = _client(app, token="wrong-" + "y" * 32)
    assert getattr(wrong, method)(path).status_code == 401
    assert _client(app).get("/health").status_code == 200


def test_x_api_key_header_is_accepted():
    app = create_api_app()
    client = _client(app, token=None)
    assert client.get("/health", headers={"x-api-key": TOKEN}).status_code == 200


def test_no_cors_headers_even_with_a_valid_token():
    client = _client(create_api_app())
    res = client.get("/health", headers={"Origin": "https://evil.example"})
    assert res.status_code == 200
    assert "access-control-allow-origin" not in res.headers
    pre = client.options("/v1/chat/completions", headers={
        "Origin": "https://evil.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
    })
    assert "access-control-allow-origin" not in pre.headers
    assert pre.status_code >= 400


@pytest.mark.parametrize("host", ["evil.example", "127.0.0.1:9999", "localhost:81", "10.0.0.5:8000"])
def test_foreign_host_header_is_rejected_even_with_a_valid_token(host):
    client = _client(create_api_app(), host=host)
    res = client.get("/health")
    assert 400 <= res.status_code < 500


@pytest.mark.parametrize("host", ["127.0.0.1:8000", "localhost:8000", "[::1]:8000"])
def test_loopback_host_headers_are_accepted(host):
    assert _client(create_api_app(), host=host).get("/health").status_code == 200


def test_oversized_content_length_is_413_and_never_billed(monkeypatch):
    monkeypatch.setenv("CORTEXAI_MAX_BODY_BYTES", "1000")
    core = _billing_core()
    client = _client(create_api_app(core))
    big = {"model": "local-x", "messages": [{"role": "user", "content": "a" * 5000}]}
    res = client.post("/v1/chat/completions", json=big)
    assert res.status_code == 413
    assert not core.billing.log_usage.called


def test_oversized_chunked_body_is_413(monkeypatch):
    monkeypatch.setenv("CORTEXAI_MAX_BODY_BYTES", "1000")
    core = _billing_core()
    client = _client(create_api_app(core))

    def chunks():
        for _ in range(10):
            yield b'{"a":"' + b"a" * 400 + b'"}'

    res = client.post("/v1/chat/completions", content=chunks(),
                      headers={"content-type": "application/json"})
    assert res.status_code == 413
    assert not core.billing.log_usage.called


def test_small_body_still_works_under_the_limit(monkeypatch):
    monkeypatch.setenv("CORTEXAI_MAX_BODY_BYTES", "1000")
    client = _client(create_api_app(_billing_core()))
    res = client.post("/v1/chat/completions", json={"model": "local-x",
                      "messages": [{"role": "user", "content": "hi"}]})
    assert res.status_code == 200


def test_unauthenticated_identity_header_is_never_billed():
    core = _billing_core()
    client = _client(create_api_app(core), token=None)
    res = client.post("/v1/chat/completions",
                      json={"model": "local-x", "messages": [{"role": "user", "content": "hi"}]},
                      headers={"x-fleet-agent": "victim-agent"})
    assert res.status_code == 401
    assert not core.billing.log_usage.called


def test_authenticated_identity_is_sanitised_before_billing():
    core = _billing_core()
    client = _client(create_api_app(core))
    client.post("/v1/chat/completions",
                json={"model": "local-x", "messages": [{"role": "user", "content": "hi"}]},
                headers={"x-fleet-agent": "agent-1" + "z" * 200})
    agent = core.billing.log_usage.call_args[0][0]
    assert agent.startswith("agent-1")
    assert len(agent) <= 64


def test_rate_limit_returns_429(monkeypatch):
    monkeypatch.setenv("CORTEXAI_RATE_LIMIT", "2")
    core = _billing_core()
    client = _client(create_api_app(core))
    payload = {"model": "local-x", "messages": [{"role": "user", "content": "hi"}]}
    codes = [client.post("/v1/chat/completions", json=payload).status_code for _ in range(4)]
    assert codes[:2] == [200, 200]
    assert codes[2:] == [429, 429]
    assert core.billing.log_usage.call_count == 2


def test_requests_are_audited():
    core = _billing_core()
    client = _client(create_api_app(core))
    client.post("/v1/chat/completions", json={"model": "local-x",
                "messages": [{"role": "user", "content": "hi"}]},
                headers={"x-fleet-agent": "agent-audit"})
    assert core.compliance.record.called
    assert core.compliance.record.call_args[0][0] == "agent-audit"


def test_server_without_a_token_generates_one_and_never_runs_open(monkeypatch, tmp_path, capsys):
    monkeypatch.delenv("FLEET_GATEWAY_TOKEN", raising=False)
    token_file = tmp_path / "generated-token"
    monkeypatch.setenv("FLEET_GATEWAY_TOKEN_FILE", str(token_file))
    app = create_api_app()
    assert _client(app, token=None).get("/health").status_code == 401
    assert token_file.exists()
    generated = token_file.read_text(encoding="utf-8").strip()
    assert len(generated) >= 32
    assert _client(app, token=generated).get("/health").status_code == 200
    out = capsys.readouterr()
    assert str(token_file) in out.out + out.err
    assert generated not in out.out + out.err
