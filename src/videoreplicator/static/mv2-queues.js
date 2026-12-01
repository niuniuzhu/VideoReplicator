import {readBatchProgress} from "./mv-batch.js";
// Queue badges belong to the project page, including when review moves them into settings.
export function mountQueues(nav, project, displayedVersion, {url, current}) {
  const element = document.createElement("div");
  element.className = "studio-queues v2-tools";
  nav.after(element);
  const path = "/api/mv/records/mv2_" + project.id;
  const timers = new Map();
  const pending = new Map();
  const controller = new AbortController();
  const request = {signal: controller.signal};

  function show(version, data) {
    if (!current()) return;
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
      element.append(link);
    }
    const items = data.run.items;
    const done = items.filter(row => row.state === "done").length;
    const total = items.filter(row => row.generate).length;
    const shot = items.findIndex(row => ["running", "failed", "waiting_source", "source_failed"].includes(row.state));
    const label = displayedVersion && displayedVersion !== version ? "其他分镜" : "分镜";
    link.textContent = `后台队列 · ${label} V${version} · ${data.state === "failed" ? "已暂停" : "执行中"} · ${done}/${total} 镜` +
      (shot < 0 ? "" : " · 镜 " + (shot + 1)) + (items[shot]?.state === "waiting_source" ? " 等待上一镜" : "");
    if(items[shot]?.progress)link.textContent=`${label} V${version} · 镜 ${shot+1} · ${items[shot].progress} · ${done}/${total}`;
    link.title=link.textContent;
    if (data.state === "running") timers.set(version, setTimeout(() => read(version), 3500));
  }

  async function read(version) {
    if (!current()) return;
    const response = fetch(path + "/versions/" + version + "/batch", request);
    pending.set(version, response);
    try {
      const result = await response;
      if (result.status === 404) return;
      if (!result.ok) throw Error("读取队列失败");
      const data = await readBatchProgress(await result.json(),request);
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
      const record = await fetch(path, request);
      if (!record.ok) return;
      versions = (await record.json()).versions.map(row => row.number);
    }
    for (const version of versions) void read(version);
  }
  if (project.boards.length) void restore().catch(() => {});
  return {element, show, stop() {
    controller.abort();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    pending.clear();
  }};
}
