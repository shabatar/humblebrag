"""Client for Ollama on this computer. Refuses remote servers and cloud models."""
import ipaddress
import json
import os
from urllib.parse import urlsplit

import httpx


class LLMError(Exception):
    """Message is shown to the user."""


def base_url() -> str:
    raw = os.environ.get("POST_STUDIO_OLLAMA", "http://127.0.0.1:11434").rstrip("/")
    host = urlsplit(raw).hostname or ""
    try:
        local = ipaddress.ip_address(host).is_loopback
    except ValueError:
        local = host == "localhost"
    if not local:
        raise LLMError("POST_STUDIO_OLLAMA points to another computer. Humblebrag only uses AI on this one.")
    return raw


def _client(timeout) -> httpx.AsyncClient:
    # trust_env=False: never route local AI traffic through a system proxy.
    return httpx.AsyncClient(base_url=base_url(), timeout=timeout, trust_env=False)


def _is_local(m: dict) -> bool:
    return not (m.get("remote_host") or m.get("remote_model") or m["name"].endswith("cloud"))


async def models() -> list[dict]:
    """Local models that can write text, best guess first."""
    try:
        async with _client(5) as c:
            r = await c.get("/api/tags")
            r.raise_for_status()
    except httpx.HTTPError as e:
        raise LLMError("Ollama isn't running. Open the Ollama app or run “ollama serve”.") from e
    found = []
    for m in r.json().get("models", []):
        caps = m.get("capabilities")
        if caps is None:
            caps = [] if "embed" in m["name"] else ["completion"]
        if _is_local(m) and "completion" in caps:
            found.append({"name": m["name"], "size": m.get("size", 0), "vision": "vision" in caps,
                          "thinking": "thinking" in caps, "family": m.get("details", {}).get("family", "")})
    return sorted(found, key=lambda m: ("coder" in m["name"], -m["size"]))


async def pick(preferred: str = "", vision: bool = False) -> dict:
    available = await models()
    if vision:
        available = [m for m in available if m["vision"]]
        if not available:
            raise LLMError("No installed model can read images. Describe the picture yourself, "
                           "or install a vision model in Ollama.")
    if not available:
        raise LLMError("Ollama has no writing model yet. Install one, for example: ollama pull qwen3.6")
    return next((m for m in available if m["name"] == preferred), available[0])


def _body(model: dict, messages: list, stream: bool, temperature: float, schema=None, limit: int = 3000) -> dict:
    body = {"model": model["name"], "messages": messages, "stream": stream, "keep_alive": "20m",
            "options": {"temperature": temperature, "num_ctx": 16384, "num_predict": limit}}
    if model["thinking"]:
        # gpt-oss cannot switch reasoning off, only turn it down.
        body["think"] = "low" if model["family"] == "gptoss" else False
    if schema:
        body["format"] = schema
    return body


async def stream(model: dict, messages: list, temperature: float = 0.6):
    try:
        async with _client(httpx.Timeout(600, connect=5)) as c:  # noqa: SIM117 (easier to read nested)
            async with c.stream("POST", "/api/chat", json=_body(model, messages, True, temperature)) as r:
                if r.status_code != 200:
                    detail = (await r.aread()).decode(errors="replace")[:300]
                    raise LLMError(f"Ollama could not run {model['name']}: {detail}")
                async for line in r.aiter_lines():
                    if not line:
                        continue
                    chunk = json.loads(line)
                    if chunk.get("error"):
                        raise LLMError(f"Ollama stopped: {chunk['error']}")
                    text = chunk.get("message", {}).get("content", "")
                    if text:
                        yield text
    except httpx.HTTPError as e:
        raise LLMError("Lost the connection to Ollama. Check that it is still running.") from e


async def complete(model: dict, messages: list, temperature: float = 0.4, schema=None, limit: int = 3000) -> str:
    try:
        async with _client(httpx.Timeout(600, connect=5)) as c:
            r = await c.post("/api/chat", json=_body(model, messages, False, temperature, schema, limit))
    except httpx.HTTPError as e:
        raise LLMError("Lost the connection to Ollama. Check that it is still running.") from e
    if r.status_code != 200:
        raise LLMError(f"Ollama could not run {model['name']}: {r.text[:300]}")
    return r.json()["message"]["content"].strip()


async def complete_list(model: dict, messages: list, count: int, temperature: float = 0.8) -> list[str]:
    schema = {"type": "object", "required": ["items"], "properties": {
        "items": {"type": "array", "items": {"type": "string"}, "minItems": count, "maxItems": count}}}
    raw = await complete(model, messages, temperature, schema)
    try:
        items = json.loads(raw)["items"]
        return [str(i).strip() for i in items if str(i).strip()]
    except (ValueError, KeyError, TypeError) as e:
        raise LLMError("The model returned an unusable answer. Try again.") from e
