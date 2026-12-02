// 审片 delivery panel: export the whole board in shot order (choosing upscaled
// or original takes, and how to fill shots without footage) and check every
// junction between neighbouring shots.
const pad = i => String(i + 1).padStart(2, "0");

function takeOf(card, clip) {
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

export function mountDelivery(desk, p, v, snapshot, {url}, signal) {
  let clips = snapshot.clips, images = snapshot.images, exporting = false;
  const panel = document.createElement("aside");
  panel.className = "studio-delivery-panel";
  panel.setAttribute("aria-label", "交付");
  panel.innerHTML = `<section><h2>导出全片</h2>
      <div class="studio-delivery-fields">
        <label>画质<select data-export-quality><option value="upscale">优先超分</option><option value="original">全部原片</option></select></label>
        <label>缺片处理<select data-export-gaps><option value="still">参考图静帧</option><option value="black">黑场</option><option value="skip">跳过</option></select></label></div>
      <p class="muted" data-export-summary></p>
      <button type="button" class="primary" data-export-board><svg aria-hidden="true"><use href="#i-download"/></svg>合并导出全片</button>
      <p role="status" data-export-status></p></section>
    <section><h2>接点检查 <span data-join-count></span></h2><p class="muted">相邻两镜都有成片时，可预览接点处前后各一秒。</p><div class="studio-joins"></div></section>
    <dialog class="studio-junction-dialog" aria-labelledby="studio-junction-title"><header class="dialog-heading"><h2 id="studio-junction-title">接点预览</h2>
      <button type="button" class="secondary" data-close>关闭</button></header><p role="status"></p><video controls playsinline loop hidden></video></dialog>`;
  desk.append(panel);
  const quality = panel.querySelector("[data-export-quality]"), gaps = panel.querySelector("[data-export-gaps]");
  const exportButton = panel.querySelector("[data-export-board]"), status = panel.querySelector("[data-export-status]");
  const dialog = panel.querySelector("dialog"), player = dialog.querySelector("video");
  let previewUrl;
  try {
    quality.value = localStorage.getItem("mv2-export-quality") || "upscale";
    gaps.value = localStorage.getItem("mv2-export-gaps") || "still";
  } catch { /* Defaults stay selected. */ }

  const cards = () => [...desk.querySelectorAll("#mv-output > article")];
  const takes = () => { const list = cards(); return clips.map((clip, i) => takeOf(list[i], clip)); };
  const media = take => (quality.value === "upscale" && bestUpscale(take)) || take;
  const imageOf = clip => (clip.image_overrides?.[clip.picture] || images[clip.picture - 1])?.url || "";

  function paint() {
    const list = takes(), ready = list.filter(Boolean).length, missing = clips.length - ready;
    const fill = {still: "用参考图静帧", black: "用黑场", skip: "跳过"}[gaps.value];
    panel.querySelector("[data-export-summary]").textContent = clips.length + " 镜 · " + ready + " 镜有成片" +
      (missing ? " · " + missing + " 镜" + fill : "");
    exportButton.disabled = exporting || (gaps.value === "skip" && !ready);
    const joins = panel.querySelector(".studio-joins");
    panel.querySelector("[data-join-count]").textContent = Math.max(0, clips.length - 1) + " 处";
    joins.innerHTML = clips.slice(0, -1).map((clip, i) => {
      const a = list[i], b = list[i + 1];
      const [state, text] = a && b ? ["ok", "两镜都有成片"] : !a && !b ? ["missing", "两镜都缺片"]
        : ["half", "镜 " + pad(a ? i + 1 : i) + " 缺片"];
      return `<div class="studio-join" data-state="${state}"><span class="studio-join-dot" aria-hidden="true"></span>
        <button type="button" class="text-button" data-join-shot="${i + 1}" title="选中镜 ${pad(i + 1)}"><b>${pad(i)} → ${pad(i + 1)}</b><small>${text} · ${time(clip.end)}</small></button>
        ${a && b ? `<button type="button" class="secondary" data-join-preview="${i}">预览</button>`
          : `<a href="${url("board/" + v + "/" + ((a ? i + 1 : i) + 1))}">去拍摄</a>`}</div>`;
    }).join("");
  }

  async function exportBoard() {
    if (exporting) return;
    const list = takes();
    const items = clips.flatMap((clip, i) => {
      if (list[i]) return [{job: media(list[i]).id}];
      if (gaps.value === "skip") return [];
      const duration = Math.max(0.1, clip.end - clip.start);
      return [gaps.value === "still" && imageOf(clip) ? {image: imageOf(clip), duration} : {duration}];
    });
    exporting = true;
    paint();
    status.textContent = "正在合并 " + items.length + " 个镜头…";
    try {
      const blob = await postVideo("/api/videos/export-board", items);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = p.name + "_分镜V" + v + ".mp4";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      status.textContent = "已导出 " + items.length + " 个镜头。";
    } catch (error) {
      status.textContent = "导出失败：" + error.message;
    } finally {
      exporting = false;
      if (panel.isConnected) paint();
    }
  }

  async function previewJoin(i) {
    const list = takes();
    if (!list[i] || !list[i + 1]) return;
    dialog.querySelector("h2").textContent = "接点预览 · 镜 " + pad(i) + " → " + pad(i + 1);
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
      player.play().catch(() => {});
    } catch (error) { message.textContent = error.message; }
  }

  panel.addEventListener("change", event => {
    try {
      if (event.target === quality) localStorage.setItem("mv2-export-quality", quality.value);
      if (event.target === gaps) localStorage.setItem("mv2-export-gaps", gaps.value);
    } catch { /* Preference is optional. */ }
    paint();
  }, {signal});
  panel.addEventListener("click", event => {
    const target = event.target.closest("[data-export-board],[data-join-preview],[data-join-shot],[data-close]");
    if (!target) return;
    if (target.hasAttribute("data-export-board")) exportBoard();
    else if (target.dataset.joinPreview) previewJoin(Number(target.dataset.joinPreview));
    else if (target.dataset.joinShot) desk.querySelectorAll(".mv-directory nav button")[Number(target.dataset.joinShot)]?.click();
    else dialog.close();
  }, {signal});
  dialog.addEventListener("close", () => { player.pause(); player.removeAttribute("src"); player.load(); }, {signal});
  // Takes arrive while the page is open; repaint when a shot gains or loses footage.
  const observer = new MutationObserver(paint);
  observer.observe(desk.querySelector("#mv-output"), {subtree: true, attributes: true, attributeFilter: ["data-has-video"]});
  signal.addEventListener("abort", () => { observer.disconnect(); if (previewUrl) URL.revokeObjectURL(previewUrl); });
  paint();
  return {snapshot(next) { clips = next.clips; images = next.images; paint(); }};
}
