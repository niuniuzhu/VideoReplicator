import {img} from "./mv2-forms.js";

// 分镜: the shot list as a grid of shots — the reference picture each shot is
// built on, its span of the song, its plan and prompt. Each card's 去拍摄 link opens the shot in 拍摄.
const STATE = {done: "已有成片", old: "用的旧图 · 可重拍", failed: "生成失败", running: "生成中"};

export function showStoryboard(view, p, tree, n, {url, post}) {
  const board = p.boards[n - 1];
  const prompt = text => (text || "").replace(/<Picture (\d+)>/g, "图 $1").replace(/\s+/g, " ").trim();
  view.innerHTML = `${tree.stale(n) ? `<p class="studio-line-note is-warn"><svg aria-hidden="true"><use href="#i-alert"/></svg>
      <span>切镜之后，参考图又换过。已拍的镜头不受影响；想让所有镜头用新图，可以重新切镜。</span>
      <a class="secondary" href="${esc(url("storyboard/" + n + "?cut=1"))}">重新切镜</a></p>` : ""}
    <ol class="studio-storyboard">${board.clips.map((clip, i) => {
      const ref = board.refs[clip.picture - 1];
      const span = clip.end - clip.start;
      // Same title rule as the shooting timeline: the opening clause of the shot's plan.
      const opening = clip.plan?.opening || clip.plan?.action || clip.plan?.reason || clip.prompt || "";
      const title = opening.trim().split(/[，。；;\n]/u, 1)[0] || "参考图 " + clip.picture;
      return `<li><article class="studio-shot-card" aria-labelledby="shot-card-${i}">
        <figure>${ref?.asset ? img(ref.asset).replace(' loading="lazy"', ' decoding="async"') : '<span class="studio-shot-blank">没有参考图</span>'}</figure>
        <header><b>${shotNumber(i)}</b><span id="shot-card-${i}">${esc(title)}</span><span class="studio-shot-state" data-shot-state="${i}" hidden></span></header>
        <small>${time(clip.start)}–${time(clip.end)} · ${span.toFixed(1)} 秒${clip.plan?.entry ? " · " + esc(clip.plan.entry) : ""}${ref ? " · 主参考 图 " + clip.picture + " " + esc(ref.name) : ""}</small>
        <p id="shot-prompt-${i}">${esc(prompt(clip.prompt))}</p>
        <footer><button type="button" class="text-button" data-expand aria-expanded="false" aria-controls="shot-prompt-${i}" hidden>展开全文</button>
          <a href="${esc(url("board/" + n + "/" + (i + 1)))}" aria-label="去拍摄镜 ${i + 1}">去拍摄 ›</a></footer></article></li>`;
    }).join("")}</ol>`;
  // The prompt shows three lines; a card whose prompt runs longer can open in place.
  for (const card of view.querySelectorAll(".studio-shot-card")) {
    const text = card.querySelector("p");
    card.querySelector("[data-expand]").hidden = text.scrollHeight <= text.clientHeight + 1;
  }
  view.querySelector(".studio-storyboard").addEventListener("click", event => {
    const button = event.target.closest("[data-expand]");
    if (!button) return;
    const open = button.closest(".studio-shot-card").classList.toggle("is-open");
    button.setAttribute("aria-expanded", String(open));
    button.textContent = open ? "收起" : "展开全文";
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
