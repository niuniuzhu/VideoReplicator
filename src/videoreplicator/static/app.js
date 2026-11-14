const isActiveJob = (job) => ["queued", "running"].includes(job.status);

// One replaceable listener per dynamic container; handlers capture its current render.
function delegateClicks(container, handlers) {
  container.onclick = (event) => {
    const button = event.target.closest("button");
    if (!button || button.disabled || !container.contains(button)) return;
    for (const [selector, handler] of Object.entries(handlers)) {
      if (button.matches(selector)) {
        handler(button);
        return;
      }
    }
  };
}

const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const date = (v, detailed = false) =>
  new Date(v).toLocaleString("zh-CN", {
    year: detailed ? "numeric" : undefined,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: detailed ? "2-digit" : undefined,
  });
const time = (v) =>
  `${Math.floor(v / 60)}:${String(Math.floor(v % 60)).padStart(2, "0")}`;
const names = {
  not_started: "待分析",
  queued: "等待中",
  running: "处理中",
  succeeded: "已完成",
  failed: "失败",
  interrupted: "已中断",
  cancelled: "已取消",
};
const roles = { vision: "视觉分析", asr: "语音识别", rewrite: "故事与分镜", image: "资产生图", video: "视频生成" };
const badge = (s) =>
  `<span class="badge ${esc(s)}">${esc(names[s] || s)}</span>`;
function callsHref(scope, id) {
  return "#calls?" + new URLSearchParams({[scope]: id});
}
function jobLogRow(job, message, actions = "", expandable = false) {
  const error = job.error ? `<div class="job-log-error">${esc(job.error)}</div>` : "";
  actions += ` <a href="${esc(callsHref("job_id", job.id))}">查看调用</a>`;
  const controls = actions ? `<div class="job-log-actions">${actions}</div>` : "";
  const content = expandable && error
    ? `<details data-attempt="${esc(job.id)}"><summary>${esc(message)}</summary>${error}${controls}</details>`
    : esc(message) + error;
  return `<li class="job-log-row"><time datetime="${esc(job.created_at)}">${date(job.created_at)}</time>
    ${badge(job.status)}<div class="job-log-message">${content}</div>${expandable && error ? "" : controls}</li>`;
}
const empty = (title, body, symbol = "video") =>
  `<div class="empty">${icon(symbol)}<h3>${esc(title)}</h3><p>${esc(body)}</p></div>`;
