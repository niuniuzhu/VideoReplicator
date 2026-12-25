import {api, notifyWorkspace, post, workspaceChannel} from "./http.js";
import {$, delegateClicks, esc, replaceMarkup, shotNumber, time} from "./ui.js";
import {AssetLibrary} from "./catalog.js";
import {showVideoPreview} from "./media-player.js";
// The video detail's story chain (storyboard.js with assets.js and candidate-edit.js) loads apart
// from this core, so a broken story script cannot stop the library: main.js imports it after the
// core and it fills this object; until then, story pages wait for it.
export const story = {};
export const isActiveJob = (job) => ["queued", "running"].includes(job.status);

export const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
export const date = (v, detailed = false) =>
  new Date(v).toLocaleString("zh-CN", {
    year: detailed ? "numeric" : undefined,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: detailed ? "2-digit" : undefined,
  });
export const names = {
  not_started: "待分析",
  queued: "排队中",
  running: "进行中",
  succeeded: "已完成",
  failed: "失败",
  interrupted: "已中断",
  cancelled: "已取消",
};
const roles = { vision: "视觉分析", asr: "语音识别", rewrite: "故事与分镜", image: "资产生图", video: "视频生成", gemini: "听感分析" };
export const badge = (s) =>
  `<span class="badge ${esc(s)}">${esc(names[s] || s)}</span>`;
export function callsHref(scope, id) {
  return "#calls?" + new URLSearchParams({[scope]: id});
}
export function jobLogRow(job, message, actions = "", expandable = false) {
  const error = job.error ? `<div class="job-log-error">${esc(job.error)}</div>` : "";
  actions += ` <a href="${esc(callsHref("job_id", job.id))}">查看调用</a>`;
  const controls = actions ? `<div class="job-log-actions">${actions}</div>` : "";
  const content = expandable && error
    ? `<details data-attempt="${esc(job.id)}"><summary>${esc(message)}</summary>${error}${controls}</details>`
    : esc(message) + error;
  return `<li class="job-log-row"><time datetime="${esc(job.created_at)}">${date(job.created_at)}</time>
    ${badge(job.status)}<div class="job-log-message">${content}</div>${expandable && error ? "" : controls}</li>`;
}
export const empty = (title, body, symbol = "video") =>
  `<div class="empty">${icon(symbol)}<h3>${esc(title)}</h3><p>${esc(body)}</p></div>`;
export const state = {
  source: "file",
  file: null,
  view: "library",
  layout: "list",
  page: 1,
  callPage: 1,
  video: null,
  round: null,
  rounds: [],
  detailTab: "result",
  importJob: null,
  importBusy: false,
  limit: 500,
  version: 0,
};
try {
  state.layout = localStorage.getItem("vr-layout") === "grid" ? "grid" : "list";
  state.importJob = localStorage.getItem("vr-import-job");
} catch {}
const noticeBox = $("notice");
export let noticeTimer;
function hideNotice() {
  clearTimeout(noticeTimer);
  noticeBox.hidden = true;
  noticeBox.replaceChildren();
  if (noticeBox.parentElement !== document.body) document.body.append(noticeBox);
}
// Errors stay until closed (role=alert, read out at once) and can carry one action: a retry passed by
// the caller, or 刷新 for a "please refresh" message. Other notices fade after four seconds.
export function notice(text, error = false, action = null) {
  clearTimeout(noticeTimer);
  if (error && !action && /刷新/.test(text)) action = {label: "刷新页面", run: () => location.reload()};
  const dialogs = [...document.querySelectorAll("dialog:modal")].filter((d) => !d.classList.contains("v2-ref-compare-dialog"));
  const host = dialogs[dialogs.length - 1] || document.body;
  if (noticeBox.parentElement !== host) {
    host.append(noticeBox);
    if (host !== document.body) {
      host.addEventListener("close", () => {
        if (noticeBox.parentElement === host) document.body.append(noticeBox);
      }, { once: true });
    }
  }
  noticeBox.setAttribute("role", error ? "alert" : "status");
  noticeBox.hidden = false;
  noticeBox.classList.toggle("error", error);
  noticeBox.innerHTML = `<span class="notice-text">${esc(text)}</span>${action ? `<button type="button" class="secondary notice-action">${esc(action.label)}</button>` : ""}<button type="button" class="icon-button notice-close" aria-label="关闭提示" title="关闭提示">${icon("close")}</button>`;
  noticeBox.querySelector(".notice-close").onclick = hideNotice;
  const actionButton = noticeBox.querySelector(".notice-action");
  if (actionButton) actionButton.onclick = () => { hideNotice(); action.run(); };
  if (!error) noticeTimer = setTimeout(hideNotice, 4000);
}

// Clicking outside any open <dialog> closes it (requires both pointerdown and click outside its box
// so dragging text inside a textarea and releasing outside will not accidentally dismiss the modal).
let backdropDialog = null;
const isOutsideDialog = (dlg, event) => {
  const rect = dlg.getBoundingClientRect();
  return event.clientX < rect.left || event.clientX > rect.right
    || event.clientY < rect.top || event.clientY > rect.bottom;
};
document.addEventListener("pointerdown", event => {
  const dlg = event.target instanceof HTMLDialogElement && event.target.open ? event.target : null;
  backdropDialog = dlg && isOutsideDialog(dlg, event) ? dlg : null;
}, true);
document.addEventListener("click", event => {
  const dlg = backdropDialog;
  backdropDialog = null;
  if (!dlg || event.target !== dlg || !dlg.open) return;
  // A backdrop click closes like Esc: each dialog's cancel handler can keep it open (unsent edits, a save in progress).
  if (isOutsideDialog(dlg, event) && dlg.dispatchEvent(new Event("cancel", {cancelable: true}))) dlg.close();
}, true);

// Browser locks cover preparation/upload time before a server job exists.
const taskLockPrefix = "videoreplicator:";
export let browserTasks = new Set();
let lockRead = 0;
export async function syncBrowserTasks() {
  if (!navigator.locks) return;
  const read = ++lockRead;
  const locks = await navigator.locks.query();
  if (read !== lockRead) return;
  browserTasks = new Set(locks.held.filter(lock => lock.name.startsWith(taskLockPrefix))
    .map(lock => lock.name.slice(taskLockPrefix.length)));
  document.dispatchEvent(new Event("vr-task-state"));
}
export async function withBrowserTask(key, fn) {
  if (!navigator.locks) return fn();
  try {
    return await navigator.locks.request(taskLockPrefix + key, {ifAvailable:true}, async lock => {
      if (!lock) throw Error("另一个页签正在处理相同任务");
      notifyWorkspace("locks");
      return fn();
    });
  } finally {
    notifyWorkspace("locks");
    void syncBrowserTasks();
  }
}

export async function action(button, fn) {
  if (button) {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
  }
  try {
    await fn();
  } catch (e) {
    notice(e.message, true);
  } finally {
    if (button) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }
}
function clearImportError() {
  $("import-error").hidden = true;
  $("video-url").removeAttribute("aria-invalid");
  $("dropzone").removeAttribute("aria-invalid");
}
$("video-url").oninput = clearImportError;
export function source(mode) {
  state.source = mode;
  $("file-panel").hidden = mode !== "file";
  $("url-panel").hidden = mode !== "url";
  $("source-file").setAttribute("aria-pressed", mode === "file");
  $("source-url").setAttribute("aria-pressed", mode === "url");
  $("video-url").disabled = mode !== "url";
  clearImportError();
}
$("source-file").onclick = () => source("file");
$("source-url").onclick = () => source("url");
export function choose(file) {
  if (!file) return;
  state.file = file;
  $("file-title").textContent = file.name;
  $("file-hint").textContent =
    `${formatFileSize(file.size)} · 点击可更换文件`;
  clearImportError();
}
$("dropzone").onclick = () => $("video-file").click();
$("video-file").onchange = () => choose($("video-file").files[0]);
for (const event of ["dragenter", "dragover"])
  $("dropzone").addEventListener(event, (e) => {
    e.preventDefault();
    $("dropzone").classList.add("dragging");
  });
for (const event of ["dragleave", "drop"])
  $("dropzone").addEventListener(event, (e) => {
    e.preventDefault();
    $("dropzone").classList.remove("dragging");
  });
