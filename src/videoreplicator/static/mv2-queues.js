import {$, clock, shotNumber} from "./ui.js";
import {api} from "./http.js";
import {badge, confirmDelete} from "./app.js";
import {readBatchProgress} from "./mv-batch.js";
import {cutName} from "./mv2-forms.js";
// Queue badges belong to the project page, under its head on every step. workingVersion is the
// current line's shot list; a badge for another one asks before opening it, because opening a shot
// list makes it the current line.
export function mountQueues(nav, project, workingVersion, {url, current, reload, step, refsRoute, referenceBatch, onQueue}) {
  const element = document.createElement("div");
  element.className = "studio-queues v2-tools";
  nav.after(element);
  const path = "/mv/records/mv2_" + project.id;
  const timers = new Map();
  const pending = new Map();
  const controller = new AbortController();
  const request = {signal: controller.signal};

  function show(version, data) {
    if (!current()) return;
    onQueue?.(version, data);
    pending.delete(version);
    clearTimeout(timers.get(version));
    timers.delete(version);
    let link = element.querySelector(`[data-queue="${version}"]`);
    if (!data.run || data.state === "done") {
      link?.remove();
      return;
    }
    if (!link) {
      link = document.createElement("a");
      link.dataset.queue = version;
      link.href = url("board/" + version + "?queue=1");
      if (workingVersion && version !== workingVersion) link.onclick = event => {
        event.preventDefault();
        confirmDelete("打开「" + cutName(project, version, workingVersion) + "」的队列？",
          "这个队列属于另一次切镜。打开它会把当前工作切换到那次切镜（剧本也随之切换），之后可以在「切镜历史」里切回来。队列在后台照常运行，不打开也不会停。",
          () => { location.hash = link.hash; return {message: ""}; }, "切换并打开", "取消", "primary");
      };
      element.append(link);
    }
    const items = data.run.items;
    const done = items.filter(row => row.state === "done").length;
    const total = items.filter(row => row.generate).length;
    const shot = items.findIndex(row => ["running", "failed", "waiting_source", "source_failed"].includes(row.state));
    const label = cutName(project, version, workingVersion);
    link.textContent = `后台队列 · ${label} · ${data.state === "failed" ? "已暂停" : "执行中"} · ${done}/${total} 镜` +
      (shot < 0 ? "" : " · 镜 " + shotNumber(shot)) + (items[shot]?.state === "waiting_source" ? " 等待上一镜" : "");
    if(items[shot]?.progress)link.textContent=`${label} · 镜 ${shotNumber(shot)} · ${items[shot].progress} · ${done}/${total}`;
    link.title=link.textContent;
    if (data.state === "running") timers.set(version, setTimeout(() => read(version), 3500));
  }

  async function read(version) {
    if (!current()) return;
    const response = api(path + "/versions/" + version + "/batch", request);
    pending.set(version, response);
    try {
      let result;
      try {
        result = await response;
      } catch (error) {
        if (error.status === 404) return;
        throw error;
      }
      const data = await readBatchProgress(result,request);
      if (pending.get(version) === response) show(version, data);
    } catch {
      if (current() && pending.get(version) === response)
        timers.set(version, setTimeout(() => read(version), 6000));
    } finally {
      if (pending.get(version) === response) pending.delete(version);
    }
  }

  async function restore() {
    let versions = project.open_batch_versions;
    if (!versions) {
      // Older project responses and slot mutations may omit the queue index.
      const record = await api(path, request).catch(() => null);
      if (!record) return;
      versions = record.versions.map(row => row.number);
    }
    for (const version of versions) void read(version);
  }
  if (project.boards.length) void restore().catch(() => {});

  // A long operation holding the project (song analysis, script writing, a picture, a cut) shows on
  // every step, also after a reload or when another tab started it. When it ends the page re-reads
  // the project, unless this tab is showing that work itself or the user is typing.
  const announcer = document.createElement("span");
  announcer.className = "visually-hidden";
  announcer.setAttribute("role", "status");
  element.after(announcer);
  let running = null, startedAt = 0, idlePolls = 0, seenLocally = false, runTimer = 0;
  const stepOf = label => /歌曲/.test(label) ? "audio" : /剧本/.test(label) ? "script" : /参考图/.test(label) ? refsRoute : /分镜/.test(label) ? "storyboard" : null;
  const localWork = () => !!document.querySelector("#mv2-content [aria-busy=true]:not([data-remote-running])") || !!referenceBatch?.()?.active;
  const typing = () => document.activeElement?.matches?.("#mv2-content :is(textarea, input:not([type=button],[type=submit],[type=checkbox],[type=radio]), [contenteditable=true])");
  function paintRunning() {
    let badge = element.querySelector("[data-running]");
    const hidden = !running || localWork();
    if (running && localWork()) seenLocally = true;
    if (hidden) { badge?.remove(); return; }
    if (!badge) {
      badge = document.createElement("a");
      badge.dataset.running = "";
      element.prepend(badge);
    }
    const target = stepOf(running.label);
    if (target && target.split("?")[0] !== step) badge.href = url(target); else badge.removeAttribute("href");
    badge.textContent = "项目正在" + running.label + " · 已 " + clock((Date.now() - startedAt) / 1000) + (badge.hasAttribute("href") ? " · 查看" : "");
    badge.title = "这项操作完成前，项目的其他修改会被拒绝；完成后本页会自动更新。";
  }
  function finished(label) {
    announcer.textContent = "已完成：" + label;
    const local = seenLocally || localWork();
    seenLocally = false;
    if (local) return;
    if (!typing()) {
      if (label === "切分镜" && location.hash.includes("?cut=1")) {
        location.hash = url("storyboard");
        return;
      }
      void reload?.();
      return;
    }
    const done = document.createElement("button");
    done.type = "button";
    done.className = "text-button";
    done.dataset.runningDone = "";
    done.textContent = "「" + label.replace(/（.*）$/, "") + "」已完成 · 刷新查看结果";
    done.onclick = () => reload?.();
    element.prepend(done);
  }
  async function pollRunning() {
    clearTimeout(runTimer);
    if (!current()) return;
    try {
      setRunning((await api("/mv2/projects/" + project.id + "/running", request)).running);
    } catch {
      if (current() && running) runTimer = setTimeout(pollRunning, 6000);
    }
  }
  function setRunning(next) {
    if (!current()) return;
    if (next) {
      idlePolls = 0;
      if (!running || running.label !== next.label) startedAt = Date.now() - next.elapsed * 1000;
      running = next;
      element.querySelector("[data-running-done]")?.remove();
    } else if (running && ++idlePolls >= 2) {
      // A picture queue releases the project between pictures, so one idle read is not the end.
      const label = running.label;
      running = null;
      paintRunning();
      finished(label);
    }
    paintRunning();
    if (running) runTimer = setTimeout(pollRunning, 2500);
  }
  if (project.running) setRunning(project.running);
  // A refusal ("项目正在…") means something started elsewhere: look it up.
  addEventListener("vr-project-busy", () => { if (!running) void pollRunning(); }, {signal: controller.signal});

  // A picture queue started on 参考图 keeps running on the other steps; there its progress sits here.
  function showReferenceBatch() {
    if (!current()) return;
    let link = element.querySelector("[data-ref-queue]");
    const batch = referenceBatch?.();
    if (!batch?.active || ["refs", "script"].includes(step)) { link?.remove(); paintRunning(); return; }
    if (!link) {
      link = document.createElement("a");
      link.dataset.refQueue = "";
      link.href = url(refsRoute);
      element.prepend(link);
    }
    const items = batch.items, runningItem = items.find(x => x.state === "running");
    link.textContent = `参考图队列 · ${items.filter(x => x.state === "done").length}/${items.length} 张` +
      (runningItem ? ` · 正在生成「${runningItem.name}」` : "") + (batch.cancelRequested ? " · 正在停止" : "");
    link.title = link.textContent + " · 离开本页会中断队列";
    paintRunning();
  }
  showReferenceBatch();

  return {element, show, showReferenceBatch, stop() {
    controller.abort();
    clearTimeout(runTimer);
    announcer.remove();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    pending.clear();
  }};
}