const state = {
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
let noticeTimer;
function notice(text, error = false) {
  clearTimeout(noticeTimer);
  const dialogs = document.querySelectorAll("dialog:modal");
  const host = dialogs[dialogs.length - 1] || document.body;
  if (noticeBox.parentElement !== host) host.append(noticeBox);
  noticeBox.hidden = false;
  noticeBox.classList.toggle("error", error);
  noticeBox.textContent = text;
  noticeTimer = setTimeout(() => {
    noticeBox.hidden = true;
    noticeBox.textContent = "";
  }, error ? 7000 : 4000);
}
const workspaceChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("vr-workspace") : null;
const notifyWorkspace = path => workspaceChannel?.postMessage(path);

// Browser locks cover preparation/upload time before a server job exists.
const taskLockPrefix = "videoreplicator:";
let browserTasks = new Set();
let lockRead = 0;
async function syncBrowserTasks() {
  if (!navigator.locks) return;
  const read = ++lockRead;
  const locks = await navigator.locks.query();
  if (read !== lockRead) return;
  browserTasks = new Set(locks.held.filter(lock => lock.name.startsWith(taskLockPrefix))
    .map(lock => lock.name.slice(taskLockPrefix.length)));
  document.dispatchEvent(new Event("vr-task-state"));
}
async function withBrowserTask(key, fn) {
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

async function api(path, options = {}) {
  const r = await fetch("/api" + path, {
    ...options,
    headers: { "X-VideoReplicator": "1", ...options.headers },
  });
  let body;
  try {
    body = await r.json();
  } catch {
    throw new Error("服务返回了无法读取的结果，请检查本地服务。");
  }
  if (!r.ok) {
    const error = new Error(
      typeof body.detail === "string"
        ? body.detail
        : JSON.stringify(body.detail),
    );
    error.status = r.status;
    error.callTrace = r.headers.get("X-Call-Trace");
    throw error;
  }
  if (options.method && options.method !== "GET") notifyWorkspace(path);
  return body;
}
const post = (path, body = {}) =>
  api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
async function action(button, fn) {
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
function source(mode) {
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
function choose(file) {
  if (!file) return;
  state.file = file;
  $("file-title").textContent = file.name;
  $("file-hint").textContent =
    `${(file.size / 1048576).toFixed(1)} MB · 点击可更换文件`;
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
function thumbnail(v) {
  return `<button class="thumbnail" data-preview="${esc(v.id)}" aria-label="预览 ${esc(v.name)}"><img src="/api/videos/${esc(v.id)}/cover" alt="" loading="lazy"><span class="play">${icon("eye")}</span></button>`;
}
function videoActions(v) {
  return `<div class="row-actions"><a class="secondary" href="#video/${esc(v.id)}">${v.analysis_status === "succeeded" ? "查看分析" : v.round_count ? "查看进度" : "开始分析"}${icon("arrow")}</a><button class="icon-button danger" data-delete-video="${esc(v.id)}" aria-label="删除 ${esc(v.name)}" title="删除视频" ${v.busy ? "disabled" : ""}>${icon("trash")}</button></div>`;
}
function setImportExpanded(open) {
  $("toggle-import").setAttribute("aria-expanded", String(open));
  $("toggle-import").querySelector("span").textContent = open ? "收起导入" : "添加视频";
}
$("toggle-import").onclick = () => setImportExpanded($("toggle-import").getAttribute("aria-expanded") !== "true");
function renderLibrary() {
  const data = state.library;
  $("video-count").textContent = data.total;
  const items = data.items;
  $("library-view").classList.toggle("has-videos", items.length > 0);
  $("videos").className = items.length
    ? state.layout === "grid"
      ? "video-grid"
      : "video-list"
    : "";
  $("videos").innerHTML = !items.length
    ? empty(
        "还没有参考视频",
        "从上方选择文件或粘贴链接，点击“导入视频”保存第一段视频。",
      )
    : state.layout === "grid"
      ? items
          .map(
            (v) =>
              `<article class="video-card">${thumbnail(v)}<div class="card-body"><div class="card-head">${badge(v.analysis_status)}<span class="muted">${time(v.duration)}</span></div><a class="video-name" href="#video/${esc(v.id)}">${esc(v.name)}</a><p class="video-sub">${v.source === "local" ? "本地上传" : "链接导入"} · ${date(v.created_at)}</p>${videoActions(v)}</div></article>`,
          )
          .join("")
      : `<div class="list-head"><span>视频</span><span>添加时间</span><span>分析状态</span><span></span></div>` +
        items
          .map(
            (v) =>
              `<article class="video-row"><div class="video-main">${thumbnail(v)}<div><a class="video-name" href="#video/${esc(v.id)}">${esc(v.name)}</a><div class="video-sub">${time(v.duration)} · ${(v.size / 1048576).toFixed(1)} MB · ${v.source === "local" ? "本地上传" : "链接导入"}</div></div></div><div class="video-time">${date(v.created_at)}<div>${v.round_count} 轮分析</div></div>${badge(v.analysis_status)}${videoActions(v)}</article>`,
          )
          .join("");
  $("page-info").textContent =
    `共 ${data.total} 个视频 · 每页 ${data.page_size} 个`;
  $("page-number").textContent = `${data.page} / ${data.pages}`;
  $("prev-page").disabled = data.page <= 1;
  $("next-page").disabled = data.page >= data.pages;
  delegateClicks($("videos"), {
    "[data-preview]": (b) => {
      const v = items.find((x) => x.id === b.dataset.preview);
      showVideoPreview(v.name, "/api/videos/" + v.id + "/preview");
    },
    "[data-delete-video]": (b) => {
      const v = items.find((x) => x.id === b.dataset.deleteVideo);
      confirmDelete(
        "删除视频",
        `将删除“${v.name}”及程序保存的视频副本、预览、全部分析轮次和关联的故事、公共资产和分镜。最初选择的源文件不受影响。此操作不可撤销。`,
        async () => {
          const r = await api("/videos/" + v.id, { method: "DELETE" });
          await refreshLibrary();
          return r;
        },
      );
    },
  });
}
async function refreshLibrary() {
  const request = state.libraryRequest = (state.libraryRequest || 0) + 1;
  const version = state.version;
  let data;
  try {
    data = await api("/videos?page=" + state.page);
  } catch (error) {
    if (request !== state.libraryRequest || version !== state.version) return;
    if (!state.library) {
      $("videos").innerHTML = empty("无法读取视频库", error.message + " 请点击“刷新视频库”重试。", "refresh");
      return;
    }
    throw error;
  }
  if (request !== state.libraryRequest || version !== state.version) return;
  state.library = data;
  state.page = data.page;
  renderLibrary();
}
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
async function route() {
  const generation = ++state.version;
  const hash = location.hash.slice(1);
  const videoId = hash.startsWith("video/")
    ? hash.slice(6).split("?")[0]
    : null;
  const leavingDetail = state.view === "detail";
  const previousView = state.view;
  state.view = videoId ? "detail" : hash === "mv" || hash.startsWith("mv/") ? "mv" : (hash === "calls" || hash.startsWith("calls?")) ? "calls" : "library";
  if (state.view !== previousView && !noticeBox.classList.contains("error")) {
    clearTimeout(noticeTimer);
    noticeBox.hidden = true;
    noticeBox.textContent = "";
  }
  const titles = { library: "视频库", mv: "MV 制作", detail: "视频分析", calls: "模型调用记录" };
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
  const activeSection = state.view === "detail" ? "library" : state.view;
  for (const link of document.querySelectorAll(".nav-link")) {
    const active = link.hash === "#" + activeSection;
    link.classList.toggle("active", active);
    link.setAttribute("aria-current", active ? (state.view === "detail" ? "location" : "page") : "false");
  }
  if (state.view !== "mv" && previousView === "mv") {
    $("mv-view").querySelectorAll("audio, video").forEach(media => media.pause());
  }
  if (state.view !== "detail") $("detail-preview").pause();
  try {
    if (leavingDetail && typeof setRewriteAnalysis === "function") setRewriteAnalysis(null);
    if (state.view === "library") await refreshLibrary();
    else if (state.view === "mv") await window.openMVView(hash);
    else if (state.view === "calls") {
      const params = new URLSearchParams(hash.split("?")[1]);
      const scope = ["job_id", "round_id", "mv_record_id"].find(key => params.has(key)) || "job_id";
      $("call-scope").value = scope;
      $("call-owner").value = params.get(scope) || "";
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
      $("detail-title").textContent = video.name;
      $("detail-meta").textContent =
        `${time(video.duration)} · ${video.width} × ${video.height} · ${date(video.created_at)}`;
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
  if (selected) $("round-select").value = selected.id;
  updateOverviewLabel();
  await selectRound(selected?.id);
}
$("round-select").onchange = () => {
  const id = $("round-select").value;
  state.round = { id };
  setRewriteAnalysis(null);
  action(null, () => selectRound(id));
};
async function selectRound(id) {
  if (!id) {
    state.round = null;
    setRewriteAnalysis(null);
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
  setRewriteAnalysis(r.status === "succeeded" ? r.analysis : null);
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
    renderAnalysis(r.analysis);
  }
  if (state.detailTab === "calls") await refreshRoundCalls();
}
const stamp = (v) =>
  `${Math.floor(v / 60)}:${(v % 60).toFixed(2).padStart(5, "0")}`;
function analysisShot(shot, index) {
  const visibleText = shot.visible_text ? `<dt>画面文字</dt><dd>${esc(shot.visible_text)}</dd>` : "";
  return `<article class="shot-row">
    <div><span class="shot-number">镜头 ${String(index + 1).padStart(2, "0")}</span><button class="text-button" data-seek="${shot.start}">${stamp(shot.start)}–${stamp(shot.end)}</button></div>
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
    setRewriteAnalysis(null);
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
    <button class="text-button" data-jump="analysis-start">返回视频概述</button>
    <p class="muted timing-note">${esc(r.timing_note)}</p>
    ${uncertainties ? `<aside class="uncertainties"><h3>分析不确定项</h3><ul>${uncertainties}</ul></aside>` : ""}`;
  delegateClicks($("analysis-result"), {
    "#use-analysis": () => {
      detailTab("storyboard");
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
$("new-round").onclick = () =>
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
function detailTab(tab) {
  $("detail-view").classList.toggle("compact-overview", tab !== "result");
  updateOverviewLabel();
  if (state.detailTab === "storyboard" && tab !== "storyboard") leaveAssetPage();
  state.detailTab = tab;
  saveStoryLocation();
  document.title =
    (tab === "storyboard"
      ? "改写故事"
      : tab === "calls"
        ? "本轮调用"
        : "视频分析") + " · VideoReplicator";
  $("analysis-result").hidden = tab !== "result";
  $("round-calls").hidden = tab !== "calls";
  $("storyboard-panel").hidden = tab !== "storyboard";
  $("tab-result").setAttribute("aria-pressed", tab === "result");
  $("tab-storyboard").setAttribute("aria-pressed", tab === "storyboard");
  $("tab-round-calls").setAttribute("aria-pressed", tab === "calls");
  if (tab === "calls") action(null, refreshRoundCalls);
  if (tab === "storyboard") action(null, refreshStoryboards);
}
$("tab-result").onclick = () => detailTab("result");
$("tab-round-calls").onclick = () => detailTab("calls");
$("tab-storyboard").onclick = () => detailTab("storyboard");
const videoStages = {submit:"提交", poll:"轮询", download:"下载", cancel:"取消生成"};
function renderCalls(target, data, filtered = false) {
  const signature = JSON.stringify([filtered, data.items]);
  if (target.dataset.signature === signature) return;
  target.dataset.signature = signature;
  target.innerHTML = !data.items.length
    ? empty(
        filtered ? "当前条件下没有调用记录" : "还没有调用记录",
        filtered ? "调整筛选条件，或清除筛选查看全部记录。" : "开始分析后，可以在这里查看每次请求的状态、耗时和返回结果。",
        "clock",
      )
    : `<div class="table-wrap"><table class="call-table"><thead><tr><th>阶段 / 模型</th><th>开始时间</th><th>状态</th><th>耗时</th><th>Token 用量</th><th></th></tr></thead><tbody>${data.items.map((c) => `<tr><td><div class="call-model">${roles[c.role] || esc(c.role)}</div>${c.source ? `<a class="call-source" href="#video/${esc(c.source.id)}">${esc(c.source.name)}</a>` : ""}<div class="call-secondary">${esc(c.model)} · ${esc(videoStages[c.tag] || c.tag || "请求")}${c.poll_count > 1 ? " · 共 " + c.poll_count + " 次轮询" : " · 第 " + c.attempt + " 次请求"}</div></td><td><span class="call-mobile-label">开始时间</span>${date(c.started_at)}</td><td>${badge(c.status)}${c.http_status >= 400 ? `<div class="call-secondary">HTTP ${c.http_status}</div>` : ""}</td><td><span class="call-mobile-label">耗时</span>${c.elapsed_seconds == null ? "—" : c.elapsed_seconds.toFixed(1) + "s"}</td><td><span class="call-mobile-label">Token</span>${c.usage?.total_tokens ?? "—"}</td><td><button class="icon-button" data-call="${esc(c.id)}" data-job="${esc(c.job_id)}" aria-label="查看${esc(roles[c.role] || c.role)}调用详情" title="查看调用详情">${icon("eye")}</button></td></tr>`).join("")}</tbody></table></div>`;
  delegateClicks(target, {
    "[data-call]": (b) =>
      action(b, async () => {
        const c = await api(
          "/jobs/" + b.dataset.job + "/calls/" + b.dataset.call,
        );
        $("call-title").textContent = `${roles[c.role] || c.role} · ${c.model}`;
        $("call-content").innerHTML =
          `<div class="call-meta"><span>开始时间：${esc(date(c.started_at, true))}</span><span>状态：${badge(c.status)}</span><span>耗时：${c.elapsed_seconds ?? "—"} 秒</span><span>HTTP：${c.http_status ?? "—"}</span></div><p class="muted">${esc(c.url)}</p>${c.error ? '<p class="error">' + esc(c.error) + "</p>" : ""}<details open><summary>请求参数与提示词（媒体编码已省略）</summary><pre>${esc(JSON.stringify(c.request, null, 2))}</pre></details><details><summary>原始响应</summary><pre>${esc(JSON.stringify(c.response, null, 2))}</pre></details><details><summary>用量信息</summary><pre>${esc(JSON.stringify(c.usage, null, 2))}</pre></details>`;
        $("call-dialog").showModal();
      }),
  });
}
const callSources = new Map();
let callsSequence = 0;
$("call-filter").onsubmit = event => {
  event.preventDefault();
  const params = new URLSearchParams();
  const owner = $("call-owner").value.trim();
  if (owner) params.set($("call-scope").value, owner);
  if ($("call-status").value) params.set("status", $("call-status").value);
  location.hash = "calls" + (params.size ? "?" + params : "");
};
$("call-expand-polls").onchange = () => { state.callPage = 1; return action(null, refreshCalls); };
async function refreshCalls(background = false) {
  const sequence = ++callsSequence;
  const hash = location.hash;
  const params = new URLSearchParams(hash.split("?")[1]);
  params.set("page", state.callPage);
  params.set("fold_polls", !$("call-expand-polls").checked);
  const feedback = $("calls-feedback");
  if (!background) {
    feedback.classList.remove("is-error");
    feedback.textContent = "正在读取调用记录…";
    feedback.hidden = false;
    $("all-calls").hidden = true;
    $("clear-call-filter").hidden = true;
    $("call-info").parentElement.hidden = true;
  }
  let data;
  try {
    data = await api("/calls?" + params);
  } catch (error) {
    if (sequence !== callsSequence || location.hash !== hash) return;
    const message = "无法更新调用记录。可点击「刷新调用记录」重试。" + error.message;
    if (feedback.textContent !== message) feedback.textContent = message;
    feedback.classList.add("is-error");
    feedback.hidden = false;
    return;
  }
  for (const call of data.items) {
    if (call.job_id.startsWith("mvtrace_")) continue;
    if (callSources.has(call.job_id)) {
      call.source = callSources.get(call.job_id);
      continue;
    }
    try {
      const job = await api("/jobs/" + call.job_id);
      const analysis = job.request.analysis_id
        ? await api("/records/" + job.request.analysis_id)
        : null;
      const videoId = job.request.video_id || analysis?.parent_id;
      if (videoId) {
        const video = await api("/records/" + videoId);
        call.source = { id: videoId, name: video.name };
      }
      callSources.set(call.job_id, call.source || null);
    } catch {
      /* A removed source must not hide its call log. */
    }
  }
  if (sequence !== callsSequence || location.hash !== hash) return;
  feedback.hidden = true;
  $("all-calls").hidden = false;
  $("call-info").parentElement.hidden = false;
  state.callPage = data.page;
  const filtered = ["status", "job_id", "round_id", "mv_record_id"].some(key => params.has(key));
  renderCalls($("all-calls"), data, filtered);
  $("clear-call-filter").hidden = !filtered || !!data.items.length;
  $("call-info").textContent = `共 ${data.total} 次调用` + (data.visible_total < data.total ? ` · 折叠后 ${data.visible_total} 条` : "");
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
let deletion = null;
function confirmDelete(title, description, fn, confirmLabel = "确认删除", dismissLabel = "取消") {
  deletion = fn;
  $("confirm-delete").textContent = confirmLabel;
  $("cancel-delete").textContent = dismissLabel;
  $("confirm-title").textContent = title;
  $("confirm-description").textContent = description;
  $("confirm-error").textContent = "";
  $("confirm-dialog").showModal();
  $("cancel-delete").focus();
}
$("cancel-delete").onclick = () => $("confirm-dialog").close();
$("confirm-delete").onclick = async () => {
  $("confirm-delete").disabled = true;
  try {
    const r = await deletion();
    $("confirm-dialog").close();
    notice(
      r.cleanup_pending
        ? "记录已删除，部分暂存文件被占用，需稍后清理。"
        : r.message || "已删除记录及关联文件。",
    );
  } catch (e) {
    $("confirm-error").textContent = e.message;
  } finally {
    $("confirm-delete").disabled = false;
  }
};
$("close-call").onclick = () => $("call-dialog").close();
function formatClipTime(value) {
  const centiseconds = Math.max(0, Math.round(Number(value) * 100));
  const minutes = Math.floor(centiseconds / 6000);
  const seconds = Math.floor(centiseconds / 100) % 60;
  const fraction = centiseconds % 100;
  const suffix = fraction ? "." + String(fraction).padStart(2, "0").replace(/0$/, "") : "";
  return String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0") + suffix;
}
function trackTime(seconds) {
  return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}
const mediaVolumeKey = "vr-media-volume";
let mediaVolume = {level:1, muted:false};
try {
  const saved = JSON.parse(localStorage.getItem(mediaVolumeKey));
  if (Number.isFinite(saved?.level) && saved.level > 0 && saved.level <= 1 && typeof saved.muted === "boolean")
    mediaVolume = saved;
} catch {}

function applyMediaVolume(track) {
  track.volume = mediaVolume.level;
  track.muted = mediaVolume.muted;
}

function saveMediaVolume(level, muted) {
  mediaVolume = {level, muted};
  try { localStorage.setItem(mediaVolumeKey, JSON.stringify(mediaVolume)); } catch {}
  document.querySelectorAll("[data-managed-volume]").forEach(track => {
    if (!track.hidden) applyMediaVolume(track);
  });
}

function attachTrackControls(media, start = 0, stop = Infinity) {
  const controls = $("mv-track-template").content.firstElementChild.cloneNode(true);
  const playTrack = controls.querySelector("[data-track-play]");
  const seekTrack = controls.querySelector("[data-track-seek]");
  const muteTrack = controls.querySelector("[data-track-mute]");
  const volumePanel = controls.querySelector(".track-volume-panel");
  const volumeSlider = controls.querySelector("[data-track-volume]");
  const volumeValue = controls.querySelector("[data-volume-value]");
  muteTrack.popoverTargetElement = volumePanel;
  muteTrack.popoverTargetAction = "show";
  let hideTimer;
  function showVolume() {
    clearTimeout(hideTimer);
    volumePanel.showPopover({source:muteTrack});
  }
  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!volumeSlider.matches(":focus-visible") && !muteTrack.matches(":focus-visible"))
        volumePanel.hidePopover();
    }, 180);
  }
  for (const element of [muteTrack, volumePanel]) {
    element.addEventListener("pointerenter", event => {
      if (event.pointerType === "mouse") showVolume();
    });
    element.addEventListener("pointerleave", event => {
      if (event.pointerType === "mouse") scheduleHide();
    });
    element.addEventListener("focusout", scheduleHide);
  }
  muteTrack.addEventListener("focus", () => { if (muteTrack.matches(":focus-visible")) showVolume(); });
  const timeLabel = controls.querySelector("[data-track-time]");
  seekTrack.min = start;
  const stage = media.closest(".video-player");
  const tracks = stage ? Array.from(stage.querySelectorAll("video")) : [media];
  const activeTrack = () => tracks.find(track => !track.hidden) || media;
  tracks.at(-1).after(controls);
  if (stage) {
    seekTrack.setAttribute("aria-label", "视频播放进度");
    const fullscreen = controls.querySelector("[data-fullscreen]");
    fullscreen.hidden = !stage.requestFullscreen;
    fullscreen.onclick = async () => {
      try {
        if (document.fullscreenElement === stage) await document.exitFullscreen();
        else await stage.requestFullscreen();
      } catch { notice("当前窗口无法切换全屏。", true); }
    };
    stage.addEventListener("fullscreenchange", () => {
      const label = document.fullscreenElement === stage ? "退出全屏" : "全屏";
      fullscreen.setAttribute("aria-label", label);
      fullscreen.title = label;
    });
  }
  function syncTrack() {
    const track = activeTrack();
    const duration = Number.isFinite(track.duration) ? track.duration : 0;
    const end = Math.min(duration, stop);
    const ready = end > start && !track.error;
    const now = Math.min(end, Math.max(start, track.currentTime));
    seekTrack.disabled = !ready;
    playTrack.disabled = stage ? !!track.error : !ready;
    seekTrack.max = end;
    seekTrack.value = now;
    const time = Number.isFinite(stop)
      ? formatClipTime(Math.round(now * 10) / 10) + " / " + formatClipTime(end)
      : trackTime(now) + " / " + trackTime(end);
    timeLabel.textContent = time;
    seekTrack.setAttribute("aria-valuetext", time);
    const label = (track.paused ? "播放" : "暂停") + (stage ? "视频" : "歌曲");
    playTrack.setAttribute("aria-label", label);
    playTrack.title = label;
    playTrack.querySelector("path").setAttribute("d", track.paused ? "M7 4v16l13-8z" : "M6 4h4v16H6zm8 0h4v16h-4z");
    const level = track.muted ? 0 : Math.round(track.volume * 100);
    volumeSlider.value = level;
    volumeValue.textContent = level;
    volumeSlider.setAttribute("aria-valuetext", level + "%");
    muteTrack.setAttribute("aria-pressed", String(track.muted));
  }
  for (const track of tracks) {
    track.dataset.managedVolume = "";
    applyMediaVolume(track);
    for (const event of ["emptied", "durationchange", "timeupdate", "play", "pause", "ended", "volumechange", "error"])
      track.addEventListener(event, syncTrack);
  }
  playTrack.onclick = async () => {
    const track = activeTrack();
    if (!track.paused) return track.pause();
    if (track.currentTime >= Math.min(track.duration, stop)) track.currentTime = start;
    try { await track.play(); }
    catch (error) { if (error.name !== "AbortError") notice(stage ? "无法播放这段视频。" : "无法播放这首歌曲，请重新选择。", true); }
  };
  seekTrack.oninput = () => { activeTrack().currentTime = Number(seekTrack.value); };
  volumeSlider.oninput = () => {
    const track = activeTrack();
    const level = Number(volumeSlider.value);
    saveMediaVolume(level > 0 ? level / 100 : track.volume, level === 0);
    syncTrack();
  };
  muteTrack.onclick = () => saveMediaVolume(mediaVolume.level, !activeTrack().muted);
  syncTrack();
}
attachTrackControls($("modal-video"));
attachTrackControls($("detail-preview"));
$("close-preview").onclick = () => $("preview-dialog").close();
function showVideoPreview(title, url) {
  $("preview-title").textContent = title;
  $("modal-video").src = url;
  $("preview-dialog").showModal();
}
$("junction-loop").onchange = event => {
  const video = $("junction-video");
  video.loop = event.target.checked;
  if (video.loop && video.ended) video.play().catch(() => {});
};
function showClipSequence(ids, start, title = "分镜", histories = [], storageKey = "") {
  if (!ids[start]) return;
  const gap = ids.findIndex((id, i) => i >= start && !id);
  const limit = gap < 0 ? ids.length - 1 : gap - 1;
  if (storageKey) {
    for (let i = start; i <= limit; i++) {
      const key = storageKey + ":" + i;
      try {
        const saved = localStorage.getItem(key);
        if (Array.from(histories[i]?.options || []).some(option => option.value === saved)) ids[i] = saved;
        else localStorage.setItem(key, ids[i]);
      } catch {}
    }
  }
  let end = limit;
  let current = start;
  let player = $("modal-video");
  let buffer = $("sequence-buffer");
  let pending = null;
  const download = $("sequence-download");
  const exportStatus = $("sequence-export-status");
  let exporting = false;
  const exportKey = () => "export:" + ids.slice(start, end + 1).join(",");
  const session = new AbortController();
  const events = {signal: session.signal};
  $("preview-dialog").addEventListener("close", () => session.abort(), {once:true});
  download.hidden = false;
  download.disabled = false;
  exportStatus.textContent = "";
  const strip = $("sequence-strip");
  const range = $("sequence-end");
  range.replaceChildren(...ids.slice(start, limit + 1).map((_, offset) =>
    new Option("分镜 " + (start + offset + 1), start + offset)));
  range.value = String(end);
  const optionsDialog = $("sequence-options-dialog");
  const compact = matchMedia("(max-width: 600px)");
  const rangeLabel = range.closest("label");
  const optionsButton = $("sequence-options");
  function placeOptions() {
    $(compact.matches ? "sequence-mobile-range" : "sequence-range-slot").append(rangeLabel);
    optionsButton.textContent = compact.matches ? "连看选项" : "预览接点…";
    optionsButton.hidden = !compact.matches && end <= start;
    $("sequence-options-title").textContent = compact.matches ? "连看选项" : "预览接点";
  }
  placeOptions();
  compact.addEventListener("change", placeOptions, events);
  optionsButton.onclick = () => {
    if (current < end) pairs.value = String(current);
    optionsDialog.showModal();
  };
  $("sequence-prev").onclick = () => { if (current > start) play(current - 1); };
  $("sequence-next").onclick = () => { if (current < end) play(current + 1); };
  const pagePrev = $("sequence-page-prev"), pageNext = $("sequence-page-next");
  function updatePaging() {
    pagePrev.disabled = strip.scrollLeft < 1;
    pageNext.disabled = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
  }
  pagePrev.onclick = () => strip.scrollBy({left:-strip.clientWidth});
  pageNext.onclick = () => strip.scrollBy({left:strip.clientWidth});
  strip.addEventListener("scroll", updatePaging, events);
  const observer = new ResizeObserver(updatePaging);
  observer.observe(strip);
  session.signal.addEventListener("abort", () => observer.disconnect(), {once:true});
  let visibleIndex = -1;
  const pairs = $("junction-pair");
  function updatePairs() {
    const previous = Number(pairs.value);
    pairs.replaceChildren(...ids.slice(start, end).map((_, offset) =>
      new Option(`分镜 ${start + offset + 1} → ${start + offset + 2}`, start + offset)));
    pairs.value = String(Math.min(Math.max(previous, start), end - 1));
    $("junction-controls").hidden = end <= start;
  }
  pairs.replaceChildren();
  updatePairs();
  $("junction-preview").onclick = async () => {
    const i = Number(pairs.value);
    const dialog = $("junction-dialog"), video = $("junction-video"), status = $("junction-status");
    video.loop = $("junction-loop").checked;
    const controller = new AbortController();
    let objectUrl;
    pending = null;
    player.pause();
    $("junction-title").textContent = "接点预览 · " + pairs.selectedOptions[0].text;
    status.textContent = "正在准备接点视频…";
    video.hidden = true;
    dialog.addEventListener("close", () => {
      controller.abort();
      video.pause();
      video.removeAttribute("src");
      video.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }, {once:true});
    if (optionsDialog.open) optionsDialog.close();
    dialog.showModal();
    try {
      const response = await fetch("/api/videos/junction-preview", {method:"POST", signal:controller.signal,
        headers:{"Content-Type":"application/json", "X-VideoReplicator":"1"}, body:JSON.stringify(ids.slice(i, i+2))});
      if (!response.ok) throw Error((await response.json()).detail || "接点预览失败");
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      status.textContent = "切点实际换帧间隔 " + Number(response.headers.get("X-Junction-Gap-Ms")).toFixed(2) + " 毫秒";
      objectUrl = URL.createObjectURL(blob);
      video.src = objectUrl;
      video.hidden = false;
      await video.play().catch(() => {});
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error.message;
    }
  };
  $("sequence-limit").textContent = gap < 0 ? "" : "分镜 " + (gap + 1) + " 尚无成片，连看到上一镜结束。";
  document.addEventListener("vr-task-state", update, events);
  void syncBrowserTasks();
  range.onchange = () => {
    end = Number(range.value);
    placeOptions();
    updatePairs();
    if (current > end) play(end);
    else if (pending !== null || player.ended) advance();
    else { update(); prepareNext(); }
  };
  const replay = $("sequence-replay");
  const url = i => "/api/jobs/" + encodeURIComponent(ids[i]) + "/video?preview=true";
  function update() {
    $("preview-title").textContent = "分镜连看";
    $("sequence-status").textContent = "分镜 " + (current + 1) + " / " + ids.length + (player.ended && current === end ? " · 播放完毕" : "");
    $("sequence-prev").disabled = current <= start;
    $("sequence-next").disabled = current >= end;
    strip.querySelectorAll("button").forEach((button, offset) => {
      const index = start + offset;
      button.setAttribute("aria-pressed", String(index === current));
      button.toggleAttribute("data-current", index === current);
      button.disabled = index > end;
      const picker = button.parentElement.querySelector("select");
      if (picker) picker.disabled = button.disabled;
    });
    if (visibleIndex !== current) {
      visibleIndex = current;
      const cell = strip.children[current - start].getBoundingClientRect();
      const view = strip.getBoundingClientRect();
      if (cell.right > view.right) strip.scrollLeft += cell.right - view.right + 4;
      else if (cell.left < view.left) strip.scrollLeft -= view.left - cell.left + 4;
    }
    updatePaging();
    replay.hidden = !(player.ended && current === end);
    replay.textContent = "重播 " + (start + 1) + (end > start ? "–" + (end + 1) : "");
    download.disabled = exporting || browserTasks.has(exportKey());
    if (download.disabled) download.textContent = "正在合并片段…";
    else download.textContent = "下载分镜 " + (start + 1) + (end > start ? "–" + (end + 1) : "");
  }
  function prepareNext() {
    if (current < end && (buffer.getAttribute("src") !== url(current + 1) || buffer.ended || buffer.error)) {
      buffer.muted = true;
      buffer.preload = "auto";
      buffer.src = url(current + 1);
    }
  }
  function resumePlayback() {
    const index = current;
    player.play().catch(error => {
      if (!session.signal.aborted && error.name === "NotAllowedError" && current === index)
        $("sequence-status").textContent = "点击播放器开始播放片段 " + (index + 1);
    });
  }
  function advance() {
    if ($("junction-dialog").open) return;
    if (current >= end) { pending = null; update(); return; }
    prepareNext();
    if (buffer.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      pending = current + 1;
      $("sequence-status").textContent = "正在加载片段 " + (pending + 1);
      if (buffer.error) showLoadError(pending);
      return;
    }
    pending = null;
    const previous = player;
    player = buffer;
    buffer = previous;
    player.volume = previous.volume;
    player.muted = previous.muted;
    player.playbackRate = previous.playbackRate;
    previous.pause();
    previous.hidden = true;
    player.hidden = false;
    current++;
    update();
    resumePlayback();
    prepareNext();
  }
  function play(index) {
    pending = null;
    current = index;
    player.src = url(index);
    update();
    resumePlayback();
    prepareNext();
  }
  function showLoadError(index) {
    $("sequence-status").textContent = "片段 " + (index + 1) + " 加载失败";
    replay.hidden = false;
  }
  for (const video of [player, buffer]) {
    video.addEventListener("ended", () => { if (video === player) advance(); }, events);
    video.addEventListener("loadeddata", () => { if (video === buffer && pending !== null) advance(); }, events);
    video.addEventListener("play", () => {
      if (video === player) { pending = null; update(); }
    }, events);
    video.addEventListener("error", () => {
      if (video === player || pending !== null) showLoadError(video === player ? current : pending);
    }, events);
  }
  for (let i = start; i <= (gap < 0 ? limit : gap); i++) {
    const button = document.createElement("button");
    button.className = "secondary";
    button.disabled = i > limit;
    button.textContent = "分镜 " + (i + 1) + (button.disabled ? " · 待生成" : "");
    if (!button.disabled) {
      const frame = document.createElement("video");
      frame.muted = true;
      frame.playsInline = true;
      frame.preload = "metadata";
      frame.setAttribute("aria-hidden", "true");
      frame.src = url(i) + "#t=0.01";
      button.prepend(frame);
      button.setAttribute("aria-label", "播放分镜 " + (i + 1));
      button.onclick = () => play(i);
    }
    const cell = document.createElement("div");
    cell.append(button);
    const history = histories[i];
    if (history?.options.length > 1) {
      const picker = document.createElement("select");
      picker.setAttribute("aria-label", "分镜 " + (i + 1) + " 的成片版本");
      for (const option of history.options) picker.add(new Option(option.text, option.value));
      picker.value = ids[i];
      const badge = document.createElement("label");
      badge.className = "sequence-take";
      const caption = document.createElement("span");
      const takeLabel = () => { caption.textContent = (picker.selectedOptions[0].text.match(/V\d+/)?.[0] || "版本") + " ▾"; };
      takeLabel();
      badge.append(caption, picker);
      picker.onchange = () => {
        takeLabel();
        ids[i] = picker.value;
        if (storageKey) {
          try { localStorage.setItem(storageKey + ":" + i, ids[i]); } catch {}
        }
        button.querySelector("video").src = url(i) + "#t=0.01";
        if (i === current) play(i);
        else { prepareNext(); update(); }
      };
      cell.append(badge);
    }
    strip.append(cell);
  }
  replay.onclick = () => play(start);
  download.onclick = async () => {
    const selected = ids.slice(start, end + 1);
    const link = document.createElement("a");
    const number = i => String(i + 1).padStart(2, "0");
    link.download = title + "_片段" + number(start) + (end > start ? "-" + number(end) : "") + ".mp4";
    if (selected.length === 1) {
      link.href = url(start).split("?")[0];
      link.click();
      return;
    }
    exporting = download.disabled = true;
    download.textContent = "正在合并 " + selected.length + " 个片段…";
    exportStatus.textContent = "";
    try {
      const blob = await withBrowserTask(exportKey(), async () => {
        const response = await fetch("/api/videos/export-sequence", {
          method:"POST", headers:{"Content-Type":"application/json", "X-VideoReplicator":"1"},
          body:JSON.stringify(selected)
        });
        if (!response.ok) throw Error((await response.json()).detail || "导出失败");
        return response.blob();
      });
      link.href = URL.createObjectURL(blob);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    } catch (error) {
      if (!session.signal.aborted) exportStatus.textContent = "导出失败，可重试。 " + error.message;
      else notice("导出失败：" + error.message, true);
    } finally {
      exporting = false;
      if (!session.signal.aborted) update();
    }
  };
  $("sequence-controls").hidden = false;
  $("preview-dialog").showModal();
  play(start);
}
$("preview-dialog").addEventListener("close", () => {
  $("sequence-controls").hidden = true;
  $("sequence-download").hidden = true;
  $("sequence-download").onclick = null;
  $("sequence-replay").onclick = null;
  $("sequence-end").onchange = null;
  $("sequence-strip").replaceChildren();
  for (const video of [$("modal-video"), $("sequence-buffer")]) {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.hidden = video.id === "sequence-buffer";
    applyMediaVolume(video);
  }
});
let polling = false;
let pollTimer;
let pendingRefresh = false;
function refreshWorkspace(path) {
  if (path === "locks") { void syncBrowserTasks(); return; }
  if (state.view === "mv" && (!path || path.startsWith("/mv/"))) {
    document.dispatchEvent(new CustomEvent("vr-mv-refresh", {detail:path}));
    return;
  }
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
async function poll() {
  if (polling) return;
  clearTimeout(pollTimer);
  pendingRefresh = false;
  polling = true;
  try {
    await updateImport();
    if (state.view === "detail" && !$("detail-view").hidden) {
      await refreshRounds();
      if (state.detailTab === "storyboard") {
        await refreshStoryboards();
        if ($("rewrite-call-details").open) await refreshRewriteCalls();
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
  } catch (e) {
    notice(e.message, true);
  } finally {
    polling = false;
    pollTimer = setTimeout(poll, pendingRefresh ? 0 : 2000);
  }
}
async function init() {
  source("file");
  setLayout(state.layout);
  try {
    const status = await api("/status");
    state.limit = status.limits.max_upload_mb;
    state.clipSeconds = status.limits.clip_seconds;
    state.maxDuration = status.limits.max_duration_seconds;
    $("file-hint").textContent =
      `MP4、MOV、WebM 等格式 · 最大 ${state.limit} MB`;
  } catch (e) {
    notice(e.message, true);
  }
  await route();
  await action(null, restoreImport);
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, 2000);
  void syncBrowserTasks();
}
window.addEventListener("DOMContentLoaded", init, { once: true });
