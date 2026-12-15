// One request layer for the JSON API: the local-only request header, one way to read errors, the
// project-busy signal and the cross-tab change notice. Binary media (videos, audio, images) is
// still fetched directly. Nothing here touches the DOM, so node tests can import it.

// Other tabs refresh what a change may affect. One channel object per tab: a second one with the
// same name would hear this tab's own messages.
export const workspaceChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("vr-workspace") : null;
workspaceChannel?.unref?.();  // Node only: an open channel must not keep a test process alive.
export const notifyWorkspace = path => workspaceChannel?.postMessage?.(path);

// FastAPI answers 4xx with {detail}: a sentence, or for a malformed request a list of field errors.
function detailText(detail) {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const messages = detail.map(item => item?.msg).filter(Boolean);
    if (messages.length) return "请求内容有误：" + messages.join("；");
  }
  return "请求失败，请检查输入并重试";
}

function readBody(response, text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (!response.ok && response.status < 500) return null;
    throw Object.assign(Error(response.status >= 500
      ? `服务内部错误（HTTP ${response.status}），请检查本地服务日志。`
      : "服务返回了无法读取的结果，请检查本地服务。"), {status: response.status});
  }
}

/**
 * Request /api + path and return the Response once it is known to be a success (for a file
 * download); api() below reads JSON. options are fetch's, plus notify: false to keep a write
 * from notifying other tabs. A failure throws an Error with status and callTrace (the
 * X-Call-Trace header, for 调用记录); 409 also dispatches "vr-project-busy", so a
 * director-desk project shows what holds it.
 */
export async function apiResponse(path, {notify = true, ...options} = {}) {
  const response = await fetch("/api" + path, {
    ...options,
    headers: {"X-VideoReplicator": "1", ...options.headers},
  });
  if (!response.ok) {
    const body = readBody(response, await response.text());
    if (response.status === 409) globalThis.dispatchEvent?.(new Event("vr-project-busy"));
    throw Object.assign(Error(detailText(body?.detail)), {
      status: response.status, callTrace: response.headers.get("X-Call-Trace"),
    });
  }
  if (notify && options.method && options.method !== "GET") notifyWorkspace(path);
  return response;
}

/** Request /api + path and return the parsed JSON (null for an empty answer). */
export async function api(path, options) {
  const response = await apiResponse(path, options);
  return readBody(response, await response.text());
}

/** Send body as JSON (POST unless another method is given). */
export function sendJSON(path, body = {}, method = "POST", options = {}) {
  return api(path, {
    ...options, method,
    headers: {"Content-Type": "application/json", ...options.headers},
    body: JSON.stringify(body),
  });
}
export const post = (path, body = {}) => sendJSON(path, body);
