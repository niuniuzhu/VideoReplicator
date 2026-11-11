"""Diagnostic records for individual outbound model requests."""
import json
import logging
from urllib.parse import urlsplit, urlunsplit

from .storage import identifier, now, write_json


def log_value(value, key=""):
    """Keep diagnostic content, omit credentials and inline media bytes."""
    if key.lower() in ("api_key", "authorization", "password", "access_token", "token", "x-api-key", "api-key", "cookie", "set-cookie"):
        return "[REDACTED]"
    if isinstance(value, dict):
        return {k: log_value(v, k) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [log_value(v, key) for v in value]
    if isinstance(value, bytes):
        return {"media_bytes": len(value)}
    if isinstance(value, str) and (value.startswith("data:") or key == "data"):
        return f"[inline media omitted; {len(value)} characters]"
    if isinstance(value, str) and value.startswith(("https://", "http://")):
        try:
            url = urlsplit(value)
            return urlunsplit((url.scheme, url.netloc.rsplit("@", 1)[-1], url.path, "", ""))
        except ValueError:
            return "[invalid URL]"
    if key == "b64_json" and isinstance(value, str):
        return f"[image omitted; {len(value)} characters]"
    return value


def start_call(folder, role, model, tag, url, request, attempt):
    call_id = identifier("call")
    entry = {"id": call_id, "role": role, "model": model, "tag": tag,
             "started_at": now(), "status": "running", "attempt": attempt, "url": url,
             "request": log_value(request), "response": None, "http_status": None,
             "usage": None, "elapsed_seconds": None, "error": None}
    return folder / "calls" / (call_id + ".json"), entry


def write_call(config, path, entry):
    clean = json.loads(config.redact(json.dumps(entry)))
    write_json(path, clean)
    if path.parent.name == "calls":
        summary = {k: v for k, v in clean.items() if k not in ("request", "response")}
        try:
            write_json(path.parent.parent / "call-summaries" / path.name, summary)
        except OSError:
            logging.getLogger(__name__).warning("Cannot cache summary for %s", path.name)
