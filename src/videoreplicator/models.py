import json
from pathlib import Path
import os
import time
from threading import Lock

import httpx

from .media import data_uri
from .schema import parse_json
from .storage import read_json, write_json
from .call_log import log_value, start_call, write_call


ATTEMPTS = "call-attempts.index"  # not *.json: folders here are listed as artifacts
_attempts_lock = Lock()


def next_attempt(call_folder, role, tag):
    """Reserve the next attempt number for role/tag in call_folder.

    The index replaces a scan of every call log per request. A folder from before the index is
    scanned once to build it; afterwards a missing key means the tag was never called."""
    index = Path(call_folder) / ATTEMPTS
    with _attempts_lock:
        if index.exists():
            counts = read_json(index)
        else:
            counts = {}
            for path in (Path(call_folder) / "calls").glob("*.json"):
                try:
                    previous = read_json(path)
                except (OSError, ValueError):
                    continue
                key = f"{previous.get('role')}/{previous.get('tag')}"
                counts[key] = max(counts.get(key, 0), previous.get("attempt", 0))
        key = f"{role}/{tag}"
        counts[key] = counts.get(key, 0) + 1
        write_json(index, counts)
        return counts[key]


class ModelClient:
    def __init__(self, config, role, folder, settings=None, *, call_folder=None):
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
        self.call_folder = Path(call_folder) if call_folder else self.folder
        self.folder.mkdir(parents=True, exist_ok=True)
        snapshot = {k: v for k, v in self.settings.items() if k != "api_key"}
        self._write_log(self.folder / f"{role}-config.json", snapshot)
        self.last_call = None
        self.last_response = None

    def _write_log(self, path, value):
        """Apply configured-secret redaction to every diagnostic JSON file."""
        write_call(self.config, path, value)

    def validation_failed(self, error):
        if self.last_call:
            entry = read_json(self.last_call)
            entry.update(validation_failed=entry["status"] == "succeeded", status="failed", error=self.config.redact(str(error)))
            self._write_log(self.last_call, entry)

    def request(self, tag, **kwargs):
        cfg = self.settings
        is_gemini = cfg.get("protocol") == "generateContent"
        endpoint = cfg.get("endpoint") or (f"models/{cfg['model']}:generateContent" if is_gemini else "chat/completions")
        if is_gemini and endpoint == "chat/completions":
            endpoint = f"models/{cfg['model']}:generateContent"
        if "://" in endpoint or "?" in endpoint or "#" in endpoint:
            raise ValueError("endpoint 应为相对 API 路径")
        url = cfg["base_url"].rstrip("/") + "/" + endpoint.lstrip("/")
        if cfg["api_key"]:
            headers = {"x-goog-api-key": cfg["api_key"]} if is_gemini else {"Authorization": f"Bearer {cfg['api_key']}"}
        else:
            headers = {}
        retries = int(cfg.get("retries", 2))
        with httpx.Client(timeout=float(cfg.get("timeout_seconds", 180))) as client:
            for attempt in range(retries + 1):
                number = next_attempt(self.call_folder, self.role, tag)
                self.last_call, entry = start_call(self.call_folder, self.role, cfg["model"], tag,
                                                   url, kwargs, number)
                self._write_log(self.last_call, entry)
                began = time.monotonic()
                try:
                    response = client.post(url, headers=headers, **kwargs)
                except httpx.TransportError as exc:
                    entry.update(status="failed", elapsed_seconds=round(time.monotonic() - began, 3), error=type(exc).__name__)
                    self._write_log(self.last_call, entry)
                    # Only a request that never reached the service is sent again. After a read timeout or a
                    # dropped response the model may already have run (and billed) it, so a person decides.
                    unsent = isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout))
                    if unsent and attempt < retries:
                        time.sleep(2 ** attempt)
                        continue
                    if not unsent:
                        raise ValueError(f"{self.role} 响应中断（{type(exc).__name__}）：服务可能已处理此请求，"
                                         "未自动重发，请查看调用记录后再重试") from exc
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
                             usage=(raw.get("usage") or raw.get("usageMetadata")) if isinstance(raw, dict) else None)
                if entry["status"] == "failed":
                    entry["error"] = f"HTTP {response.status_code} / 接口未返回成功结果"
                self._write_log(self.last_call, entry)
                self._write_log(self.folder / f"{tag}-attempt-{number}.json",
                                {"status_code": response.status_code, "body": log_value(raw) if self.role == "image" else raw})
                if no_words:
                    self.last_response = raw
                    return {"output": {"text": ""}}
                # 429 means the request was refused before any work; a 5xx may follow work already done.
                if response.status_code == 429 and attempt < retries:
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

    def _gemini_chat(self, tag, content, cfg, parameters):
        parts = []
        for item in content:
            kind = item.get("type") if isinstance(item, dict) else None
            if kind == "text":
                parts.append({"text": item["text"]})
            elif kind == "image_url":
                url = item["image_url"]["url"]
                if url.startswith("data:") and ";base64," in url:
                    header, b64 = url.split(";base64,", 1)
                    parts.append({"inline_data": {"mime_type": header[5:], "data": b64}})
                else:
                    parts.append({"file_data": {"file_uri": url}})
            elif kind == "input_audio":
                audio = item["input_audio"]
                parts.append({"inline_data": {"mime_type": f"audio/{audio.get('format', 'wav')}", "data": audio["data"]}})
        body = {"contents": [{"role": "user", "parts": parts}]}
        if cfg.get("system_prompt"):
            body["system_instruction"] = {"parts": [{"text": cfg["system_prompt"]}]}
        gen = {}
        key_map = {"max_tokens": "maxOutputTokens", "max_completion_tokens": "maxOutputTokens",
                   "top_p": "topP", "top_k": "topK"}
        for key, value in parameters.items():
            gen[key_map.get(key, key)] = value
        if cfg.get("json_mode"):
            gen.setdefault("responseMimeType", "application/json")
        if gen:
            body["generationConfig"] = gen
        raw = self.request(tag, json=body)
        try:
            candidate = raw["candidates"][0]
            if candidate.get("finishReason") == "MAX_TOKENS":
                raise ValueError("模型响应因 token 上限被截断，请增大 max_tokens 后新建一轮分析")
            out_parts = candidate["content"]["parts"]
            text = "\n".join(p["text"] for p in out_parts if isinstance(p, dict) and p.get("text") and not p.get("thought"))
            if not text:
                raise TypeError("content is not text")
            return text
        except (KeyError, IndexError, TypeError) as exc:
            raise ValueError(f"{self.role} 响应缺少 candidates[0].content.parts，原始响应已保存") from exc

    def chat(self, tag, content, schema=None, schema_template=None):
        cfg = self.settings
        parameters = dict(cfg.get("parameters", {}))
        forbidden = {"messages", "model", "stream"} & parameters.keys()
        if forbidden:
            raise ValueError(f"parameters 不允许覆盖 {sorted(forbidden)}")
        if schema:
            content = [{"type": "text", "text": (schema_template or self.config.prompts["json_schema"]).format(schema=json.dumps(schema))}, *content]
        if cfg.get("protocol") == "generateContent":
            return self._gemini_chat(tag, content, cfg, parameters)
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
