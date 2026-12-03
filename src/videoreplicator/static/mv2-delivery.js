// 成片 delivery column: how much of the song has footage, which shots are still
// missing (each links back to 拍摄), which junctions can be previewed, and the
// export. It owns the export settings, so the program monitor shows exactly what
// the export will contain, and it marks the junctions on the timeline.
export function takeOf(card, clip) {
  if (card?.dataset.hasVideo !== "true") return null;
  const history = card.querySelector("[data-history]");
  const takes = history?.takes;
  if (!takes?.size) return null;
  const id = takes.has(clip.selected_video) ? clip.selected_video : history.options[0]?.value;
  return takes.get(id) || null;
}

function bestUpscale(take) {
  const jobs = (take.upscales || (take.upscale ? [take.upscale] : [])).filter(job => job.status === "succeeded");
  return jobs.sort((a, b) => Math.min(b.request.target_width, b.request.target_height) -
    Math.min(a.request.target_width, a.request.target_height))[0] || null;
}

async function postVideo(path, body) {
  const response = await fetch(path, {method: "POST", headers: {"Content-Type": "application/json", "X-VideoReplicator": "1"},
    body: JSON.stringify(body)});
  if (!response.ok) throw Error((await response.json().catch(() => ({}))).detail || "请求失败，请重试");
  return response.blob();
}

const span = clip => Math.max(0, clip.end - clip.start);
// Repaints run on every card mutation; unchanged markup is left alone so focus stays put.
const drawn = new WeakMap();
function draw(element, html) {
  if (drawn.get(element) === html) return;
  drawn.set(element, html);
  element.innerHTML = html;
}
const FILL = {still: "用参考图静帧", black: "用黑场", skip: "跳过"};