$("dropzone").addEventListener("drop", (e) => {
  if (e.dataTransfer.files.length !== 1) {
    $("import-error").hidden = false;
    $("import-error").textContent = "请每次选择一个视频。";
    $("dropzone").setAttribute("aria-invalid", "true");
    $("dropzone").focus();
    return;
  }
  choose(e.dataTransfer.files[0]);
});
function setImportBusy(busy) {
  state.importBusy = busy;
  for (const id of ["import-submit", "dropzone", "source-file", "source-url"])
    $(id).disabled = busy;
  $("video-url").disabled = busy || state.source !== "url";
  $("import-submit").innerHTML = busy
    ? "正在保存…"
    : `导入视频${icon("arrow")}`;
}
$("import-form").onsubmit = async (event) => {
  event.preventDefault();
  if (state.importBusy || $("import-submit").disabled) return;
  clearImportError();
  try {
    if (state.source === "file" && !state.file)
      throw new Error("请先选择一个视频文件。");
    if (state.source === "file" && state.file.size > state.limit * 1048576)
      throw new Error(`文件大小不能超过 ${state.limit} MB。`);
    const url = $("video-url").value.trim();
    if (state.source === "url" && !/^https?:\/\//i.test(url))
      throw new Error("请输入 HTTP(S) 视频直链。");
    setImportBusy(true);
    if ($("import-progress").hidden) setImportExpanded(true);
    $("import-progress").hidden = false;
    $("import-progress").textContent =
      state.source === "file"
        ? "正在上传视频，请勿关闭页面…"
        : "正在提交下载任务…";
    const job = await withBrowserTask("import", async () => {
      if (state.importJob) throw Error("已有导入任务正在处理");
      const job = state.source === "file"
        ? await api("/videos/upload", {
            method: "POST",
            headers: {
              "Content-Type": "application/octet-stream",
              "X-Filename": encodeURIComponent(state.file.name),
            },
            body: state.file,
          })
        : await post("/videos/url", { url });
      try { localStorage.setItem("vr-import-job", job.id); } catch {}
      return job;
    });
    state.importJob = job.id;
    await updateImport();
  } catch (e) {
    $("import-error").hidden = false;
    $("import-error").textContent = e.message;
    if (!state.importBusy) {
      const field = $(state.source === "file" ? "dropzone" : "video-url");
      field.setAttribute("aria-invalid", "true");
      field.focus();
    }
    $("import-progress").hidden = true;
    setImportBusy(!!state.importJob);
  }
};
document.addEventListener("vr-task-state", () => {
  if (!state.importBusy && !state.importJob) {
    $("import-submit").disabled = browserTasks.has("import");
    const retry = $("retry-import");
    if (retry && !retry.hasAttribute("aria-busy")) retry.disabled = browserTasks.has("import");
  }
});
window.addEventListener("storage", event => {
  if (event.key === "vr-import-job" && event.newValue) {
    state.importJob = event.newValue;
    setImportBusy(true);
    action(null, updateImport);
  }
});
async function restoreImport() {
  if (state.importJob) return;
  let id;
  try { id = localStorage.getItem("vr-import-job"); } catch {}
  if (!id) {
    const active = (await api("/jobs")).find(job => job.kind === "import" && isActiveJob(job));
    id = active?.id;
  }
  if (id && !state.importJob) {
    state.importJob = id;
    setImportBusy(true);
    await updateImport();
  }
}
async function updateImport() {
  if (!state.importJob) return;
  const id = state.importJob;
  let job;
  try { job = await api("/jobs/" + id); }
  catch (error) {
    if (id !== state.importJob || error.status !== 404) throw error;
    job = {id, status:"missing", error:"此导入任务已删除，请重新选择视频。"};
  }
  if (id !== state.importJob) return;
  if ($("import-progress").hidden) setImportExpanded(true);
  $("import-progress").hidden = false;
  $("import-progress").textContent = job.progress || "等待保存视频…";
  if (isActiveJob(job)) {
    setImportBusy(true);
    return;
  }
  setImportBusy(false);
  state.importJob = null;
  try {
    if (localStorage.getItem("vr-import-job") === id) localStorage.removeItem("vr-import-job");
  } catch {}
  if (job.status === "succeeded") {
    $("import-progress").hidden = true;
    state.file = null;
    $("video-file").value = "";
    $("file-title").textContent = "点击选择，或将视频拖到这里";
    $("video-url").value = "";
    setImportExpanded(false);
    notice("已保存到视频库。点击视频旁的“开始分析”进入详情。");
    state.page = 1;
    await refreshLibrary();
  } else {
    $("import-progress").innerHTML =
      `<span class="error">${esc(job.error || "保存中断")}</span> <button class="text-button" id="retry-import">重新保存</button>`;
    if (job.status === "missing") { $("retry-import").remove(); return; }
    $("retry-import").onclick = () =>
      action($("retry-import"), async () => {
        const retry = await withBrowserTask("import", () => post("/jobs/" + job.id + "/retry"));
        state.importJob = retry.id;
        try {
          localStorage.setItem("vr-import-job", retry.id);
        } catch {}
        await updateImport();
      });
  }
}
function setLayout(mode) {
  state.layout = mode;
  try {
    localStorage.setItem("vr-layout", mode);
  } catch {}
  $("view-list").setAttribute("aria-pressed", mode === "list");
  $("view-grid").setAttribute("aria-pressed", mode === "grid");
  if (state.library) renderLibrary();
}
$("view-list").onclick = () => setLayout("list");
$("view-grid").onclick = () => setLayout("grid");
$("videos").addEventListener("error", event => {
  if (event.target.matches(".thumbnail img")) event.target.hidden = true;
}, true);
export function thumbnail(v) {
  return `<button class="thumbnail" data-preview="${esc(v.id)}" aria-label="预览 ${esc(v.name)}"><img src="/api/videos/${esc(v.id)}/cover" alt="" loading="lazy"><span class="play">${icon("play")}</span></button>`;
}
function analysisAction(v) {
  return ({succeeded:"查看分析", failed:"查看原因", interrupted:"继续分析", queued:"查看进度", running:"查看进度"})[v.analysis_status] || "开始分析";
}
function analysisHref(v) {
  return "#video/" + encodeURIComponent(v.id) + (v.latest_round_id ? "?round=" + encodeURIComponent(v.latest_round_id) : "");
}
function videoActions(v) {
  return `<div class="row-actions"><a class="secondary" href="${analysisHref(v)}">${analysisAction(v)}${icon("arrow")}</a><button class="icon-button danger" data-delete-video="${esc(v.id)}" aria-label="删除 ${esc(v.name)}" title="删除视频" ${v.busy ? "disabled" : ""}>${icon("trash")}</button></div>`;
}
function setImportExpanded(open) {
  const toggle = $("toggle-import");
  toggle.setAttribute("aria-expanded", String(open));
  toggle.className = open ? "secondary" : "primary";
  toggle.querySelector("span").textContent = open ? "收起导入" : "添加视频";
}
$("toggle-import").onclick = () => setImportExpanded($("toggle-import").getAttribute("aria-expanded") !== "true");
function renderLibrary() {
  const data = state.library;
  $("video-count").textContent = data.total;
  const items = data.items;
  const filtered = !!($("library-query").value.trim() || $("library-status").value);
  $("library-view").classList.toggle("has-videos", filtered || items.length > 0);
  $("videos").className = items.length
    ? state.layout === "grid"
      ? "video-grid"
      : "video-list"
    : "";
  // Polling re-renders the list; replaceMarkup keeps it (and the focused button) when nothing changed.
  replaceMarkup($("videos"), !items.length
    ? empty(
        filtered ? "没有符合条件的视频" : "还没有参考视频",
        filtered ? "调整名称或状态，或清除筛选查看全部视频。" : "从上方选择文件或粘贴链接，点击“导入视频”保存第一段视频。",
      )
    : state.layout === "grid"
      ? items
          .map(
            (v) =>
              `<article class="video-card" data-video="${esc(v.id)}">${thumbnail(v)}<div class="card-body"><div class="card-head">${badge(v.analysis_status)}<span class="muted">${time(v.duration)}</span></div><a class="video-name" href="#video/${esc(v.id)}">${esc(v.name)}</a><p class="video-sub">${formatFileSize(v.size)} · ${v.source === "local" ? "本地上传" : "链接导入"} · ${date(v.created_at)}</p>${videoActions(v)}</div></article>`,
          )
          .join("")
      : `<div class="list-head"><span>视频</span><span>添加时间</span><span>分析状态</span><span></span></div>` +
        items
          .map(
            (v) =>
              `<article class="video-row" data-video="${esc(v.id)}"><div class="video-main">${thumbnail(v)}<div><a class="video-name" href="#video/${esc(v.id)}">${esc(v.name)}</a><div class="video-sub">${time(v.duration)} · ${formatFileSize(v.size)} · ${v.source === "local" ? "本地上传" : "链接导入"}</div></div></div><div class="video-time">${date(v.created_at)}<div>${v.round_count} 轮分析</div></div>${badge(v.analysis_status)}${videoActions(v)}</article>`,
          )
          .join(""));
  $("page-info").parentElement.hidden = data.pages <= 1;
  $("page-info").textContent =
    `共 ${data.total} 个视频 · 每页 ${data.page_size} 个`;
  $("page-number").textContent = `${data.page} / ${data.pages}`;
  $("prev-page").disabled = data.page <= 1;
  $("next-page").disabled = data.page >= data.pages;
  delegateClicks($("videos"), {
    "[data-preview]": (b) => {
      const v = items.find((x) => x.id === b.dataset.preview);
      showVideoPreview(v.name, "/api/videos/" + v.id + "/preview", "/api/videos/" + v.id + "/cover");
    },
    "[data-delete-video]": (b) => deleteVideo(items.find((x) => x.id === b.dataset.deleteVideo)),
  });
  renderLibraryInspector();
}
function deleteVideo(v) {
  confirmDelete(
    "删除视频",
    `将删除“${v.name}”及程序保存的视频副本、预览、全部分析轮次和关联的故事、公共资产和分镜。最初选择的源文件不受影响。此操作不可撤销。`,
    async () => {
      const r = await api("/videos/" + v.id, { method: "DELETE" });
      await refreshLibrary();
      return r;
    },
  );
}
// The detail panel beside the list shows the selected video and its next step.
function renderLibraryInspector() {
  const panel = $("library-inspector");
  const items = state.library?.items || [];
  const v = items.find((x) => x.id === state.librarySelected) || items[0];
  panel.hidden = !v;
  for (const row of $("videos").querySelectorAll("[data-video]"))
    row.toggleAttribute("data-selected", row.dataset.video === v?.id);
  if (!v) return;
  state.librarySelected = v.id;
  const next = analysisAction(v);
  panel.innerHTML = `<button class="library-cover" type="button" data-inspector-preview aria-label="预览 ${esc(v.name)}"><img src="/api/videos/${esc(v.id)}/cover" alt=""><span class="play">${icon("play")}</span></button>
    <h2>${esc(v.name)}</h2>
    <dl class="library-facts"><dt>时长</dt><dd>${time(v.duration)}</dd><dt>大小</dt><dd>${formatFileSize(v.size)}</dd>
      <dt>来源</dt><dd>${v.source === "local" ? "本地上传" : "链接导入"}</dd><dt>添加</dt><dd>${date(v.created_at)}</dd>
      <dt>分析</dt><dd>${v.round_count} 轮 ${badge(v.analysis_status)}</dd></dl>
    <div class="library-inspector-actions"><a class="secondary" href="${analysisHref(v)}">${next}${icon("arrow")}</a>
      <button type="button" class="icon-button danger" data-inspector-delete aria-label="删除 ${esc(v.name)}" title="删除视频" ${v.busy ? "disabled" : ""}>${icon("trash")}</button></div>`;
  panel.querySelector("img").onerror = event => { event.target.hidden = true; };
  panel.querySelector("[data-inspector-preview]").onclick = () => showVideoPreview(v.name, "/api/videos/" + v.id + "/preview", "/api/videos/" + v.id + "/cover");
  panel.querySelector("[data-inspector-delete]").onclick = () => deleteVideo(v);
}
$("videos").addEventListener("click", event => {
  if (event.target.closest("a, button")) return;
  const row = event.target.closest("[data-video]");
  if (!row) return;
  state.librarySelected = row.dataset.video;
  renderLibraryInspector();
});
function lockLibraryResults(locked) {
  for (const el of [$("videos"), $("library-inspector"), $("page-info").parentElement]) el.inert = locked;
}
$("retry-library").onclick = () => action($("retry-library"), refreshLibrary);
async function refreshLibrary() {
  const request = state.libraryRequest = (state.libraryRequest || 0) + 1;
  const version = state.version;
  if (!state.library && !$("videos").innerHTML) {
    $("videos").innerHTML = '<div class="call-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>';
  }
  let data;
  try {
    const params = new URLSearchParams({page: state.page});
    if ($("library-query").value.trim()) params.set("q", $("library-query").value.trim());
    if ($("library-status").value) params.set("status", $("library-status").value);
    data = await api("/videos?" + params);
  } catch (error) {
    if (request !== state.libraryRequest || version !== state.version) return;
    lockLibraryResults(true);
    $("library-error").hidden = false;
    $("library-error").querySelector("span").textContent = state.library ? "筛选或刷新失败，下方显示上一次结果。" : "视频库读取失败。";
    if (!state.library) {
      $("videos").innerHTML = empty("无法读取视频库", error.message + " 请点击“刷新视频库”重试。", "refresh");
      return;
    }
    return;
  }
  if (request !== state.libraryRequest || version !== state.version) return;
  lockLibraryResults(false);
  $("library-error").hidden = true;
  state.library = data;
  state.page = data.page;
  renderLibrary();
}
let libraryFilterTimer;
function applyLibraryFilter() {
  clearTimeout(libraryFilterTimer);
  state.page = 1;
  lockLibraryResults(true);
  $("library-filter").querySelector("[type=reset]").hidden = !($("library-query").value || $("library-status").value);
  action(null, refreshLibrary);
}
$("library-filter").onsubmit = event => { event.preventDefault(); applyLibraryFilter(); };
$("library-filter").onreset = () => setTimeout(applyLibraryFilter, 0);
$("library-query").oninput = () => {
  clearTimeout(libraryFilterTimer);
  libraryFilterTimer = setTimeout(applyLibraryFilter, 180);
};
$("library-status").onchange = applyLibraryFilter;
$("refresh").onclick = () => action($("refresh"), refreshLibrary);
$("prev-page").onclick = () =>
  action(null, async () => {
    $("prev-page").disabled = true;
    state.page--;
    await refreshLibrary();
  });
$("next-page").onclick = () =>
  action(null, async () => {
    $("next-page").disabled = true;
    state.page++;
    await refreshLibrary();
  });
document.querySelector(".skip-link").onclick = event => {
  event.preventDefault();
  $("main").focus();
  $("main").scrollIntoView();
};
const moreMenus = document.querySelectorAll(".round-more, .story-more");
document.addEventListener("click", event => {
  for (const menu of moreMenus) {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  }
});
for (const menu of moreMenus) {
  menu.addEventListener("keydown", event => {
    if (event.key === "Escape" && menu.open) {
      menu.open = false;
      menu.querySelector("summary").focus();
    }
  });
}
$("retry-detail").onclick = () => route();
function viewForHash(hash, videoId) {
  if (videoId) return "detail";
  if (hash === "catalog") return "catalog";
  if (hash === "mv-studio" || hash.startsWith("mv-studio/")) return "mv2";
  if (hash === "calls" || hash.startsWith("calls?")) return "calls";
  return "library";
}

// The sidebar collapses to an icon rail inside project workspaces unless the
// user pinned it open or closed.
export const shell = $("app-shell");
let railPreference = null;
try { railPreference = { "1": true, "0": false }[localStorage.getItem("vr-rail")] ?? null; } catch {}
function applyRail(inWorkspace) {
  const rail = railPreference ?? inWorkspace;
  shell.classList.toggle("is-rail", rail);
  const toggle = $("rail-toggle");
  toggle.setAttribute("aria-pressed", String(rail));
  toggle.setAttribute("aria-label", rail ? "展开侧栏" : "收起侧栏");
  toggle.title = rail ? "展开侧栏" : "收起侧栏";
}
$("rail-toggle").onclick = () => {
  railPreference = !shell.classList.contains("is-rail");
  try { localStorage.setItem("vr-rail", railPreference ? "1" : "0"); } catch {}
  applyRail(railPreference);
};

export async function copyPrompt(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    notice(message);
  } catch {
    $("copy-text").value = text;
    $("copy-dialog").showModal();
    $("copy-text").focus();
    $("copy-text").select();
  }
}

