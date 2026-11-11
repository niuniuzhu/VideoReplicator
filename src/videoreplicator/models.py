import json
from pathlib import Path
import os
import time

import httpx

from .media import data_uri
from .schema import parse_json
from .storage import identifier, now, read_json, write_json


def log_value(value, key=""):
    """Keep diagnostic content, omit credentials and inline media bytes."""
    if key.lower() in ("api_key", "authorization", "password", "access_token", "token"):
        return "[REDACTED]"
    if isinstance(value, dict):
        return {k: log_value(v, k) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [log_value(v, key) for v in value]
    if isinstance(value, bytes):
        return {"media_bytes": len(value)}
    if isinstance(value, str) and (value.startswith("data:") or (key == "data" and len(value) > 500)):
        return f"[inline media omitted; {len(value)} characters]"
    if key == "b64_json" and isinstance(value, str):
        return f"[image omitted; {len(value)} characters]"
    return value


class ModelClient:
    def __init__(self, config, role, folder, settings=None):
        self.config, self.role = config, role
        if settings is None:
            self.settings = config.model(role)
        else:
            current = config.models.get(role, {})
            if current.get("base_url") != settings.get("base_url"):
                raise ValueError("模型服务地址已改变，请新建分析轮次；继续分析不会向旧地址发送新服务密钥")
            key = os.environ.get(current.get("api_key_env", ""), "") or current.get("api_key", "")
            self.settings = {**settings, "api_key": key}
        self.folder = Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True)
        snapshot = {k: v for k, v in self.settings.items() if k != "api_key"}
        self._write_log(self.folder / f"{role}-config.json", snapshot)
        self.last_call = None
        self.last_response = None

    def _write_log(self, path, value):
        """Apply configured-secret redaction to every diagnostic JSON file."""
        write_json(path, json.loads(self.config.redact(json.dumps(value))))

    def validation_failed(self, error):
        if self.last_call:
            entry = read_json(self.last_call)
            entry.update(validation_failed=entry["status"] == "succeeded", status="failed", error=self.config.redact(str(error)))
            write_json(self.last_call, entry)

    def request(self, tag, **kwargs):
        cfg = self.settings
        endpoint = cfg.get("endpoint", "chat/completions")
        if "://" in endpoint or "?" in endpoint or "#" in endpoint:
            raise ValueError("endpoint 应为相对 API 路径")
        url = cfg["base_url"].rstrip("/") + "/" + endpoint.lstrip("/")
        headers = {"Authorization": f"Bearer {cfg['api_key']}"} if cfg["api_key"] else {}
        retries = int(cfg.get("retries", 2))
        previous_attempts = 0
        for path in (self.folder / "calls").glob("*.json"):
            previous = read_json(path)
            if previous.get("role") == self.role and previous.get("tag") == tag:
                previous_attempts = max(previous_attempts, previous.get("attempt", 0))
        with httpx.Client(timeout=float(cfg.get("timeout_seconds", 180))) as client:
            for attempt in range(retries + 1):
                call_id = identifier("call")
                self.last_call = self.folder / "calls" / f"{call_id}.json"
                entry = {"id": call_id, "role": self.role, "model": cfg["model"], "tag": tag,
                         "started_at": now(), "status": "running", "attempt": previous_attempts + attempt + 1,
                         "url": url, "request": log_value(kwargs), "response": None,
                         "http_status": None, "usage": None, "elapsed_seconds": None, "error": None}
                self._write_log(self.last_call, entry)
                began = time.monotonic()
                try:
                    response = client.post(url, headers=headers, **kwargs)
                except httpx.TransportError as exc:
                    entry.update(status="failed", elapsed_seconds=round(time.monotonic() - began, 3), error=type(exc).__name__)
                    self._write_log(self.last_call, entry)
                    if attempt < retries:
                        time.sleep(2 ** attempt)
                        continue
                    raise ValueError(f"{self.role} 网络错误：{type(exc).__name__}；请检查地址和代理") from exc
                try:
                    raw = response.json()
                except ValueError:
                    raw = {"non_json_response": response.text[:4000]}
                no_words = (self.role == "asr" and cfg.get("protocol") == "dashscope"
                            and response.status_code == 400 and isinstance(raw, dict)
                            and raw.get("message") == "ASR_RESPONSE_HAVE_NO_WORDS")
                entry.update(status="failed" if (response.is_error and not no_words) or not isinstance(raw, dict) or raw.get("error") or "non_json_response" in raw else "succeeded",
                             http_status=response.status_code, response=log_value(raw),
                             elapsed_seconds=round(time.monotonic() - began, 3),
                             usage=raw.get("usage") if isinstance(raw, dict) else None)
                if entry["status"] == "failed":
                    entry["error"] = f"HTTP {response.status_code} / 接口未返回成功结果"
                self._write_log(self.last_call, entry)
                self._write_log(self.folder / f"{tag}-attempt-{previous_attempts + attempt + 1}.json",
                                {"status_code": response.status_code, "body": log_value(raw) if self.role == "image" else raw})
                if no_words:
                    self.last_response = raw
                    return {"output": {"text": ""}}
                if (response.status_code == 429 or response.status_code >= 500) and attempt < retries:
                    time.sleep(2 ** attempt)
                    continue
                if response.is_error:
                    detail = raw.get("message") if isinstance(raw, dict) else None
                    if isinstance(raw, dict) and isinstance(raw.get("error"), dict):
                        detail = raw["error"].get("message") or detail
                    reason = self.config.redact(detail)[:350] if isinstance(detail, str) else "请检查协议、地址和模型配置"
                    raise ValueError(f"{self.role} 接口 HTTP {response.status_code}：{reason}")
                if not isinstance(raw, dict) or raw.get("error"):
                    raise ValueError(f"{self.role} 接口返回错误或无效结构，原始响应已保存")
                self.last_response = raw
                return raw

    def chat(self, tag, content, schema=None, schema_template=None):
        cfg = self.settings
        parameters = dict(cfg.get("parameters", {}))
        forbidden = {"messages", "model", "stream"} & parameters.keys()
        if forbidden:
            raise ValueError(f"parameters 不允许覆盖 {sorted(forbidden)}")
        if schema:
            content = [{"type": "text", "text": (schema_template or self.config.prompts["json_schema"]).format(schema=json.dumps(schema))}, *content]
        body = {**parameters, "model": cfg["model"], "stream": False,
                "messages": [{"role": "system", "content": cfg["system_prompt"]},
                             {"role": "user", "content": content}]}
        if cfg.get("json_mode"):
            body["response_format"] = {"type": "json_object"}
        raw = self.request(tag, json=body)
        try:
            choice = raw["choices"][0]
            if choice.get("finish_reason") == "length":
                raise ValueError("模型响应因 token 上限被截断，请增大 max_tokens 后新建一轮分析")
            content = choice["message"]["content"]
            if isinstance(content, list):
                content = "\n".join(p.get("text", "") for p in content if isinstance(p, dict))
            if not isinstance(content, str):
                raise TypeError("content is not text")
            return content
        except (KeyError, IndexError, TypeError) as exc:
            raise ValueError(f"{self.role} 响应缺少 choices[0].message.content，原始响应已保存") from exc

    def chat_result(self, tag, content, result_type, schema_template=None):
        response = self.chat(tag, content, result_type.model_json_schema(), schema_template)
        return result_type.model_validate(parse_json(response))

    def transcribe(self, path, tag):
        cfg = self.settings
        protocol = cfg.get("protocol", "chat_completions")
        audio = data_uri(path, "audio/wav", self.config.app.max_model_file_mb)
        if protocol == "chat_completions":
            data = audio if cfg.get("audio_data_uri", False) else audio.split(",", 1)[1]
            return self.chat(tag, [{"type": "input_audio", "input_audio": {"data": data, "format": "wav"}}])
        if protocol == "audio_transcriptions":
            raw = self.request(tag, data={**cfg.get("parameters", {}), "model": cfg["model"],
                                         "prompt": cfg["system_prompt"]},
                               files={"file": (Path(path).name, Path(path).read_bytes(), "audio/wav")})
            text = raw.get("text")
        elif protocol == "dashscope":
            # Native ASR accepts recognition context, not a system role. The prompt is
            # kept in the snapshot; it is intentionally not misrepresented as context.
            raw = self.request(tag, json={"model": cfg["model"], "input": {"messages": [
                {"role": "user", "content": [{"type": "input_audio", "input_audio": {"data": audio}}]}]},
                "parameters": {"format": "wav", "sample_rate": "16000", **cfg.get("parameters", {})}})
            text = raw.get("output", {}).get("text")
        else:
            raise ValueError("ASR protocol 必须为 chat_completions、audio_transcriptions 或 dashscope")
        if not isinstance(text, str):
            raise ValueError("ASR 响应缺少转写文本，原始响应已保存")
        return text