export function mountDelivery(desk, p, v, snapshot, {url}, signal, onChange = () => {}) {
  let clips = snapshot.clips, images = snapshot.images, exporting = false, list = [];
  const total = () => Math.max(p.song?.duration || 0, clips.at(-1)?.end || 0) || 1;
  const panel = document.createElement("aside");
  panel.className = "studio-delivery-panel";
  panel.setAttribute("aria-label", "交付");
  panel.innerHTML = `<section class="studio-progress" aria-labelledby="studio-progress-title">
      <h2 id="studio-progress-title">完成度<small data-coverage></small></h2>
      <p class="studio-count"><b data-ready></b><span data-of></span></p>
      <div class="studio-meter" role="img"><i></i></div>
      <div data-missing></div></section>
    <section class="studio-junctions" aria-labelledby="studio-junctions-title">
      <h2 id="studio-junctions-title">接点<small data-join-note></small></h2>
      <ul class="studio-joins"></ul><p class="studio-join-rest" data-join-rest></p></section>
    <section class="studio-export" aria-labelledby="studio-export-title"><h2 id="studio-export-title">导出全片</h2>
      <label class="studio-export-field">画质<select data-export-quality><option value="upscale">优先超分</option><option value="original">全部原片</option></select></label>
      <fieldset class="studio-export-field"><legend>缺片处理</legend><div class="studio-seg">
        ${Object.entries({still: "参考图静帧", black: "黑场", skip: "跳过"}).map(([value, label]) =>
          `<label><input type="radio" name="mv2-export-gaps" value="${value}"><span>${label}</span></label>`).join("")}</div></fieldset>
      <p class="studio-export-summary" data-export-summary></p>
      <button type="button" class="primary" data-export-board><svg aria-hidden="true"><use href="#i-download"/></svg><span>合并导出全片</span></button>
      <p role="status" data-export-status></p></section>
    <dialog class="studio-junction-dialog" aria-labelledby="studio-junction-title"><header class="dialog-heading"><h2 id="studio-junction-title">接点预览</h2>
      <button type="button" class="secondary" data-close>关闭</button></header><p role="status"></p><video controls playsinline loop hidden></video></dialog>`;
  desk.append(panel);
  const quality = panel.querySelector("[data-export-quality]"), radios = [...panel.querySelectorAll("[name=mv2-export-gaps]")];
  const exportButton = panel.querySelector("[data-export-board]"), status = panel.querySelector("[data-export-status]");
  const dialog = panel.querySelector("dialog"), player = dialog.querySelector("video");
  let previewUrl;
  let saved = {};
  try { saved = {quality: localStorage.getItem("mv2-export-quality"), gaps: localStorage.getItem("mv2-export-gaps")}; }
  catch { /* Defaults stay selected. */ }
  quality.value = saved.quality === "original" ? "original" : "upscale";
  (radios.find(radio => radio.value === saved.gaps) || radios[0]).checked = true;
  const gaps = () => radios.find(radio => radio.checked)?.value || "still";

  const cards = () => [...desk.querySelectorAll("#mv-output > article")];
  const read = () => { const all = cards(); list = clips.map((clip, i) => takeOf(all[i], clip)); };
  const media = take => (quality.value === "upscale" && bestUpscale(take)) || take;
  const imageOf = clip => (clip.image_overrides?.[clip.picture] || images[clip.picture - 1])?.url || "";
  const title = i => desk.querySelectorAll(".mv-directory nav button")[i]?.querySelector(".mv-shot-caption")?.textContent || "参考图 " + clips[i].picture;
  function stateOf(i) {
    const card = cards()[i];
    if (card && !card.querySelector("[data-recovery-toggle]")?.hidden) return ["interrupted", "任务中断"];
    const state = card?.querySelector("[data-clip-status]")?.dataset.state;
    if (["running", "loading"].includes(state)) return ["running", "生成中"];
    if (state === "queued") return ["running", "排队中"];
    if (["failed", "error"].includes(state)) return ["failed", "生成失败"];
    return ["idle", "未生成"];
  }
  const junctions = () => clips.slice(0, -1).map((clip, i) => ({i, at: clip.end, ok: !!(list[i] && list[i + 1]),
    continued: clips[i + 1].plan?.entry === "同镜续段"}));

  // Junction diamonds sit on the picture lane of the timeline.
  const tracks = desk.querySelector(".studio-tl-tracks");
  const seams = document.createElement("div");
  seams.className = "studio-tl-seams";
  tracks?.append(seams);

  function paint() {
    read();
    const n = clips.length, ready = list.filter(Boolean).length, length = total();
    const missing = clips.flatMap((clip, i) => list[i] ? [] : [i]);
    const covered = clips.reduce((sum, clip, i) => sum + (list[i] ? span(clip) : 0), 0);
    panel.querySelector("[data-coverage]").textContent = "成片覆盖 " + clock(covered) + " / " + clock(length);
    panel.querySelector("[data-ready]").textContent = ready;
    panel.querySelector("[data-of]").textContent = "/ " + n + " 镜有成片";
    const meter = panel.querySelector(".studio-meter");
    meter.setAttribute("aria-label", "成片覆盖 " + covered.toFixed(1) + " / " + length.toFixed(1) + " 秒");
    meter.firstElementChild.style.width = (covered / length * 100).toFixed(1) + "%";
    const mode = gaps();
    const fresh = !ready ? `<p class="studio-join-rest">${mode === "black" ? "还没有镜头拍出成片。现在导出，得到的是一整段黑场。"
      : mode === "skip" ? "还没有镜头拍出成片，跳过缺片时没有可导出的画面。" : "还没有镜头拍出成片。现在导出，得到的是一段按歌曲剪好的参考图动态分镜。"}</p>` : "";
    draw(panel.querySelector("[data-missing]"), fresh + (missing.length
      ? `<h3>待补 · ${missing.length} 镜</h3><ul class="studio-gaps">${missing.map(i => {
          const [state, label] = stateOf(i);
          return `<li data-state="${state}"><button type="button" class="studio-gap-row" data-seek="${clips[i].start}" title="从镜 ${shotNumber(i)} 播放 · ${span(clips[i]).toFixed(1)} 秒">
            <b>${shotNumber(i)}</b><span>${esc(title(i))}</span><small>${label}</small></button>
            <a href="${esc(url("board/" + v + "/" + (i + 1)))}" aria-label="去拍摄镜 ${shotNumber(i)}">去拍摄 ›</a></li>`;
        }).join("")}</ul>`
      : `<p class="studio-allgood"><svg aria-hidden="true"><use href="#i-check"/></svg>${n} 镜都有成片，导出的全片不含代替画面。</p>`));

    const joins = junctions(), open = joins.filter(join => join.ok), waiting = joins.filter(join => !join.ok);
    const waitingContinued = waiting.filter(join => join.continued);
    panel.querySelector("[data-join-note]").textContent = joins.length + " 处" + (open.length ? " · " + open.length + " 处可预览" : "");
    draw(panel.querySelector(".studio-joins"), open.map(join => `<li class="studio-join"><span class="studio-join-dot" aria-hidden="true"></span>
      <span><b>${shotNumber(join.i)} → ${shotNumber(join.i + 1)}</b>${join.continued ? "<em>同镜续段</em>" : ""}</span>
      <button type="button" class="text-button" data-seek="${Math.max(0, join.at - 1)}" title="从接点前一秒播放">${time(join.at)}</button>
      <button type="button" class="secondary" data-join-preview="${join.i}">预览</button></li>`).join(""));
    panel.querySelector("[data-join-rest]").textContent = !joins.length ? "只有一个镜头，没有接点。" : waiting.length
      ? (open.length ? "另 " : "") + waiting.length + " 处要等两边都有成片才能预览" + (waitingContinued.length
        ? "；其中 " + waitingContinued.map(join => shotNumber(join.i) + " → " + shotNumber(join.i + 1)).join("、") + " 是同镜续段，拍好后先看这几处" : "") + "。"
      : "";
    draw(seams, joins.map(join => `<button type="button" class="studio-tl-seam${join.ok ? " is-ok" : ""}${join.continued ? " is-continued" : ""}"
      data-seam="${join.i}" aria-label="接点 ${shotNumber(join.i)} → ${shotNumber(join.i + 1)}"
      title="接点 ${shotNumber(join.i)} → ${shotNumber(join.i + 1)}${join.continued ? " · 同镜续段" : ""} · ${join.ok ? "预览接点" : "等两边都有成片才能预览"}"></button>`).join(""));
    // Positions go through CSSOM: the page's policy blocks inline style attributes.
    for (const seam of seams.children) seam.style.left = (clips[seam.dataset.seam].end / length * 100).toFixed(3) + "%";

    const skipped = mode === "skip" ? missing.reduce((sum, i) => sum + span(clips[i]), 0) : 0;
    panel.querySelector("[data-export-summary]").textContent = (missing.length
      ? missing.length + " 镜缺片" + FILL[mode] + "，预览窗里看到的就是导出效果" : n + " 镜都用成片") + " · 时长 " + clock(length - skipped);
    exportButton.disabled = exporting || (mode === "skip" && !ready);
    onChange();
  }

  async function exportBoard() {
    if (exporting) return;
    read();
    const mode = gaps();
    const items = clips.flatMap((clip, i) => {
      if (list[i]) return [{job: media(list[i]).id}];
      if (mode === "skip") return [];
      const duration = Math.max(0.1, span(clip));
      return [mode === "still" && imageOf(clip) ? {image: imageOf(clip), duration} : {duration}];
    });
    exporting = true;
    paint();
    const label = exportButton.querySelector("span");
    label.textContent = "正在合并 " + items.length + " 个镜头…";
    status.textContent = "";
    try {
      const blob = await postVideo("/api/videos/export-board", items);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = p.name + "_分镜V" + v + ".mp4";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      status.dataset.tone = "success";
      status.textContent = "已导出「" + link.download + "」· " + items.length + " 个镜头";
    } catch (error) {
      status.dataset.tone = "danger";
      status.textContent = "导出失败：" + error.message;
    } finally {
      exporting = false;
      label.textContent = "合并导出全片";
      if (panel.isConnected) paint();
    }
  }

  async function previewJoin(i) {
    read();
    if (!list[i] || !list[i + 1]) return;
    dialog.querySelector("h2").textContent = "接点预览 · 镜 " + shotNumber(i) + " → " + shotNumber(i + 1);
    const message = dialog.querySelector("[role=status]");
    message.textContent = "正在准备接点视频…";
    player.hidden = true;
    dialog.showModal();
    try {
      const blob = await postVideo("/api/videos/junction-preview", [media(list[i]).id, media(list[i + 1]).id]);
      if (!dialog.open) return;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(blob);
      player.src = previewUrl;
      player.hidden = false;
      message.textContent = "";
      document.querySelector("#studio-track audio")?.pause();
      player.play().catch(() => {});
    } catch (error) { message.textContent = error.message; }
  }

  const seek = seconds => document.dispatchEvent(new CustomEvent("studio-seek", {detail: {time: seconds}}));
  panel.addEventListener("change", () => {
    try {
      localStorage.setItem("mv2-export-quality", quality.value);
      localStorage.setItem("mv2-export-gaps", gaps());
    } catch { /* Preference is optional. */ }
    status.textContent = "";
    paint();
  }, {signal});
  panel.addEventListener("click", event => {
    const target = event.target.closest("[data-export-board],[data-join-preview],[data-seek],[data-close]");
    if (!target) return;
    if (target.hasAttribute("data-export-board")) exportBoard();
    else if (target.dataset.joinPreview) previewJoin(Number(target.dataset.joinPreview));
    else if (target.dataset.seek) seek(Number(target.dataset.seek));
    else dialog.close();
  }, {signal});
  seams.addEventListener("click", event => {
    const seam = event.target.closest("[data-seam]");
    if (!seam) return;
    const i = Number(seam.dataset.seam);
    if (list[i] && list[i + 1]) previewJoin(i);
    else seek(Math.max(0, clips[i].end - 1));
  }, {signal});
  dialog.addEventListener("close", () => { player.pause(); player.removeAttribute("src"); player.load(); }, {signal});
  // Takes, their states and the chosen version change while the page is open.
  let pending = 0;
  const schedule = () => { clearTimeout(pending); pending = setTimeout(() => panel.isConnected && paint(), 60); };
  const observer = new MutationObserver(schedule);
  observer.observe(desk.querySelector("#mv-output"), {subtree: true, childList: true, attributes: true,
    attributeFilter: ["data-has-video", "data-state", "hidden"]});
  signal.addEventListener("abort", () => { observer.disconnect(); clearTimeout(pending); seams.remove(); if (previewUrl) URL.revokeObjectURL(previewUrl); });
  paint();
  return {
    snapshot(next) { clips = next.clips; images = next.images; paint(); },
    takes: () => list, media, gaps, imageOf, title
  };
}