export async function route() {
  // The old MV workspace is gone; its links open the director desk. A director-desk record
  // (mv2_<project>) goes to its 拍摄 step; an old-style record can no longer be opened.
  const oldMV = location.hash.match(/^#mv(?:\/([^?]*))?(?:\?(.*))?$/);
  if (oldMV) {
    const project = oldMV[1]?.match(/^mv2_([a-f0-9]{32})$/)?.[1];
    const version = new URLSearchParams(oldMV[2] || "").get("version");
    history.replaceState(history.state, "", project ? `#mv-studio/${project}/board${version ? "/" + version : ""}` : "#mv-studio");
    if (oldMV[1] && !project) notice("旧版 MV 记录已不再支持在应用中打开。");
  }
  const hash = location.hash.slice(1);
  const videoId = hash.startsWith("video/")
    ? hash.slice(6).split("?")[0]
    : null;
  // Back/Forward between steps of the video on screen switches the view in place, without re-reading it.
  if (videoId && state.view === "detail" && state.video?.id === videoId && $("detail-loading").hidden) {
    const params = new URLSearchParams(hash.split("?")[1]);
    const view = params.get("view"), tab = params.get("tab");
    const sameStory = !params.get("story") || params.get("story") === story.rewrite.storyId;
    if (params.get("round") === state.round?.id && sameStory) {
      detailTab(view === "stories" ? "storyboard" : view === "calls" ? "calls" : "result");
      if (view === "stories" && ["text", "assets", "boards"].includes(tab) && story.rewrite.story) story.showStoryTab(tab);
      return;
    }
  }
  const generation = ++state.version;
  const leavingDetail = state.view === "detail";
  const previousView = state.view;
  if (previousView === "mv2") document.dispatchEvent(new Event("mv2-leave-workspace"));
  for (const id of ["confirm-dialog", "call-dialog", "preview-dialog", "copy-dialog", "status-dialog"]) {
    const dlg = $(id);
    if (dlg?.open) dlg.close();
  }
  state.view = viewForHash(hash, videoId);
  if (state.view !== previousView && !noticeBox.classList.contains("error")) {
    clearTimeout(noticeTimer);
    noticeBox.hidden = true;
    noticeBox.textContent = "";
  }
  const titles = { catalog:"资产库", mv2: "MV 导演台", library: "视频库", detail: "视频分析", calls: "调用记录" };
  document.title = titles[state.view] + " · VideoReplicator";
  for (const view of Object.keys(titles)) {
    $(view + "-view").hidden = state.view !== view;
  }
  $("detail-loading").hidden = !videoId;
  if (videoId) {
    $("detail-view").hidden = true;
    $("detail-message").classList.remove("is-error");
    $("detail-message").textContent = "正在读取视频与分析轮次…";
    $("retry-detail").hidden = true;
    state.video = null;
    state.round = null;
    state.rounds = [];
    $("detail-preview").pause();
    $("round-select").replaceChildren();
    delete $("round-select").dataset.options;
    $("toggle-overview").setAttribute("aria-expanded", "false");
  }
  applyRail(state.view === "detail" || hash.startsWith("mv-studio/"));
  const activeSection = state.view === "detail" ? "library" : state.view === "mv2" ? "mv-studio" : state.view;
  for (const link of document.querySelectorAll(".nav-link")) {
    const active = link.hash === "#" + activeSection;
    link.classList.toggle("active", active);
    link.setAttribute("aria-current", active ? (state.view === "detail" ? "location" : "page") : "false");
  }
  if (state.view !== "detail") $("detail-preview").pause();
  try {
    if (leavingDetail && typeof story.setRewriteAnalysis === "function") story.setRewriteAnalysis(null);
    if (state.view === "library") await refreshLibrary();
    else if (state.view === "catalog") await AssetLibrary.page();
    else if (state.view === "mv2") await (await import("/static/mv2.js")).open(hash);
    else if (state.view === "calls") {
      const params = new URLSearchParams(hash.split("?")[1]);
      const scope = ["job_id", "round_id", "mv_record_id"].find(key => params.has(key)) || (["mv_record_id","round_id"].includes(params.get("scope")) ? params.get("scope") : "job_id");
      $("call-scope").value = scope;
      $("call-owner").value = params.get(scope) || "";
      $("call-query").value = params.get("q") || "";
      $("call-advanced").open = params.has(scope) || params.has("scope");
      $("call-status").value = params.get("status") || "";
      state.callPage = 1;
      await refreshCalls();
    }
    else if (state.view === "detail") {
      const video = await api("/records/" + encodeURIComponent(videoId));
      if (generation !== state.version) return;
      state.video = video;
      state.round = null;
      state.detailSignature = null;
      const extension = video.name.match(/\.[^.]+$/)?.[0] || "";
      const suffix = document.createElement("span");
      suffix.style.whiteSpace = "nowrap";
      suffix.textContent = extension;
      $("detail-title").replaceChildren(video.name.slice(0, video.name.length-extension.length).replace(/_/g,"_​"), suffix);
      $("detail-title").title = video.name;
      $("detail-meta").textContent =
        `${time(video.duration)} · ${video.width} × ${video.height} · ${date(video.created_at)}`;
      $("detail-preview").poster = "/api/videos/" + video.id + "/cover";
      $("detail-preview").src = "/api/videos/" + video.id + "/preview";
      const params = new URLSearchParams(hash.split("?")[1]);
      await refreshRounds(params.get("round"));
      if (generation === state.version) {
        $("detail-loading").hidden = true;
        $("detail-view").hidden = false;
        const view = params.get("view");
        detailTab(view === "stories" ? "storyboard" : view === "calls" ? "calls" : "result");
      }
    }
  } catch (e) {
    if (generation !== state.version) return;
    if (videoId) {
      state.video = null;
      $("detail-message").classList.add("is-error");
      $("detail-message").textContent = "无法读取视频详情：" + e.message;
      $("retry-detail").hidden = false;
    } else notice(e.message, true);
  }
}
window.addEventListener("hashchange", route);
async function refreshRounds(preferred) {
  if (!state.video) return;
  const videoId = state.video.id;
  const serial = state.roundsRead = (state.roundsRead || 0) + 1;
  const rounds = await api("/videos/" + videoId + "/rounds");
  if (serial !== state.roundsRead || state.view !== "detail" || state.video?.id !== videoId) return;
  state.rounds = rounds;
  $("new-round").innerHTML =
    icon("plus") + (rounds.length ? "新一轮分析" : "开始分析");
  $("new-round").className = rounds.length ? "secondary" : "primary";
  const id = preferred || state.round?.id;
  const selected = rounds.find((r) => r.id === id) || rounds[0];
  const options = rounds.length
    ? rounds
        .map(
          (r) =>
            `<option value="${esc(r.id)}">第 ${r.round_number} 轮 · ${date(r.created_at)} · ${names[r.status]}</option>`,
        )
        .join("")
    : '<option value="">尚无分析轮次</option>';
  if ($("round-select").dataset.options !== options) {
    $("round-select").innerHTML = options;
    $("round-select").dataset.options = options;
  }
  $("round-select").disabled = !rounds.length;
  $("new-round").disabled = rounds.some((r) => isActiveJob(r));
  $("new-round").title = $("new-round").disabled ? "当前这一轮分析还在进行，完成后才能开始新一轮。" : "";
  if (selected) $("round-select").value = selected.id;
  updateOverviewLabel();
  await selectRound(selected?.id);
}
$("round-select").onchange = () => {
  const id = $("round-select").value;
  state.round = { id };
  story.setRewriteAnalysis(null);
  action(null, () => selectRound(id));
};
async function selectRound(id) {
  if (!id) {
    state.round = null;
    story.setRewriteAnalysis(null);
    $("round-state").innerHTML =
      '<p class="muted">点击“开始分析”，创建第一轮分析。</p>';
    $("continue-round").hidden = true;
    $("delete-round").hidden = true;
    $("analysis-result").innerHTML = empty(
      "准备好开始分析了",
      "每轮提交完整视频；有音轨时再单独识别完整音频。",
    );
    $("round-call-pages").hidden = true;
    delete $("round-call-list").dataset.signature;
    $("round-call-list").innerHTML = empty(
      "尚无模型调用",
      "新建分析轮次后，调用记录会出现在这里。",
      "clock",
    );
    return;
  }
  const version = state.version;
  const r = await api("/rounds/" + id);
  if (version !== state.version) return;
  if ($("round-select").value !== id || state.view !== "detail") return;
  state.round = r;
  story.setRewriteAnalysis(r.status === "succeeded" ? r.analysis : null);
  const active = isActiveJob(r);
  $("continue-round").hidden = !["failed", "interrupted"].includes(r.status);
  $("continue-round").disabled = state.rounds.some((x) => isActiveJob(x));
  $("delete-round").hidden = false;
  $("delete-round").disabled = active;
  const signature = r.id + r.updated_at;
  if (signature !== state.detailSignature) {
    state.detailSignature = signature;
    $("round-state").innerHTML =
      `${r.progress && r.progress !== names[r.status] ? "<p>" + esc(r.progress) + "</p>" : ""}${r.completed_roles.length ? `<p class="muted">已保留：${r.completed_roles.map((x) => roles[x]).join("、")}</p>` : ""}${r.error ? `<p class="error">${esc(r.error)}</p>` : ""}`;
    if (["failed", "interrupted"].includes(r.status)) {
      const link = document.createElement("a");
      link.href = callsHref("job_id", r.id);
      link.textContent = "查看本次分析调用";
      $("round-state").append(link);
    }
    renderAnalysis(r.analysis);
  }
  if (state.detailTab === "calls") await refreshRoundCalls();
}
export const stamp = (v) =>
  `${Math.floor(v / 60)}:${(v % 60).toFixed(2).padStart(5, "0")}`;
function analysisShot(shot, index) {
  const visibleText = shot.visible_text ? `<dt>画面文字</dt><dd>${esc(shot.visible_text)}</dd>` : "";
  return `<article class="shot-row">
    <div><span class="shot-number">镜头 ${shotNumber(index)}</span><button class="text-button" data-seek="${shot.start}">${stamp(shot.start)}–${stamp(shot.end)}</button></div>
    <div><p>${esc(shot.description)}</p><dl class="shot-details"><dt>运镜</dt><dd>${esc(shot.camera || "未提供")}</dd>${visibleText}</dl></div>
  </article>`;
}

function dialogueRow(row) {
  if (row.timing !== "asr_sentence") {
    return `<p class="muted">未提供时间戳</p><p>${esc(row.text || "未识别到可理解的对白。")}</p>`;
  }
  return `<div class="dialogue-row"><button class="text-button" data-seek="${row.start}" aria-label="定位对白 ${stamp(row.start)}">${stamp(row.start)}–${stamp(row.end)}</button><p>${esc(row.text)}</p></div>`;
}

$("analysis-result").addEventListener("error", event => {
  if (event.target.matches(".frame-button img")) event.target.hidden = true;
}, true);
function renderAnalysis(analysis) {
  if (!analysis) {
    story.setRewriteAnalysis(null);
    $("analysis-result").innerHTML = empty(
      "本轮还没有完整结果",
      state.round?.status === "failed"
        ? "查看上方错误，点击“继续分析”重试失败的调用。"
        : "执行完成后，这里会显示画面分析、镜头与对白。",
    );
    return;
  }
  const r = analysis.result;
  const frames = (analysis.keyframes || []).map((frame, index) =>
    `<button class="frame-button" data-seek="${frame.time}" aria-label="定位到 ${stamp(frame.time)}">
      <img src="/api/analyses/${esc(analysis.id)}/frames/${index}" alt="${stamp(frame.time)} 关键帧" loading="lazy"><span>${stamp(frame.time)}</span>
    </button>`);
  const noAudio = r.audio_status === "no_audio_track";
  const dialogue = noAudio ? "此视频不包含音轨。" : r.transcript.map(dialogueRow).join("") || "未识别到可理解的对白。";
  const uncertainties = r.uncertainties.map(value => `<li>${esc(value)}</li>`).join("");
  $("analysis-result").innerHTML = `
    <div class="section-heading">
      <div><h2 id="analysis-start" tabindex="-1">视频概述</h2></div>
      <button id="use-analysis" class="primary">根据本轮改写故事${icon("arrow")}</button>
    </div>
    <div class="analysis-stats">
      <span><strong>${r.shots.length}</strong> 个镜头</span><span><strong>${r.duration.toFixed(2)}</strong> 秒</span><span>${noAudio ? "无音轨" : "已识别音轨"}</span>
    </div>
    <p class="summary">${esc(r.summary)}</p>
    <div class="reading-links" role="group" aria-label="分析章节"><button class="text-button" data-jump="analysis-frames">关键帧</button><button class="text-button" data-jump="analysis-shots">镜头拆解</button> <button class="text-button" data-jump="analysis-dialogue">对白转写</button></div>
    <h3 id="analysis-frames" tabindex="-1">关键帧</h3><p class="muted">点击关键帧或镜头时间，定位原视频画面。</p>
    <div class="keyframe-grid">${frames.join("")}</div>
    <h3 id="analysis-shots" tabindex="-1">镜头拆解</h3>
    <div class="shot-list">${r.shots.map(analysisShot).join("")}</div>
    <div class="transcript"><h3 id="analysis-dialogue" tabindex="-1">对白转写</h3>${dialogue}</div>
    <button class="text-button" data-jump="analysis-start">回到页首</button>
    <p class="muted timing-note">${esc(r.timing_note)}</p>
    ${uncertainties ? `<aside class="uncertainties"><h3>分析不确定项</h3><ul>${uncertainties}</ul></aside>` : ""}`;
  delegateClicks($("analysis-result"), {
    "#use-analysis": () => {
      story.openVideoView("storyboard", "text");
      $("rewrite-brief").open = true;
      $("rewrite-instruction").focus();
    },
    "[data-jump]": b => { const heading = $(b.dataset.jump); heading.focus(); heading.scrollIntoView(); },
    "[data-seek]": (b) => {
      const player = $("detail-preview");
      player.currentTime = Number(b.dataset.seek);
      player.scrollIntoView({ block: "center" });
      player.parentElement.querySelector("[data-track-play]").focus({preventScroll:true});
    },
  });
}
$("new-round").onclick = () => {
  // The first analysis is what the page is for; another round repeats every paid model call.
  if (state.rounds?.length) return confirmDelete("开始新一轮分析？",
    `将从头重新分析这段视频（镜头切分、画面理解与故事，会再次调用模型并计费）。已有的 ${state.rounds.length} 轮分析会保留，可在“分析轮次”里切换。`,
    () => { startRound(); return {message: ""}; }, "开始分析", "取消", "primary");
  startRound();
};
const startRound = () =>
  action(null, async () => {
    $("new-round").disabled = true;
    try {
      const r = await post("/analyses", { video_id: state.video.id });
      await refreshRounds(r.id);
    } finally {
      $("new-round").disabled = state.rounds.some((r) => isActiveJob(r));
    }
  });
$("continue-round").onclick = () =>
  action(null, async () => {
    $("continue-round").disabled = true;
    try {
      const r = await post("/rounds/" + state.round.id + "/continue");
      await refreshRounds(r.id);
    } finally {
      $("continue-round").disabled = state.rounds.some((r) => isActiveJob(r));
    }
  });
$("delete-round").onclick = () => {
  const id = state.round.id;
  confirmDelete(
    "删除分析轮次",
    "将删除当前轮次、调用记录及其关联的故事、公共资产和分镜结果。原视频和其他轮次将保留。此操作不可撤销。",
    async () => {
      const r = await api("/rounds/" + id, { method: "DELETE" });
      state.round = null;
      state.detailSignature = null;
      await refreshRounds();
      return r;
    },
  );
};
function updateOverviewLabel() {
  const button = $("toggle-overview");
  const round = $("round-select").selectedOptions[0]?.textContent || "尚无分析轮次";
  button.textContent = round + (button.getAttribute("aria-expanded") === "true" ? " · 收起预览与轮次" : " · 展开预览与轮次");
}
$("toggle-overview").onclick = () => {
  const button = $("toggle-overview");
  button.setAttribute("aria-expanded", String(button.getAttribute("aria-expanded") !== "true"));
  updateOverviewLabel();
};
export function detailTab(tab) {
  $("detail-view").classList.toggle("compact-overview", tab === "storyboard");
  updateOverviewLabel();
  if (state.detailTab === "storyboard" && tab !== "storyboard") story.leaveAssetPage();
  state.detailTab = tab;
  story.saveStoryLocation();
  document.title =
    (tab === "storyboard"
      ? "改写故事"
      : tab === "calls"
        ? "本轮调用"
        : "视频分析") + " · VideoReplicator";
  $("analysis-result").hidden = tab !== "result";
  $("round-calls").hidden = tab !== "calls";
  $("storyboard-panel").hidden = tab !== "storyboard";
  $("tab-round-calls").setAttribute("aria-pressed", tab === "calls");
  if (tab === "calls") action(null, refreshRoundCalls);
  if (tab === "storyboard") action(null, story.refreshStoryboards);
  syncVideoSteps();
}
// The header stepper maps the four production steps onto the analysis view
// and the story workspace tabs (text / assets / boards).
function currentVideoStep() {
  return state.detailTab === "storyboard" ? (typeof story.rewrite === "object" && story.rewrite.tab) || "text" : "analysis";
}
export function syncVideoSteps() {
  const current = currentVideoStep();
  const order = ["analysis", "text", "assets", "boards"];
  const openStory = typeof story.rewrite === "object" && story.rewrite.story;
  const workspace = openStory && story.rewrite.renderedStory === openStory.id && story.assetData;
  const assets = openStory?.result?.assets || [];
  const ready = workspace ? assets.filter((asset, index) => asset.kind === "scene"
    ? workspace.selected_scene_groups[index] : workspace.selected_images[index]).length : 0;
  const board = workspace && (workspace.boards.find(b => b.id === story.rewrite.selected) || workspace.boards[0]);
  const clips = board ? new Set(workspace.video_jobs.filter(j => j.status === "succeeded" && j.request.storyboard_id === board.id).map(j => j.request.clip_index)).size : 0;
  const done = {analysis: state.round?.status === "succeeded", text: !!openStory, assets: !!workspace && assets.length > 0 && ready === assets.length,
    boards: board && board.clip_count > 0 && clips >= board.clip_count};
  // Same step bar as the MV desk: a mark (number, check or lock) and a status line under the name.
  const subs = {analysis: state.round ? (done.analysis ? "已完成" : "进行中或未完成") : "未分析",
    text: story ? "已有故事" : "未生成",
    // Until the story's workspace has loaded, 资产 and 分镜成片 show no status rather than a wrong one.
    assets: !story ? "先生成故事" : !workspace ? "" : assets.length ? `${ready} / ${assets.length} 已选` : "未选图",
    boards: !story ? "先生成故事" : !workspace ? "" : clips ? `${clips} / ${board.clip_count} 段有成片` : board ? "已就绪" : "未生成分镜"};
  for (const link of document.querySelectorAll("[data-video-step]")) {
    const step = link.dataset.videoStep;
    link.querySelector(".studio-step-text small").textContent = subs[step];
    // Real addresses, so a step can open in a new tab and Back/Forward move between steps.
    const target = step === "analysis" ? story.videoLocation("result") : story.videoLocation("storyboard", step);
    if (target) link.href = target; else link.removeAttribute("href");
    // 资产 and 分镜成片 work on a story; without one they say so instead of opening an empty page.
    const waiting = !openStory && (step === "assets" || step === "boards");
    link.toggleAttribute("aria-disabled", waiting);
    link.title = waiting ? "先在「故事」生成一版故事" : "";
    if (step === current) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
    link.className = "studio-step is-" + (waiting ? "locked" : done[step] ? "done" : "todo");
    link.querySelector(".studio-step-mark").innerHTML = waiting ? '<svg><use href="#i-lock"/></svg>'
      : done[step] ? '<svg><use href="#i-check"/></svg>' : String(order.indexOf(step) + 1);
  }
}
document.querySelector(".video-steps").addEventListener("click", event => {
  const link = event.target.closest("[data-video-step]");
  if (!link || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const step = link.dataset.videoStep;
  if (step === "analysis") return story.openVideoView("result");
  if (link.hasAttribute("aria-disabled")) {
    notice("先生成一版故事，才能准备资产和分镜。");
    return story.openVideoView("storyboard", "text");
  }
  story.openVideoView("storyboard", step);
  syncVideoSteps();
});
$("tab-round-calls").onclick = () => story.openVideoView(state.detailTab === "calls" ? "result" : "calls");
const videoStages = {submit:"提交", poll:"轮询", download:"下载", cancel:"取消生成", "music-listening":"听感分析"};
function formatCallPayload(value) {
  const raw = JSON.stringify(value, null, 2);
  if (!raw) return "";
  return raw.replace(/"((?:\\.|[^"\\])*)"/g, (match, inner) => {
    if (!inner.includes("\\n") || inner.length < 40) return match;
    return '"' + inner.replace(/\\n/g, "\n") + '"';
  });
}
// Copied projects share their first segments; keep the first and the last so two copies stay apart.
const shortWorkName = name => {
  const parts = String(name).split(" · ");
  return parts.length > 2 ? parts[0] + " · … · " + parts.at(-1) : name;
};
function callSourceLink(source) {
  if (!source) return "";
  const route = source.kind === "project" ? "#mv-studio/" : "#video/";
  if (source.kind === "mv_record") return `<span class="call-source" title="${esc(source.name)}">${esc(shortWorkName(source.name))}</span>`;
  return `<a class="call-source" href="${route}${encodeURIComponent(source.id)}" title="${esc(source.name)}">${esc(shortWorkName(source.name))}</a>`;
}
export function renderCalls(target, data, filtered = false) {
  const signature = JSON.stringify([filtered, data.items]);
  if (target.dataset.signature === signature) return;
  target.dataset.signature = signature;
  target.innerHTML = !data.items.length
    ? empty(
        filtered ? "当前条件下没有调用记录" : "还没有调用记录",
        filtered ? "调整筛选条件，或清除筛选查看全部记录。" : "开始分析后，可以在这里查看每次请求的状态、耗时和返回结果。",
        "clock",
      )
    : `<div class="table-wrap"><table class="call-table"><thead><tr><th>阶段 / 模型</th><th>开始时间</th><th>状态</th><th>耗时</th><th>Token 用量</th><th></th></tr></thead><tbody>${data.items.map((c) => `<tr><td><div class="call-model">${roles[c.role] || esc(c.role)}</div>${callSourceLink(c.source)}${c.shot ? `<span class="call-shot">镜 ${String(c.shot).padStart(2, "0")}</span>` : ""}<div class="call-secondary">${esc(c.model)} · ${esc(videoStages[c.tag] || c.tag || "请求")}${c.poll_count > 1 ? " · 共 " + c.poll_count + " 次轮询" : " · 第 " + c.attempt + " 次请求"}</div></td><td><span class="call-mobile-label">开始时间</span>${date(c.started_at)}</td><td>${badge(c.status)}${c.http_status >= 400 ? `<div class="call-secondary">HTTP ${c.http_status}</div>` : ""}</td><td><span class="call-mobile-label">耗时</span>${c.elapsed_seconds == null ? "—" : c.elapsed_seconds.toFixed(1) + "s"}</td><td><span class="call-mobile-label">Token</span>${c.usage?.total_tokens ?? "—"}</td><td><button class="icon-button" data-call="${esc(c.id)}" data-job="${esc(c.job_id)}" aria-label="查看${esc(roles[c.role] || c.role)}调用详情" title="查看调用详情">${icon("eye")}</button></td></tr>`).join("")}</tbody></table></div>`;
  delegateClicks(target, {
    "[data-call]": (b) =>
      action(b, async () => {
        const c = await api(
          "/jobs/" + b.dataset.job + "/calls/" + b.dataset.call,
        );
        $("call-title").textContent = `${roles[c.role] || c.role} · ${c.model}`;
        $("call-content").innerHTML =
          `<div class="call-meta"><span>开始时间：${esc(date(c.started_at, true))}</span><span>状态：${badge(c.status)}</span><span>耗时：${c.elapsed_seconds ?? "—"} 秒</span><span>HTTP：${c.http_status ?? "—"}</span></div><p class="muted">${esc(c.url)}</p>${c.error ? '<p class="error">' + esc(c.error) + "</p>" : ""}<details open><summary>请求参数与提示词（媒体编码已省略）</summary><pre>${esc(formatCallPayload(c.request))}</pre></details><details><summary>原始响应</summary><pre>${esc(formatCallPayload(c.response))}</pre></details><details><summary>用量信息</summary><pre>${esc(JSON.stringify(c.usage, null, 2))}</pre></details>`;
        $("call-dialog").showModal();
      }),
  });
}
function formatFileSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}
let callsSequence = 0;
let callsInFlight = false;
$("clear-owner").onclick = () => { $("call-owner").value = ""; $("call-owner").focus(); $("call-filter").requestSubmit(); };
$("call-filter").onsubmit = event => {
  event.preventDefault();
  const params = new URLSearchParams();
  const owner = $("call-owner").value.trim();
  if ($("call-query").value.trim()) params.set("q", $("call-query").value.trim());
  if (owner) params.set($("call-scope").value, owner);
  else if ($("call-scope").value !== "job_id") params.set("scope",$("call-scope").value);
  if ($("call-status").value) params.set("status", $("call-status").value);
  if ($("call-expand-polls").checked) params.set("expand", "1");
  const next = "#calls" + (params.size ? "?" + params : "");
  if (location.hash === next) { state.callPage = 1; void action(null, refreshCalls); }
  else location.hash = next.slice(1);
};
$("call-status").onchange = () => $("call-filter").requestSubmit();
// The name search filters as you type, like the video library and the asset library.
let callQueryTimer;
$("call-query").oninput = () => { clearTimeout(callQueryTimer); callQueryTimer = setTimeout(() => $("call-filter").requestSubmit(), 400); };
$("call-expand-polls").onchange = () => { state.callPage = 1; $("call-filter").requestSubmit(); };
async function refreshCalls(background = false) {
  if (background && callsInFlight) return;
  const sequence = ++callsSequence;
  callsInFlight = true;
  $("call-owner-error").hidden = true;
  const hash = location.hash;
  const params = new URLSearchParams(hash.split("?")[1]);
  $("call-expand-polls").checked = params.get("expand") === "1";
  params.set("page", state.callPage);
  params.delete("scope");
  params.delete("expand");
  params.set("fold_polls", !$("call-expand-polls").checked);
  const feedback = $("calls-feedback");
  if (!background) {
    feedback.classList.remove("is-error");
    feedback.textContent = "正在读取调用记录（首次打开会建立本地索引，请稍候）…";
    feedback.hidden = false;
    // Placeholder rows hold the table's place while the first read builds the local index.
    $("all-calls").dataset.signature = "";
    $("all-calls").innerHTML = '<div class="call-skeleton" aria-hidden="true">' + "<span></span>".repeat(6) + "</div>";
    $("all-calls").hidden = false;
    $("clear-call-filter").hidden = true;
    $("call-info").parentElement.hidden = true;
  }
  let data;
  try {
    data = await api("/calls?" + params);
  } catch (error) {
    if (sequence === callsSequence) callsInFlight = false;
    if (sequence !== callsSequence || location.hash !== hash) return;
    const missing = !!$("call-owner").value && (error.status === 404 || error.message.includes("找不到"));
    $("call-owner-error").hidden = !missing;
    const message = missing ? "未找到对应记录，请检查 ID 或关联范围。" : "无法更新调用记录。可点击「刷新调用记录」重试。" + error.message;
    if (feedback.textContent !== message) feedback.textContent = message;
    feedback.classList.add("is-error");
    feedback.hidden = false;
    if ($("all-calls").querySelector(".call-skeleton")) $("all-calls").hidden = true;
    return;
  }
  if (sequence === callsSequence) callsInFlight = false;
  if (sequence !== callsSequence || location.hash !== hash) return;
  feedback.hidden = true;
  $("all-calls").hidden = false;
  $("call-info").parentElement.hidden = false;
  state.callPage = data.page;
  const filtered = ["q", "status", "job_id", "round_id", "mv_record_id"].some(key => params.has(key));
  renderCalls($("all-calls"), data, filtered);
  $("clear-call-filter").hidden = !filtered;
  const ownerFilter = ["job_id", "round_id", "mv_record_id"].some(key => params.has(key));
  $("call-count").textContent = data.total + " 次调用";
  $("call-info").textContent = (!ownerFilter && !params.has("q") ? "所有来源 · " : "") + `共 ${data.total} 次调用` + (data.visible_total < data.total ? ` · 折叠后 ${data.visible_total} 条` : "");
  $("call-page-number").textContent = `${data.page} / ${data.pages}`;
  $("call-prev").disabled = data.page <= 1;
  $("call-next").disabled = data.page >= data.pages;
}
let callRoundId = null, roundCallPage = 1;
async function refreshRoundCalls() {
  const id = state.round?.id;
  if (callRoundId !== id) {
    callRoundId = id;
    roundCallPage = 1;
    $("round-call-pages").hidden = true;
    $("round-call-list").replaceChildren();
    delete $("round-call-list").dataset.signature;
  }
  if (!id) {
    renderCalls($("round-call-list"), { items: [] });
    return;
  }
  $("round-calls-link").href = callsHref("round_id", id);
  const page = roundCallPage;
  const data = await api("/rounds/" + id + "/calls?page=" + page);
  if (state.round?.id !== id || roundCallPage !== page) return;
  roundCallPage = data.page;
  renderCalls($("round-call-list"), data);
  $("round-call-pages").hidden = data.pages <= 1;
  $("round-call-info").textContent = `共 ${data.total} 次调用 · 第 ${data.page} / ${data.pages} 页`;
  $("round-call-prev").disabled = data.page <= 1;
  $("round-call-next").disabled = data.page >= data.pages;
}
$("round-call-prev").onclick = () => { roundCallPage--; action(null, refreshRoundCalls); };
$("round-call-next").onclick = () => { roundCallPage++; action(null, refreshRoundCalls); };
$("refresh-calls").onclick = () => action($("refresh-calls"), refreshCalls);
$("call-prev").onclick = () =>
  action(null, async () => {
    state.callPage--;
    await refreshCalls();
  });
