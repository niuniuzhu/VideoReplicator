import {img} from "./mv2-forms.js";

// 分镜: the shot list as a grid of shots — the picture each shot opens on, its span of the song,
// its plan and prompt. A shot can get a first frame made from its reference pictures; takes that
// name no first frame of their own then start from it. Each card's 去拍摄 link opens the shot in 拍摄.
const STATE = {done: "已有成片", old: "用的旧图 · 可重拍", failed: "生成失败", running: "生成中"};
const RATIOS = [["16:9", "横 16:9"], ["9:16", "竖 9:16"], ["1:1", "方 1:1"]];

export function showStoryboard(view, p, tree, n, {url, post, current, reload}) {
  let board = p.boards[n - 1], revision = p.updated, running = false, stopping = false;
  const prompt = text => (text || "").replace(/<Picture (\d+)>/g, "图 $1").replace(/\s+/g, " ").trim();
  const missing = () => board.clips.flatMap((clip, i) => clip.opening_frame ? [] : [i]);
  const picture = (clip, i) => {
    const frame = clip.opening_frame, ref = board.refs[clip.picture - 1];
    if (frame?.asset && !frame.asset.missing)
      return `${img(frame.asset).replace(' loading="lazy"', ' decoding="async"')}<figcaption class="studio-shot-frame">首帧</figcaption>`;
    return ref?.asset ? img(ref.asset).replace(' loading="lazy"', ' decoding="async"') : '<span class="studio-shot-blank">没有参考图</span>';
  };
  const frameActions = (clip, i) => `<button type="button" class="text-button" data-frame="${i}">${clip.opening_frame ? "重新生成首帧" : "生成首帧"}</button>
    ${clip.opening_frame ? `<button type="button" class="text-button" data-frame-remove="${i}">不用首帧</button>` : ""}`;
  view.innerHTML = `${tree.stale(n) ? `<p class="studio-line-note is-warn"><svg aria-hidden="true"><use href="#i-alert"/></svg>
      <span>切镜之后，参考图又换过。已拍的镜头不受影响；想让所有镜头用新图，可以重新切镜。</span>
      <a class="secondary" href="${esc(url("storyboard/" + n + "?cut=1"))}">重新切镜</a></p>` : ""}
    <div class="studio-frame-bar">
      <p>首帧按镜头的参考图和设定画出，拍摄时作为视频的起始画面。</p>
      <label>画幅<select data-frame-ratio>${RATIOS.map(([v, l]) => `<option value="${v}" ${v === (board.frame_ratio || "16:9") ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <button type="button" class="secondary" data-frames-all></button>
      <span role="status" data-frames-status></span></div>
    <ol class="studio-storyboard">${board.clips.map((clip, i) => {
      const ref = board.refs[clip.picture - 1];
      const span = clip.end - clip.start;
      // Same title rule as the shooting timeline: the opening clause of the shot's plan.
      const opening = clip.plan?.opening || clip.plan?.action || clip.plan?.reason || clip.prompt || "";
      const title = opening.trim().split(/[，。；;\n]/u, 1)[0] || "参考图 " + clip.picture;
      return `<li><article class="studio-shot-card" aria-labelledby="shot-card-${i}" data-shot-card="${i}">
        <figure>${picture(clip, i)}</figure>
        <header><b>${shotNumber(i)}</b><span id="shot-card-${i}">${esc(title)}</span><span class="studio-shot-state" data-shot-state="${i}" hidden></span></header>
        <small>${time(clip.start)}–${time(clip.end)} · ${span.toFixed(1)} 秒${clip.plan?.entry ? " · " + esc(clip.plan.entry) : ""}${ref ? " · 主参考 图 " + clip.picture + " " + esc(ref.name) : ""}</small>
        <p id="shot-prompt-${i}">${esc(prompt(clip.prompt))}</p>
        <span role="status" class="studio-shot-note" data-frame-status="${i}"></span>
        <footer><button type="button" class="text-button" data-expand aria-expanded="false" aria-controls="shot-prompt-${i}" hidden>展开全文</button>
          <span class="studio-shot-frame-actions" data-frame-actions="${i}">${frameActions(clip, i)}</span>
          <a href="${esc(url("board/" + n + "/" + (i + 1)))}" aria-label="去拍摄镜 ${i + 1}">去拍摄 ›</a></footer></article></li>`;
    }).join("")}</ol>`;
  const all = view.querySelector("[data-frames-all]"), allStatus = view.querySelector("[data-frames-status]");
  const ratio = view.querySelector("[data-frame-ratio]");
  const card = i => view.querySelector(`[data-shot-card="${i}"]`);
  const paintBar = () => {
    const left = missing().length;
    all.textContent = running ? (stopping ? "正在停止…" : "停止") : left ? `为其余 ${left} 个镜头生成首帧` : "首帧已齐";
    all.disabled = (!running && !left) || stopping;
    all.classList.toggle("primary", !running && left === board.clips.length);
    all.classList.toggle("secondary", running || left !== board.clips.length);
    view.querySelectorAll("[data-frame],[data-frame-remove]").forEach(button => button.disabled = running);
  };
  const paintCard = i => {
    const clip = board.clips[i];
    card(i).querySelector("figure").innerHTML = picture(clip, i);
    card(i).querySelector("[data-frame-actions]").innerHTML = frameActions(clip, i);
  };
  const adopt = updated => { board = updated.boards[n - 1]; revision = updated.updated; p = updated; };
  async function generate(i) {
    const status = card(i).querySelector("[data-frame-status]");
    status.textContent = "正在生成首帧，约需半分钟…";
    try {
      adopt(await post(`boards/${n}/shots/${i + 1}/first-frame`, {ratio: ratio.value}));
      if (!current()) return false;
      status.textContent = "";
      paintCard(i);
      return true;
    } catch (error) {
      status.textContent = "首帧生成失败：" + error.message;
      return false;
    }
  }
  paintBar();
  // The prompt shows three lines; a card whose prompt runs longer can open in place.
  for (const shot of view.querySelectorAll(".studio-shot-card")) {
    const text = shot.querySelector("p");
    shot.querySelector("[data-expand]").hidden = text.scrollHeight <= text.clientHeight + 1;
  }
  all.onclick = async () => {
    if (running) { stopping = true; paintBar(); return; }
    running = true; stopping = false; paintBar();
    const queue = missing();
    let made = 0, failed = 0;
    for (const [k, i] of queue.entries()) {
      if (stopping || !current()) break;
      allStatus.textContent = `正在生成第 ${k + 1} / ${queue.length} 个首帧…`;
      if (await generate(i)) made++; else failed++;
    }
    running = stopping = false;
    if (!current()) return;
    allStatus.textContent = `已生成 ${made} 个首帧` + (failed ? `，${failed} 个失败，可在对应镜头重试` : "");
    paintBar();
  };
  view.querySelector(".studio-storyboard").addEventListener("click", async event => {
    const expand = event.target.closest("[data-expand]");
    if (expand) {
      const open = expand.closest(".studio-shot-card").classList.toggle("is-open");
      expand.setAttribute("aria-expanded", String(open));
      expand.textContent = open ? "收起" : "展开全文";
      return;
    }
    const make = event.target.closest("[data-frame]"), drop = event.target.closest("[data-frame-remove]");
    if (make) {
      running = true; paintBar();
      await generate(Number(make.dataset.frame));
      running = false;
      if (current()) paintBar();
    } else if (drop) {
      const i = Number(drop.dataset.frameRemove);
      try {
        adopt(await post(`boards/${n}/shots/${i + 1}/first-frame?expected=${encodeURIComponent(revision)}`, undefined, "DELETE"));
        if (!current()) return;
        paintCard(i); paintBar();
      } catch (error) {
        card(i).querySelector("[data-frame-status]").textContent = error.message;
        if (/已更新|刷新/.test(error.message)) reload();
      }
    }
  });
  // Images replaced since a video was made: their earlier versions are in the image history.
  const replaced = post("boards/" + n + "/workspace", {}).then(record =>
    new Set(Object.values(record.snapshot.image_history || {}).flat().map(image => image.url))).catch(() => new Set());
  return {
    async progress(known) {
      const old = await replaced;
      for (const badge of view.querySelectorAll("[data-shot-state]")) {
        const i = Number(badge.dataset.shotState);
        const stale = known.used.get(i)?.urls.some(u => old.has(u));
        const state = known.shots.running.has(i) ? "running" : known.shots.done.has(i) ? (stale ? "old" : "done") : known.shots.failed.has(i) ? "failed" : "";
        badge.hidden = !state;
        badge.dataset.state = state;
        badge.textContent = STATE[state] || "";
      }
    },
  };
}
