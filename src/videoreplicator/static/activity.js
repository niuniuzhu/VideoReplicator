import {clock, esc, pad2, replaceMarkup, shotNumber} from "./ui.js";
import {api} from "./http.js";
import {action, callsHref, notice, shell, state} from "./app.js";
// Sidebar extras shared by every page: the 最近打开 list and the global task
// queue (a status chip that opens a drawer of running jobs and unresolved
// failures across all videos and MV projects).
(() => {
  const shell = document.getElementById("app-shell");
  const sidebar = shell?.querySelector(".sidebar");
  if (!sidebar) return;

  /* ───── 最近打开 ───── */
  const RECENT = "vr-recent";
  const readRecent = () => { try { return JSON.parse(localStorage.getItem(RECENT)) || []; } catch { return []; } };
  const recent = document.createElement("section");
  recent.className = "side-recent";
  recent.setAttribute("aria-labelledby", "side-recent-title");
  recent.innerHTML = '<h2 class="side-label" id="side-recent-title">最近打开</h2><nav class="side-recent-list" aria-label="最近打开"></nav>';
  sidebar.querySelector(".side-nav").after(recent);
  function hrefOf(item) {
    if (item.kind !== "mv") return "#video/" + encodeURIComponent(item.id);
    let step = "";
    try { step = localStorage.getItem("mv2-step-" + item.id) || ""; } catch { /* Opens at the project's default step. */ }
    return "#mv-studio/" + item.id + (step ? "/" + step : "");
  }
  // Copied projects share their first segments; keep the first and the last so two copies stay apart.
  const shortName = name => {
    const parts = String(name).split(" · ");
    return parts.length > 2 ? parts[0] + " · … · " + parts.at(-1) : name;
  };
  function paintRecent() {
    const items = readRecent().slice(0, 5);
    recent.hidden = !items.length;
    const current = location.hash;
    recent.querySelector("nav").innerHTML = items.map(item => {
      const here = item.kind === "mv" ? current.startsWith("#mv-studio/" + item.id) : current.startsWith("#video/" + item.id);
      return `<a href="${esc(hrefOf(item))}" title="${esc(item.name)}" ${here ? 'aria-current="location"' : ""}>
        <svg aria-hidden="true"><use href="#i-${item.kind === "mv" ? "music" : "film"}"/></svg><span>${esc(item.kind === "mv" ? shortName(item.name) : item.name)}</span></a>`;
    }).join("");
  }
  function remember(kind, id, name) {
    if (!id || !name) return;
    const items = readRecent().filter(item => !(item.kind === kind && item.id === id));
    items.unshift({kind, id, name, at: Date.now()});
    try { localStorage.setItem(RECENT, JSON.stringify(items.slice(0, 8))); } catch { /* Recent list is optional. */ }
    paintRecent();
  }
  // Pages fill in their title after loading; record the visit once it is known.
  let watching = 0;
  function watchVisit() {
    const token = ++watching;
    const hash = location.hash.slice(1);
    const mv = hash.match(/^mv-studio\/([0-9a-f]{32})/), video = hash.match(/^video\/([^/?]+)/);
    paintRecent();
    if (!mv && !video) return;
    let tries = 0;
    const look = () => {
      if (token !== watching || tries++ > 30) return;
      const heading = mv ? document.querySelector("#mv2-view .v2-project-title h1 a") : document.getElementById("detail-title");
      const name = heading?.textContent.trim();
      // The previous page's title can linger until the new page renders.
      const ready = name && (mv ? !!document.querySelector("#mv2-view .v2-project-title h1 a")?.hash.includes(mv[1])
        : !document.getElementById("detail-view").hidden && name !== "视频分析");
      if (ready) remember(mv ? "mv" : "video", mv ? mv[1] : decodeURIComponent(video[1]), name);
      else setTimeout(look, 300);
    };
    look();
  }
  // Deleted MV projects drop out of the list instead of leaving dead links. The project list page
  // announces the projects it read (mv2.js), so nothing is fetched twice.
  function pruneRecent(rows) {
    const ids = new Set(rows.map(row => row.id));
    const items = readRecent(), kept = items.filter(item => item.kind !== "mv" || ids.has(item.id));
    if (kept.length !== items.length) { localStorage.setItem(RECENT, JSON.stringify(kept)); paintRecent(); }
  }
  document.addEventListener("mv2-projects", event => pruneRecent(event.detail));
  window.addEventListener("hashchange", watchVisit);
  watchVisit();
  // Opened straight on another page: check once against the server's list (shared with the task drawer).
  api("/mv2/projects").then(rows => document.dispatchEvent(new CustomEvent("mv2-projects", {detail: rows})), () => {});

  /* ───── 任务队列 ───── */
  const foot = sidebar.querySelector(".side-foot");
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "queue-chip";
  chip.id = "activity-toggle";
  chip.hidden = true;
  chip.setAttribute("aria-expanded", "false");
  chip.setAttribute("aria-controls", "activity-drawer");
  chip.innerHTML = '<span class="dot" aria-hidden="true"></span><span class="queue-chip-text"><b></b><small></small></span><span class="queue-chip-count" aria-hidden="true"></span>';
  foot.prepend(chip);
  const drawer = document.createElement("dialog");
  drawer.className = "activity-drawer";
  drawer.id = "activity-drawer";
  drawer.hidden = true;
  drawer.setAttribute("aria-labelledby", "activity-title");
  drawer.innerHTML = `<header><h2 id="activity-title">任务队列</h2><span class="activity-badges"></span>
      <button type="button" class="icon-button" data-close aria-label="关闭任务队列" title="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></header>
    <button type="button" class="activity-system-bar" data-system-bar hidden title="查看视频服务完整硬件状态"></button>
    <div class="activity-body"></div>
    <footer><span class="muted">显示进行中的任务和最近 24 小时未解决的失败</span><a href="#calls">全部调用记录<svg aria-hidden="true"><use href="#i-next"/></svg></a></footer>`;
  document.body.append(drawer);

  const KINDS = {video_generation: "视频生成", analyze: "视频分析", import: "导入视频", asset: "资产生图",
    rewrite: "故事与分镜", story: "生成故事", mv2_directions: "生成方案", mv2_operation: "导演台操作"};
  // A queued director-desk operation, by name: its label and the step that shows its result.
  const OPERATIONS = {listen: ["分析歌曲", "audio"], script: ["写剧本", "script"], board: ["切分镜", "storyboard"],
    picture: ["生成参考图", "refs"]};
  let data = {active: [], failed: [], counts: {active: 0, failed: 0}}, projects = null, projectsRead = 0, timer;
  const clock = iso => { const d = new Date(iso); return isNaN(d) ? "" : pad2(d.getHours()) + ":" + pad2(d.getMinutes()); };

  document.addEventListener("mv2-projects", event => {
    projects = Object.fromEntries(event.detail.map(row => [row.id, row.name]));
    projectsRead = Date.now();
  });
  async function projectNames() {
    if (projects && Date.now() - projectsRead < 60000) return projects;
    try {
      const rows = await api("/mv2/projects");
      projects = Object.fromEntries(rows.map(row => [row.id, row.name]));
      projectsRead = Date.now();
    } catch { projects ??= {}; }
    return projects;
  }
  function describe(job) {
    const t = job.target || {}, kind = t.upscale_of ? "超分" : KINDS[job.kind] || job.kind;
    const mv2 = t.mv_record_id?.startsWith("mv2_") ? t.mv_record_id.slice(4) : null;
    const pid = mv2 || t.project_id;
    const shot = Number.isInteger(t.clip_index) ? "镜 " + shotNumber(t.clip_index) : "";
    let title = kind, href = callsHref("job_id", job.id);
    if (pid) {
      const name = projects?.[pid] || "MV 项目";
      if (job.kind === "mv2_directions") { title = name + " · 生成方案"; href = "#mv-studio/" + pid + "/directions"; }
      else if (job.kind === "mv2_operation") {
        const [label, step] = OPERATIONS[t.operation] || [kind, ""];
        title = name + " · " + label;
        href = "#mv-studio/" + pid + (step ? "/" + step : "");
      }
      else {
        title = [name, shot || "分镜"].join(" · ");
        href = "#mv-studio/" + pid + "/board" + (t.version ? "/" + t.version + (shot ? "/" + (t.clip_index + 1) : "") : "");
      }
    } else if (t.mv_record_id) {
      // Old-style MV records have no screen any more; the row keeps its link to the job's calls.
      title = ["旧版 MV 记录", t.version && "V" + t.version, shot].filter(Boolean).join(" · ");
    } else if (t.video_id) {
      title = kind;
      href = "#video/" + encodeURIComponent(t.video_id);
    } else if (shot) title = "视频生成 · " + shot;
    return {title, kind, href};
  }
  function row(job) {
    const {title, kind, href} = describe(job);
    const state = job.status;
    const meta = [kind, job.progress || {queued: "排队中", running: "进行中", failed: "失败", interrupted: "已中断"}[state], clock(job.updated_at)].filter(Boolean).join(" · ");
    const action = job.can_resume_query ? `<button type="button" class="secondary" data-resume="${esc(job.id)}">继续查询</button>`
      : ["failed", "interrupted"].includes(state) && job.kind !== "video_generation" ? `<button type="button" class="secondary" data-retry="${esc(job.id)}">重试</button>` : "";
    return `<article class="activity-row" data-state="${esc(state)}"><span class="dot" aria-hidden="true"></span>
      <div class="activity-main"><a href="${esc(href)}">${esc(title)}</a><small>${esc(meta)}</small>
        ${job.error && state !== "running" ? `<p class="activity-error" title="${esc(job.error)}">${esc(job.error)}</p>` : ""}</div>
      ${action ? `<div class="activity-actions">${action}</div>` : ""}</article>`;
  }
  function paint() {
    const {active, failed, counts} = data;
    chip.hidden = !counts.active && !counts.failed;
    chip.dataset.state = counts.active ? "running" : "failed";
    const summary = [counts.active && counts.active + " 进行中", counts.failed && counts.failed + " 失败"].filter(Boolean).join(" · ");
    chip.querySelector("b").textContent = summary;
    const first = active[0] || failed[0];
    chip.querySelector("small").textContent = first ? describe(first).title + " · " + (first.progress || "") : "";
    chip.querySelector(".queue-chip-count").textContent = counts.active + counts.failed || "";
    chip.setAttribute("aria-label", "任务队列：" + (summary || "没有任务"));
    chip.title = "任务队列：" + (summary || "没有任务");
    drawer.querySelector(".activity-badges").innerHTML =
      (counts.active ? `<span class="badge running">${counts.active} 进行中</span>` : "") +
      (counts.failed ? `<span class="badge failed">${counts.failed} 失败</span>` : "");
    replaceMarkup(drawer.querySelector(".activity-body"),
      (active.length ? `<section><h3>进行中</h3>${active.map(row).join("")}</section>` : "") +
      (failed.length ? `<section><h3>需要处理</h3>${failed.map(row).join("")}</section>` : "") +
      (!active.length && !failed.length ? '<div class="activity-empty"><svg aria-hidden="true"><use href="#i-check"/></svg><span>没有进行中或失败的任务</span></div>' : ""));
  }
  const systemBar = drawer.querySelector("[data-system-bar]");
  function paintSystemBar(res) {
    if (!systemBar) return;
    if (!res?.configured) { systemBar.hidden = true; return; }
    systemBar.hidden = false;
    if (!res.reachable || !res.stats) {
      systemBar.dataset.state = "offline";
      systemBar.innerHTML = `<span class="dot" aria-hidden="true"></span><span>${esc(res.error || "视频服务不可达")}</span>`;
      return;
    }
    const {comfyui = {}, generation = {}, hardware = {}} = res.stats;
    const queue = generation.queue || {};
    const ok = comfyui.reachable !== false && generation.state !== "unreachable";
    systemBar.dataset.state = ok ? "online" : "offline";
    const parts = [ok ? `ComfyUI ${queue.running_count ?? 0} 运行 / ${queue.pending_count ?? 0} 排队` : "ComfyUI 离线"];
    const gpu = Array.isArray(hardware.gpus) ? hardware.gpus[0] : null;
    if (gpu) {
      if (Number.isFinite(gpu.gpu_utilization_percent)) parts.push(`GPU ${Math.round(gpu.gpu_utilization_percent)}%`);
      if (Number.isFinite(gpu.vram_used_bytes) && Number.isFinite(gpu.vram_total_bytes))
        parts.push(`显存 ${(gpu.vram_used_bytes / 1073741824).toFixed(1)}/${(gpu.vram_total_bytes / 1073741824).toFixed(1)}G`);
      if (Number.isFinite(gpu.temperature_celsius)) parts.push(`${Math.round(gpu.temperature_celsius)}°C`);
    }
    systemBar.innerHTML = `<span class="dot" aria-hidden="true"></span><span>${esc(parts.join(" · "))}</span>`;
  }
  async function refresh() {
    clearTimeout(timer);
    try {
      const jobsReq = api("/jobs/activity", {cache: "no-store"});
      const statsReq = drawer.open ? api("/status/video-service", {cache: "no-store"}).catch(() => null) : Promise.resolve(null);
      const [jobsData, statsData] = await Promise.all([jobsReq, statsReq]);
      data = jobsData;
      if ([...data.active, ...data.failed].some(job => job.target?.mv_record_id || job.target?.project_id)) await projectNames();
      paint();
      if (drawer.open && statsData) paintSystemBar(statsData);
    } catch { /* Offline: keep the last state and try again. */ }
    timer = setTimeout(refresh, !drawer.hidden || data.counts.active ? 4000 : 20000);
  }
  function setOpen(open, focusChip) {
    if (open === drawer.open) return;
    if (open) {
      drawer.hidden = false;
      drawer.showModal();
      chip.setAttribute("aria-expanded", "true");
      refresh();
      drawer.querySelector("[data-close]").focus();
    } else {
      returnFocus = focusChip;
      drawer.close();
    }
  }
  // Closing by any route (the button, Esc, the backdrop, leaving the page) ends here.
  let returnFocus = true;
  drawer.addEventListener("close", () => {
    drawer.hidden = true;
    chip.setAttribute("aria-expanded", "false");
    if (returnFocus && !chip.hidden) chip.focus();
    returnFocus = true;
  });
  chip.onclick = () => setOpen(drawer.hidden);
  drawer.addEventListener("click", async event => {
    if (event.target.closest("[data-close]")) return setOpen(false, true);
    if (event.target.closest("[data-system-bar]")) {
      setOpen(false);
      document.getElementById("status-toggle")?.click();
      return;
    }
    if (event.target.closest(".activity-main a")) return setOpen(false);
    const button = event.target.closest("[data-retry],[data-resume]");
    if (!button) return;
    button.disabled = true;
    const id = button.dataset.retry || button.dataset.resume;
    try {
      await api("/jobs/" + encodeURIComponent(id) + (button.dataset.retry ? "/retry" : "/resume-query"),
        {method: "POST", notify: false});
      notice(button.dataset.retry ? "已重新排队" : "已继续查询远端任务");
    } catch (error) { notice(error.message, true, {label: "重试", run: () => drawer.querySelector(`[data-${button.dataset.retry ? "retry" : "resume"}="${CSS.escape(id)}"]`)?.click()}); }
    refresh();
  });
  window.addEventListener("hashchange", () => setOpen(false));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  refresh();
})();