$("call-next").onclick = () =>
  action(null, async () => {
    state.callPage++;
    await refreshCalls();
  });
export let deletion = null, dismissal = null, confirmed = false;
// The app's one confirmation dialog. tone "destructive" (red) is for removing or overwriting something;
// "primary" is for confirmations that remove nothing (copying, regenerating, starting over on a new line).
// onDismiss runs when the dialog closes without confirming (取消, Esc).
export function confirmDelete(title, description, fn, confirmLabel = "确认删除", dismissLabel = "取消", tone = "destructive", onDismiss = null) {
  deletion = fn;
  dismissal = onDismiss;
  confirmed = false;
  $("confirm-delete").className = tone === "primary" ? "primary" : "destructive";
  $("confirm-delete").textContent = confirmLabel;
  $("cancel-delete").textContent = dismissLabel;
  $("confirm-title").textContent = title;
  $("confirm-description").textContent = description;
  $("confirm-error").textContent = "";
  $("confirm-dialog").showModal();
  $("cancel-delete").focus();
}
function dismissConfirm() {
  const dismissed = !confirmed && dismissal;
  dismissal = null;
  if (dismissed) dismissed();
}
$("cancel-delete").onclick = () => { dismissConfirm(); $("confirm-dialog").close(); };
$("confirm-dialog").addEventListener("cancel", dismissConfirm);
// close is queued as its own task: when the next confirmation opens before it arrives, it belongs to
// the earlier one, whose dismissal already ran, and must not dismiss the new question.
$("confirm-dialog").addEventListener("close", () => { if (!$("confirm-dialog").open) dismissConfirm(); });
$("confirm-delete").onclick = async () => {
  $("confirm-delete").disabled = true;
  try {
    const r = await deletion();
    confirmed = true;
    $("confirm-dialog").close();
    if (r?.message !== "") notice(
      r?.cleanup_pending
        ? "记录已删除，部分暂存文件被占用，需稍后清理。"
        : r?.message || "已删除记录及关联文件。",
    );
  } catch (e) {
    $("confirm-error").textContent = e.message;
  } finally {
    $("confirm-delete").disabled = false;
  }
};
$("close-call").onclick = () => $("call-dialog").close();
export let polling = false;
let pollTimer;
let pendingRefresh = false;
function refreshWorkspace(path) {
  if (path === "locks") { void syncBrowserTasks(); return; }
  if (path?.startsWith("/mv/")) return;
  if (path?.startsWith("/videos/") && state.view === "library") state.jobsSignature = null;
  if (path === "/videos/" + state.video?.id && state.view === "detail") { location.hash = "#library"; return; }
  pendingRefresh = true;
  void poll();
}
if (workspaceChannel) workspaceChannel.onmessage = event => refreshWorkspace(event.data);
window.addEventListener("focus", () => { void syncBrowserTasks(); refreshWorkspace(); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { void syncBrowserTasks(); refreshWorkspace(); }
});
let pollErrorShown = false;
export async function poll() {
  if (polling) return;
  clearTimeout(pollTimer);
  pendingRefresh = false;
  if (document.hidden) {
    pollTimer = setTimeout(poll, 4000);
    return;
  }
  polling = true;
  try {
    await updateImport();
    if (state.view === "detail" && !$("detail-view").hidden) {
      await refreshRounds();
      if (state.detailTab === "storyboard") {
        await story.refreshStoryboards(true);
        if ($("rewrite-call-details").open) await story.refreshRewriteCalls();
      }
    }
    if (state.view === "calls") await refreshCalls(true);
    if (state.view === "library" && !state.importJob) {
      const jobs = await api("/jobs");
      const signature = JSON.stringify(
        jobs.map((j) => [j.id, j.status, j.updated_at]),
      );
      if (signature !== state.jobsSignature) {
        state.jobsSignature = signature;
        await refreshLibrary();
      }
    }
    pollErrorShown = false;
  } catch (e) {
    if (!pollErrorShown) {
      pollErrorShown = true;
      notice(e.message, true);
    }
  } finally {
    polling = false;
    pollTimer = setTimeout(poll, pendingRefresh ? 0 : 2000);
  }
}
function renderModelStatus(status) {
  const models = status?.models || {};
  const labels = {
    vision: "视觉分析",
    asr: "语音识别",
    rewrite: "故事与分镜",
    image: "参考图与生图",
    video: "视频生成",
    gemini: "听感分析",
  };
  const missing = Object.values(models).filter((m) => !m.configured).length;
  const toggle = $("status-toggle");
  if (toggle) {
    toggle.dataset.warn = String(missing > 0);
    toggle.title = missing
      ? `有 ${missing} 项模型未配置 · 点击查看详情`
      : "模型配置正常 · 点击查看详情";
  }
  const intro = $("status-intro");
  if (intro && status?.config_file) {
    intro.textContent = `模型地址与密钥读取自本地 ${status.config_file}，修改保存后下一次请求即时生效，无需重启服务。`;
  }
  const list = $("status-list");
  if (!list) return;
  const entries = Object.entries(labels).filter(([k]) => k in models);
  list.innerHTML = entries.length
    ? entries.map(([role, label]) => {
        const m = models[role];
        const stateBadge = m.configured
          ? '<span class="badge succeeded">已就绪</span>'
          : '<span class="badge failed">未配置</span>';
        const hint = !m.configured
          ? `<small>${esc(m.error || `请在配置文件 [models.${role}] 中填写 base_url 与 model`)}</small>`
          : !m.has_key
            ? `<small>未检测到 API Key（若服务需要鉴权请在 [models.${role}] 填写）</small>`
            : "";
        return `<div class="status-row"><strong>${esc(label)}</strong><span class="muted">${esc(m.model || "未指定模型")}</span>${stateBadge}${hint}</div>`;
      }).join("")
    : '<p class="muted">未能读取模型配置信息。</p>';
}
let lastStatusTrigger = null;
let videoSystemTimer = null;
let videoSystemInFlight = false;

