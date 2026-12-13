import hashlib
import hmac
import json
import logging
import os
import queue
import re
import secrets
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Union

log = logging.getLogger("CortexAI")

try:
    from services.rate_limiter import RateLimiter
except ImportError:  # pragma: no cover
    RateLimiter = None  # type: ignore

try:
    from fastapi import FastAPI, Header, Request
    from fastapi.responses import JSONResponse, StreamingResponse
    HAS_FASTAPI = True
except ImportError:
    HAS_FASTAPI = False


DEFAULT_MAX_BODY_BYTES = 1024 * 1024
DEFAULT_RATE_LIMIT_PER_MINUTE = 600
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
_AGENT_ID_BAD_CHARS = re.compile(r"[^A-Za-z0-9._:@/-]")


def _env_int(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except ValueError:
        return default
    return value if value > 0 else default


def default_token_file() -> Path:
    override = os.environ.get("FLEET_GATEWAY_TOKEN_FILE")
    if override:
        return Path(override)
    return Path.home() / ".switchyard" / "gateway-token"


def resolve_gateway_token(token: Optional[str] = None) -> str:
    """Return the bearer token: explicit arg, then FLEET_GATEWAY_TOKEN, else a new random one.

    A generated token is written to a private file and only the file path is
    printed, so the gateway never runs without auth and never logs the secret.
    """
    token = token or os.environ.get("FLEET_GATEWAY_TOKEN")
    if token:
        return token
    token = secrets.token_urlsafe(32)
    path = default_token_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(token + "\n", encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    print(f"CortexAI gateway: no FLEET_GATEWAY_TOKEN set, generated one. Read it from {path}", flush=True)
    return token


def clean_agent_id(raw: Any) -> str:
    """Make a caller-supplied agent id safe for logs and the billing file."""
    text = _AGENT_ID_BAD_CHARS.sub("_", str(raw))[:64]
    return text or "fleet-agent"


def _host_allowed(host_header: str, port: Optional[str]) -> bool:
    host_header = host_header.strip().lower()
    if host_header.startswith("["):
        end = host_header.find("]")
        if end == -1:
            return False
        name, rest = host_header[1:end], host_header[end + 1:]
        host_port = rest[1:] if rest.startswith(":") else None
        if rest and not rest.startswith(":"):
            return False
    else:
        name, sep, host_port = host_header.partition(":")
        host_port = host_port if sep else None
    if name not in LOOPBACK_HOSTS:
        return False
    if port is not None and host_port != port:
        return False
    return True


class _BodyTooLarge(Exception):
    pass


class GatewayGuard:
    """ASGI middleware: Host check (DNS rebinding), bearer token, body size cap.

    Runs before any route, so no handler sees an unauthenticated or oversized request.
    """

    def __init__(self, app: Any, token: str, port: Optional[str], max_body: int):
        self.app = app
        self._token = token.encode("utf-8")
        self._port = port
        self._max_body = max_body

    async def _reject(self, scope, receive, send, status: int, message: str, headers=None):
        response = JSONResponse(
            status_code=status,
            content={"error": {"message": message, "type": "gateway_error"}},
            headers=headers,
        )
        await response(scope, receive, send)

    def _authorized(self, headers: Dict[str, str]) -> bool:
        presented = ""
        auth = headers.get("authorization", "")
        if auth.lower().startswith("bearer "):
            presented = auth[7:].strip()
        if not presented:
            presented = headers.get("x-api-key", "").strip()
        return hmac.compare_digest(presented.encode("utf-8"), self._token)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            # No websocket routes exist; refuse rather than pass through unchecked.
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            else:
                await self.app(scope, receive, send)
            return
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope["headers"]}
        if not _host_allowed(headers.get("host", ""), self._port):
            await self._reject(scope, receive, send, 400, "Invalid Host header")
            return
        if not self._authorized(headers):
            await self._reject(scope, receive, send, 401, "Missing or invalid gateway token",
                               {"WWW-Authenticate": "Bearer"})
            return
        declared = headers.get("content-length")
        if declared is not None:
            try:
                too_big = int(declared) > self._max_body
            except ValueError:
                too_big = True
            if too_big:
                await self._reject(scope, receive, send, 413, "Request body too large")
                return
        seen = 0

        async def limited_receive():
            nonlocal seen
            message = await receive()
            if message["type"] == "http.request":
                seen += len(message.get("body", b""))
                if seen > self._max_body:
                    raise _BodyTooLarge()
            return message

        started = False

        async def tracking_send(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracking_send)
        except _BodyTooLarge:
            if not started:
                await self._reject(scope, receive, send, 413, "Request body too large")


def find_fleet_state(start_dir: Optional[Path] = None) -> Optional[Dict[str, Any]]:
    """Look up the directory tree to find Switchyard's .fleet/state.json file."""
    curr = (start_dir or Path(__file__).resolve().parent).resolve()
    for _ in range(6):
        state_file = curr / ".fleet" / "state.json"
        if state_file.exists():
            try:
                return json.loads(state_file.read_text(encoding="utf-8"))
            except Exception as e:
                log.warning(f"Could not parse fleet state at {state_file}: {e}")
                return None
        if curr.parent == curr:
            break
        curr = curr.parent
    return None


def estimate_tokens(text: str) -> int:
    """Rough token count estimation (approx 4 chars per token)."""
    return max(1, len(text) // 4)


def _pick_client(core: Optional[Any], model: str) -> Optional[Any]:
    """Same routing as the non-streaming path: model prefix first, then any ready client."""
    if not core:
        return None
    if model.startswith("claude-") and hasattr(core, "anthropic_client"):
        return core.anthropic_client
    if model.startswith(("gpt-", "o1", "o3")) and hasattr(core, "openai_client"):
        return core.openai_client
    for name in ("anthropic_client", "openai_client"):
        client = getattr(core, name, None)
        if client is not None and getattr(client, "ready", False):
            return client
    return None


def iter_stream_text(client: Optional[Any], messages: List[Dict], model: str, max_tokens: int, simulated: str):
    """Yield text chunks. Runs the client's callback-based stream_chat in a thread."""
    if client is None or not hasattr(client, "stream_chat"):
        for word in simulated.split(" "):
            yield word + " "
        return
    q: "queue.Queue[Any]" = queue.Queue()
    done = object()
    cancelled = threading.Event()

    def work():
        try:
            client.stream_chat(
                messages,
                "",
                model,
                max_tokens,
                on_token=q.put,
                stop_check=cancelled.is_set,
            )
        except Exception as e:  # surfaced to the consumer below
            q.put(e)
        finally:
            q.put(done)

    threading.Thread(target=work, daemon=True).start()
    try:
        while True:
            item = q.get()
            if item is done:
                return
            if isinstance(item, Exception):
                raise item
            yield item
    finally:
        cancelled.set()


def sse_event(data: Any) -> str:
    payload = data if isinstance(data, str) else json.dumps(data)
    return f"data: {payload}\n\n"


def create_api_app(
    ai_core: Optional[Any] = None,
    token: Optional[str] = None,
    port: Optional[str] = None,
) -> Any:
    """Build the gateway app. Every route needs the bearer token (see resolve_gateway_token)."""
    if not HAS_FASTAPI:
        log.warning("FastAPI not installed. Run: pip install fastapi uvicorn")
        return None

    def get_core() -> Optional[Any]:
        nonlocal ai_core
        if ai_core is None:
            try:
                from core.ai_core import AICore
                ai_core = AICore()
            except Exception as e:
                log.warning(f"Could not initialize full AICore: {e}")
                ai_core = None
        return ai_core

    app = FastAPI(
        title="Switchyard Fleet & CortexAI Gateway",
        description="Local OpenAI-compatible model proxy and fleet gateway for Switchyard coding agents.",
        version="1.1.0",
    )

    # No CORS: browsers must not call this API cross-origin.
    # `port` (or FLEET_GATEWAY_PORT) pins the Host header port; if neither is
    # set, any port on a loopback name is accepted.
    bound_port = port or os.environ.get("FLEET_GATEWAY_PORT") or None
    app.add_middleware(
        GatewayGuard,
        token=resolve_gateway_token(token),
        port=str(bound_port) if bound_port else None,
        max_body=_env_int("CORTEXAI_MAX_BODY_BYTES", DEFAULT_MAX_BODY_BYTES),
    )

    rate_limiter = (
        RateLimiter(_env_int("CORTEXAI_RATE_LIMIT", DEFAULT_RATE_LIMIT_PER_MINUTE))
        if RateLimiter is not None
        else None
    )

    def rate_limited() -> Optional[Any]:
        # One bearer token means one caller, so the limit is global: a
        # caller-chosen agent id must not buy a fresh quota.
        if rate_limiter is None or rate_limiter.allow("gateway"):
            return None
        return JSONResponse(status_code=429, content={"error": {"message": "Rate limit exceeded", "type": "rate_limit"}})

    def audit(core: Optional[Any], agent_id: str, action: str, model: str) -> None:
        compliance = getattr(core, "compliance", None) if core else None
        if compliance is not None:
            try:
                compliance.record(agent_id, action, model)
            except Exception as e:
                log.warning(f"Audit record failed: {e}")

    @app.get("/health")
    def health():
        return {
            "status": "ok",
            "service": "switchyard-cortexai-gateway",
            "timestamp": datetime.now().isoformat(),
        }

    @app.get("/fleet/agents")
    def list_fleet_agents():
        state = find_fleet_state()
        if not state:
            return {"ok": True, "agents": {}, "message": "No .fleet/state.json found"}
        return {"ok": True, "agents": state.get("agents", {})}

    @app.get("/fleet/status")
    def fleet_status():
        state = find_fleet_state()
        agents = state.get("agents", {}) if state else {}
        return {
            "ok": True,
            "activeAgents": len(agents),
            "agents": list(agents.keys()),
        }

    @app.get("/v1/models")
    def list_models():
        default_models = [
            {"id": "claude-sonnet-4-20250514", "object": "model", "owned_by": "anthropic"},
            {"id": "claude-opus-4", "object": "model", "owned_by": "anthropic"},
            {"id": "claude-haiku-4", "object": "model", "owned_by": "anthropic"},
            {"id": "gpt-4o", "object": "model", "owned_by": "openai"},
            {"id": "gpt-4o-mini", "object": "model", "owned_by": "openai"},
        ]
        core = get_core()
        if core and hasattr(core, "model_manager"):
            extra = core.model_manager.list_models()
            for m in extra:
                default_models.append({"id": m, "object": "model", "owned_by": "local"})
        return {"object": "list", "data": default_models}

    @app.post("/v1/chat/completions")
    async def chat_completions(request: Request, x_fleet_agent: Optional[str] = Header(None)):
        limited = rate_limited()
        if limited is not None:
            return limited
        body = await request.json()
        model = body.get("model", "claude-sonnet-4-20250514")
        messages = body.get("messages", [])
        max_tokens = body.get("max_tokens", 2048)
        temperature = body.get("temperature", 0.7)
        agent_id = clean_agent_id(x_fleet_agent or body.get("user", "fleet-agent"))

        prompt_text = " ".join([m.get("content", "") for m in messages if isinstance(m.get("content"), str)])
        prompt_tokens = estimate_tokens(prompt_text)

        response_text = ""
        core = get_core()
        audit(core, agent_id, "chat.completions", str(model))

        if body.get("stream"):
            chat_id = f"chatcmpl-{hashlib.md5((prompt_text + str(time.time())).encode()).hexdigest()[:12]}"
            created = int(time.time())
            simulated = f"[Switchyard Gateway Simulation] Responding from model {model} for agent {agent_id}."
            client = _pick_client(core, model)

            # OpenAI `stream_options.include_usage`: every chunk carries
            # `usage: null`, and one extra chunk with empty `choices` carries
            # the totals just before [DONE].
            stream_options = body.get("stream_options") or {}
            include_usage = bool(isinstance(stream_options, dict) and stream_options.get("include_usage"))

            def chunk(delta: Dict[str, Any], finish: Optional[str] = None) -> Dict[str, Any]:
                c = {
                    "id": chat_id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": model,
                    "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
                }
                if include_usage:
                    c["usage"] = None
                return c

            def event_stream():
                collected: List[str] = []
                billed = False

                def bill() -> Dict[str, int]:
                    # Bill whatever was generated, also on error or client
                    # disconnect: the provider charged for those tokens.
                    nonlocal billed
                    completion_tokens = estimate_tokens("".join(collected)) if collected else 0
                    if not billed and core and hasattr(core, "billing"):
                        billed = True
                        cost = core.billing.calculate_cost(model, prompt_tokens, completion_tokens)
                        core.billing.log_usage(agent_id, model, prompt_tokens + completion_tokens, cost)
                    return {
                        "prompt_tokens": prompt_tokens,
                        "completion_tokens": completion_tokens,
                        "total_tokens": prompt_tokens + completion_tokens,
                    }

                try:
                    yield sse_event(chunk({"role": "assistant"}))
                    try:
                        for text in iter_stream_text(client, messages, model, max_tokens, simulated):
                            collected.append(text)
                            yield sse_event(chunk({"content": text}))
                    except Exception as e:
                        log.error(f"Streaming error: {e}", exc_info=True)
                        # Mid-stream error: an error object plus a terminal
                        # choice with finish_reason "error" (OpenRouter's shape).
                        err = chunk({}, "error")
                        err["error"] = {"message": str(e), "type": "gateway_error"}
                        bill()
                        yield sse_event(err)
                        yield sse_event("[DONE]")
                        return
                    usage = bill()
                    yield sse_event(chunk({}, "stop"))
                    if include_usage:
                        final = chunk({})
                        final["choices"] = []
                        final["usage"] = usage
                        yield sse_event(final)
                    yield sse_event("[DONE]")
                finally:
                    bill()  # no-op unless the client disconnected mid-stream

            return StreamingResponse(event_stream(), media_type="text/event-stream")
        try:
            if model.startswith("claude-") and core and hasattr(core, "anthropic_client"):
                response_text = core.anthropic_client.chat(messages, model=model, max_tokens=max_tokens)
            elif (model.startswith("gpt-") or model.startswith("o1") or model.startswith("o3")) and core and hasattr(core, "openai_client"):
                response_text = core.openai_client.chat(messages, model=model, max_tokens=max_tokens)
            elif core and hasattr(core, "anthropic_client") and core.anthropic_client.ready:
                response_text = core.anthropic_client.chat(messages, model=model, max_tokens=max_tokens)
            elif core and hasattr(core, "openai_client") and core.openai_client.ready:
                response_text = core.openai_client.chat(messages, model=model, max_tokens=max_tokens)
            else:
                response_text = f"[Switchyard Gateway Simulation] Responding from model {model} for agent {agent_id}."

            completion_tokens = estimate_tokens(response_text)
            total_tokens = prompt_tokens + completion_tokens

            # Meter usage and cost via contextbill-synchronized billing manager
            if core and hasattr(core, "billing"):
                cost = core.billing.calculate_cost(model, prompt_tokens, completion_tokens)
                core.billing.log_usage(agent_id, model, total_tokens, cost)

            chat_id = f"chatcmpl-{hashlib.md5((prompt_text + str(time.time())).encode()).hexdigest()[:12]}"
            return {
                "id": chat_id,
                "object": "chat.completion",
                "created": int(time.time()),
                "model": model,
                "choices": [
                    {
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "content": response_text,
                        },
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": total_tokens,
                },
            }
        except Exception as e:
            log.error(f"Chat completion error: {e}", exc_info=True)
            return JSONResponse(status_code=500, content={"error": {"message": str(e), "type": "gateway_error"}})

    @app.post("/v1/completions")
    async def legacy_completions(request: Request, x_fleet_agent: Optional[str] = Header(None)):
        limited = rate_limited()
        if limited is not None:
            return limited
        body = await request.json()
        prompt = body.get("prompt", "")
        model = body.get("model", "claude-sonnet-4-20250514")
        max_tokens = body.get("max_tokens", 1024)
        agent_id = clean_agent_id(x_fleet_agent or body.get("user", "fleet-agent"))

        messages = [{"role": "user", "content": prompt}]
        prompt_tokens = estimate_tokens(prompt)

        core = get_core()
        audit(core, agent_id, "completions", str(model))
        try:
            if core and hasattr(core, "anthropic_client") and core.anthropic_client.ready:
                response_text = core.anthropic_client.chat(messages, model=model, max_tokens=max_tokens)
            elif core and hasattr(core, "openai_client") and core.openai_client.ready:
                response_text = core.openai_client.chat(messages, model=model, max_tokens=max_tokens)
            else:
                response_text = f"[Switchyard Gateway Simulation] Completion for model {model}."

            completion_tokens = estimate_tokens(response_text)
            total_tokens = prompt_tokens + completion_tokens

            if core and hasattr(core, "billing"):
                cost = core.billing.calculate_cost(model, prompt_tokens, completion_tokens)
                core.billing.log_usage(agent_id, model, total_tokens, cost)

            cmpl_id = f"cmpl-{hashlib.md5(prompt.encode()).hexdigest()[:8]}"
            return {
                "id": cmpl_id,
                "object": "text_completion",
                "created": int(time.time()),
                "model": model,
                "choices": [{"text": response_text, "index": 0, "finish_reason": "stop"}],
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": total_tokens,
                },
            }
        except Exception as e:
            log.error(f"Completions error: {e}", exc_info=True)
            return JSONResponse(status_code=500, content={"error": {"message": str(e), "type": "gateway_error"}})

    return app


def __getattr__(name: str) -> Any:
    # Built on first access so importing this module has no side effects
    # (token generation, files). `uvicorn api.server:app` triggers it.
    if name == "app":
        global _app
        if _app is None:
            _app = create_api_app()
        return _app
    raise AttributeError(name)


_app: Optional[Any] = None
