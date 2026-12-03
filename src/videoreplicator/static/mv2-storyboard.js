import {img} from "./mv2-forms.js";

// 拍摄 › 镜头表: the shot list as a grid of shots — the reference picture each shot is
// built on, its span of the song, its plan and prompt. A shot opens in 拍摄.
const pad = n => String(n).padStart(2, "0");
const STATE = {done: "已有成片", old: "用的旧图 · 可重拍", failed: "生成失败", running: "生成中"};

export function showStoryboard(view, p, tree, n, {url, post}) {
  const board = p.boards[n - 1];
  const prompt = text => (text || "").replace(/<Picture (\d+)>/g, "图 $1").replace(/\s+/g, " ").trim();
  view.innerHTML = `${tree.stale(n) ? `<p class="studio-line-note is-warn"><svg aria-hidden="true"><use href="#i-alert"/></svg>
      <span>切镜之后，角色图又换过。已拍的镜头不受影响；想让所有镜头用新图，可以重新切镜。</span>
      <a class="secondary" href="${esc(url("refs?v=" + board.script))}">去重新切镜</a></p>` : ""}
    <ol class="studio-storyboard">${board.clips.map((clip, i) => {
      const ref = board.refs[clip.picture - 1];
      const span = clip.end - clip.start;
      // Same title rule as the shooting timeline: the opening clause of the shot's plan.
      const opening = clip.plan?.opening || clip.plan?.action || clip.plan?.reason || clip.prompt || "";
      const title = opening.trim().split(/[，。；;\n]/u, 1)[0] || "参考图 " + clip.picture;
      return `<li><a class="studio-shot-card" href="${esc(url("board/" + n + "/" + (i + 1)))}" aria-label="镜 ${i + 1}，在拍摄中打开">
        <figure>${ref?.asset ? img(ref.asset) : '<span class="studio-shot-blank">没有参考图</span>'}</figure>
        <header><b>${pad(i + 1)}</b><span>${esc(title)}</span><span class="studio-shot-state" data-shot-state="${i}" hidden></span></header>
        <small>${time(clip.start)}–${time(clip.end)} · ${span.toFixed(1)} 秒${clip.plan?.entry ? " · " + esc(clip.plan.entry) : ""}${ref ? " · 图 " + clip.picture + " " + esc(ref.name) : ""}</small>
        <p>${esc(prompt(clip.prompt))}</p></a></li>`;
    }).join("")}</ol>`;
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