function formatGiB(bytes) {
  return Number.isFinite(bytes) ? (bytes / 1073741824).toFixed(1) + " GiB" : "—";
}

function clampPercent(value) {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null;
}

function renderVideoSystemStats(data) {
  const section = $("video-system-status");
  const badgeEl = $("video-system-badge");
  const body = $("video-system-body");
  if (!section || !badgeEl || !body) return;
  section.hidden = false;
  if (!data?.configured) {
    badgeEl.innerHTML = '<span class="badge failed">未配置</span>';
    body.innerHTML = `<p class="muted">${esc(data?.error || "尚未配置视频服务。")}</p>`;
    return;
  }
  if (!data.reachable || !data.stats) {
    badgeEl.innerHTML = '<span class="badge failed">不可达</span>';
    body.innerHTML = `<p class="muted">${esc(data.error || "暂时无法获取视频服务系统状态。")}</p>`;
    return;
  }
  const {comfyui = {}, generation = {}, hardware = {}, timestamp} = data.stats;
  const queue = generation.queue || {};
  const cpu = hardware.cpu || {};
  const memory = hardware.memory || {};
  const gpus = hardware.gpus || [];
  const comfyOk = comfyui.reachable !== false && generation.state !== "unreachable";
  badgeEl.innerHTML = comfyOk
    ? '<span class="badge succeeded">在线</span>'
    : '<span class="badge failed">ComfyUI 离线</span>';

  const queueText = [
    Number.isInteger(queue.running_count) ? `运行中 ${queue.running_count}` : "",
    Number.isInteger(queue.pending_count) ? `排队中 ${queue.pending_count}` : "",
  ].filter(Boolean).join(" · ") || "—";
  const comfyLine = `<div class="system-stat-row"><strong>ComfyUI</strong><span class="muted">${esc([comfyui.comfyui_version && "v" + comfyui.comfyui_version, queueText, !comfyOk && comfyui.error].filter(Boolean).join(" · "))}</span></div>`;

  const currentJob = generation.current_job && typeof generation.current_job === "object" ? generation.current_job : null;
  const stageLabels = {queued: "排队中", preparing: "准备中", sampling: "采样中", decoding: "解码中", encoding: "编码中"};
  const currentJobParts = currentJob ? [
    currentJob.workflow || "",
    stageLabels[currentJob.stage] || currentJob.stage || "",
    Number.isInteger(currentJob.current_step) && Number.isInteger(currentJob.total_steps) && currentJob.total_steps > 0
      ? `${currentJob.current_step}/${currentJob.total_steps} 步`
      : Number.isInteger(currentJob.processed_blocks) && Number.isInteger(currentJob.total_blocks) && currentJob.total_blocks > 0
        ? `${currentJob.processed_blocks}/${currentJob.total_blocks} 块` : "",
    Number.isFinite(currentJob.progress_percent) ? `${Math.round(currentJob.progress_percent)}%` : "",
    Number.isFinite(currentJob.elapsed_seconds) ? `已用 ${Math.round(currentJob.elapsed_seconds)}s` : "",
    currentJob.is_mine === false ? "其他调用方" : "",
  ].filter(Boolean) : [];
  const currentJobLine = currentJobParts.length
    ? `<div class="system-stat-row"><strong>当前任务</strong><span class="muted">${esc(currentJobParts.join(" · "))}</span></div>`
    : "";

  const gpuCards = Array.isArray(gpus) && gpus.length
    ? gpus.map((gpu) => {
        const util = clampPercent(gpu.gpu_utilization_percent);
        const vramPct = clampPercent(gpu.vram_usage_percent);
        const metrics = [
          util != null ? `利用率 ${util}%` : "",
          Number.isFinite(gpu.temperature_celsius) ? `${Math.round(gpu.temperature_celsius)}°C` : "",
          Number.isFinite(gpu.power_draw_watts)
            ? `${Math.round(gpu.power_draw_watts)}${Number.isFinite(gpu.power_limit_watts) ? "/" + Math.round(gpu.power_limit_watts) : ""} W`
            : "",
        ].filter(Boolean).join(" · ");
        const vramText = Number.isFinite(gpu.vram_used_bytes) && Number.isFinite(gpu.vram_total_bytes)
          ? `显存 ${formatGiB(gpu.vram_used_bytes)} / ${formatGiB(gpu.vram_total_bytes)}${vramPct != null ? ` (${vramPct}%)` : ""}`
          : "";
        return `<div class="system-gpu-card">
          <div class="system-gpu-head"><strong>GPU ${esc(gpu.index ?? 0)} · ${esc(gpu.name || "NVIDIA GPU")}</strong><span>${esc(metrics || "—")}</span></div>
          ${vramText ? `<div class="system-meter-line"><small>${esc(vramText)}</small>${vramPct != null ? `<span class="system-meter" aria-hidden="true"><span data-meter-pct="${vramPct}"></span></span>` : ""}</div>` : ""}
        </div>`;
      }).join("")
    : "";

  const cpuPct = clampPercent(cpu.usage_percent);
  const cores = Number.isInteger(cpu.logical_cores)
    ? `${Number.isInteger(cpu.physical_cores) ? cpu.physical_cores + "核/" : ""}${cpu.logical_cores}线程`
    : "";
  const load = [cpu.load_avg_1m, cpu.load_avg_5m, cpu.load_avg_15m].every(Number.isFinite)
    ? `负载 ${cpu.load_avg_1m.toFixed(2)} / ${cpu.load_avg_5m.toFixed(2)} / ${cpu.load_avg_15m.toFixed(2)}`
    : "";
  const cpuText = [cpuPct != null ? `${cpuPct}%` : "", cores, load].filter(Boolean).join(" · ");
  const memPct = clampPercent(memory.usage_percent);
  const memText = Number.isFinite(memory.used_bytes) && Number.isFinite(memory.total_bytes)
    ? `${formatGiB(memory.used_bytes)} / ${formatGiB(memory.total_bytes)}${memPct != null ? ` (${memPct}%)` : ""}`
    : "";
  const disk = hardware.storage?.output || hardware.storage?.data;
  const diskPct = clampPercent(disk?.usage_percent);
  const diskText = Number.isFinite(disk?.used_bytes) && Number.isFinite(disk?.total_bytes)
    ? `${formatGiB(disk.used_bytes)} / ${formatGiB(disk.total_bytes)}${diskPct != null ? ` (${diskPct}%)` : ""}`
    : "";
  const recent = generation.recent_24h;
  const recentText = recent && Number.isInteger(recent.total_completed) && recent.total_completed > 0
    ? [
        `成功 ${recent.succeeded_count ?? 0}`,
        recent.failed_count ? `失败 ${recent.failed_count}` : "",
        Number.isFinite(recent.avg_generation_seconds) ? `均耗 ${Math.round(recent.avg_generation_seconds)}s` : "",
      ].filter(Boolean).join(" · ")
    : "";
  const hostRows = (cpuText ? `<div class="system-stat-row"><strong>CPU</strong><span class="muted">${esc(cpuText)}</span></div>` : "")
    + (memText ? `<div class="system-stat-row"><strong>内存</strong><span class="muted">${esc(memText)}</span></div>` : "")
    + (diskText ? `<div class="system-stat-row"><strong>磁盘</strong><span class="muted">${esc(diskText)}</span></div>` : "")
    + (recentText ? `<div class="system-stat-row"><strong>近 24 小时</strong><span class="muted">${esc(recentText)}</span></div>` : "");
  const stamp = timestamp ? `<p class="system-stats-time muted">采样时间：${esc(date(timestamp, true))}（打开时每 3 秒自动刷新）</p>` : "";
  body.innerHTML = comfyLine + currentJobLine + gpuCards + hostRows + stamp;
  body.querySelectorAll("[data-meter-pct]").forEach((bar) => {
    bar.style.width = bar.dataset.meterPct + "%";
  });
}

async function loadVideoSystemStats() {
  if (videoSystemInFlight) return;
  videoSystemInFlight = true;
  try {
    const data = await api("/status/video-service", {cache: "no-store"});
    renderVideoSystemStats(data);
  } catch (err) {
    renderVideoSystemStats({configured: true, reachable: false, error: err?.message || "无法获取视频服务系统状态"});
  } finally {
    videoSystemInFlight = false;
  }
}

function stopVideoSystemPolling() {
  if (videoSystemTimer) {
    clearInterval(videoSystemTimer);
    videoSystemTimer = null;
  }
}

async function loadModelStatus() {
  const status = await api("/status");
  if (status.limits) {
    state.limit = status.limits.max_upload_mb;
    state.clipSeconds = status.limits.clip_seconds;
    state.maxDuration = status.limits.max_duration_seconds;
    $("file-hint").textContent = `MP4、MOV、WebM 等格式 · 最大 ${state.limit} MB`;
  }
  renderModelStatus(status);
  return status;
}
if ($("status-toggle")) {
  $("status-toggle").onclick = () => action($("status-toggle"), async () => {
    lastStatusTrigger = document.activeElement;
    await loadModelStatus();
    $("status-dialog").showModal();
    loadVideoSystemStats();
    stopVideoSystemPolling();
    videoSystemTimer = setInterval(() => {
      if ($("status-dialog")?.open) loadVideoSystemStats();
      else stopVideoSystemPolling();
    }, 3000);
  });
}
if ($("close-status")) $("close-status").onclick = () => $("status-dialog").close();
if ($("refresh-status")) $("refresh-status").onclick = () => action($("refresh-status"), () => Promise.all([loadModelStatus(), loadVideoSystemStats()]));
if ($("status-dialog")) {
  $("status-dialog").addEventListener("close", () => {
    stopVideoSystemPolling();
    if (lastStatusTrigger?.isConnected) lastStatusTrigger.focus({ preventScroll: true });
    lastStatusTrigger = null;
  });
}
for (const id of ["confirm-dialog", "call-dialog", "preview-dialog", "copy-dialog"]) {
  const dlg = $(id);
  if (!dlg) continue;
  let opener = null;
  const origShow = dlg.showModal.bind(dlg);
  dlg.showModal = () => {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    origShow();
  };
  dlg.addEventListener("close", () => {
    if (opener?.isConnected && !document.querySelector("dialog:modal")) {
      opener.focus({ preventScroll: true });
    }
    opener = null;
  });
}
export async function init() {
  source("file");
  setLayout(state.layout);
  try {
    await loadModelStatus();
  } catch (e) {
    notice(e.message, true);
  }
  await route();
  await action(null, restoreImport);
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, 2000);
  void syncBrowserTasks();
}
