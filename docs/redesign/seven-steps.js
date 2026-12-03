// 七步流程设计稿: the director desk's current line split into the seven approved steps
// (歌曲 → 方案 → 剧本 → 参考图 → 分镜 → 拍摄 → 成片), drawn with the app's own markup and CSS.
// What changes against the shipped five steps: 分镜, 拍摄 and 成片 become steps of their own,
// the 镜头表 / 时间线 switch goes away, and 创意 / 角色与场景 take back the names 方案 / 参考图.
"use strict";
const T = window.TREE;
const IMG = id => "../../data/mv2/assets/" + id;
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"})[c]);
const pad2 = n => String(n).padStart(2, "0");
const clock = t => pad2(Math.floor(t / 60)) + ":" + pad2(Math.floor(t % 60));
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;

const script = T.scripts.find(s => s.n === 5);
const direction = T.directions.find(d => d.id === script.direction);
const slots = script.slots.filter(x => x.asset);
const boards = T.boards.filter(b => b.script === script.n);

/* ───── Scenarios: how far the project has got ───── */
function scenario(name) {
  const base = boards.at(-1);
  const shots = status => base.shots.map((shot, i) => ({...shot, status: status(shot, i)}));
  switch (name) {
    case "none": return {board: null};
    case "fresh": return {board: {...base, shots: shots(() => "none")}};
    case "all": return {board: {...base, shots: shots(() => "done")}};
    case "stale": return {board: {...base, shots: base.shots}, stale: true};
    default: return {board: {...base, shots: base.shots}};
  }
}
let state = scenario("shooting");
const done = () => state.board ? state.board.shots.filter(x => x.status === "done").length : 0;

/* ───── Steps ───── */
const STEPS = [["audio", "歌曲"], ["directions", "方案"], ["script", "剧本"], ["refs", "参考图"],
  ["storyboard", "分镜"], ["board", "拍摄"], ["review", "成片"]];
function status(step) {
  const b = state.board, n = b?.shots.length || 0, k = done();
  switch (step) {
    case "audio": return {state: "done", sub: clock(T.duration)};
    case "directions": return {state: "done", sub: direction.title};
    case "script": return {state: "done", sub: script.title};
    case "refs": return {state: "done", sub: slots.length + " 张"};
    case "storyboard":
      return !b ? {state: "todo", sub: "未切镜"} : state.stale ? {state: "warn", sub: "参考图有改动"} : {state: "done", sub: n + " 镜"};
    case "board":
      return !b ? {state: "locked", sub: "先切分镜"} : k === n ? {state: "done", sub: n + " 镜都有成片"}
        : {state: k ? "partial" : "todo", sub: k + " / " + n + " 镜有成片"};
    case "review":
      return !k ? {state: "locked", sub: "先拍出一镜"} : {state: "todo", sub: k === n ? "可导出" : k + " / " + n + " 镜可导出"};
  }
}
const mark = (s, i) => s === "done" ? icon("check") : s === "warn" ? icon("alert") : s === "locked" ? icon("lock") : String(i + 1);
const stepsHtml = here => STEPS.map(([key, name], i) => {
  const s = status(key);
  return `<a class="studio-step is-${s.state}" href="#${key}" ${key === here ? 'aria-current="step"' : ""} title="${esc(name + " · " + s.sub)}">
    <span class="studio-step-mark">${mark(s.state, i)}</span><span class="studio-step-text"><b>${name}</b><small>${esc(s.sub)}</small></span></a>`;
}).join('<i class="studio-step-link" aria-hidden="true"></i>');

/* ───── Page parts ───── */
function head(title, {note = "", history = "", actions = "", next = null} = {}) {
  const nextLink = next ? `<a class="${next.secondary ? "secondary" : "primary"} studio-step-next" href="#${next.step}">${esc(next.label)}${icon("next")}</a>` : "";
  return `<header class="studio-step-head"><div class="studio-step-title"><h2>${title}</h2>${note ? `<span class="studio-step-note">${esc(note)}</span>` : ""}</div>
    <div class="studio-step-actions">${history ? `<button type="button" class="secondary studio-history-button">${icon("clock")}${esc(history)}</button>` : ""}${actions}${nextLink}</div></header>`;
}
const empty = (ic, title, text, step, label) => `<section class="studio-empty-step">${icon(ic)}<h2>${esc(title)}</h2>
  <p class="muted">${esc(text)}</p><div class="v2-tools"><a class="primary" href="#${step}">${esc(label)}</a></div></section>`;
const keep = (title, text) => `<div class="proto-keep"><b>沿用 · ${esc(title)}</b><p>${esc(text)}</p></div>`;
const STATE = {done: "已有成片", fail: "生成失败", run: "生成中"};
const shotImage = shot => IMG((slots[shot.picture - 1] || slots[0]).asset);
const track = (b, label) => `<ol class="proto-track" aria-label="${label}">${b.shots.map((shot, i) =>
  `<li class="is-${shot.status}" style="--w:${(shot.end - shot.start) / T.duration}"><b>${pad2(i + 1)}</b><small>${shot.status === "done" ? "成片" : STATE[shot.status] || "未拍"}</small></li>`).join("")}</ol>`;

const PAGES = {
  audio: () => head("歌曲", {note: "听感和歌词是方案与剧本的依据", next: {label: "下一步：方案", step: "directions"}})
    + keep("歌曲页", "波形、段落和歌词逐行，本次只改按钮文字「下一步：创意」→「下一步：方案」。"),
  directions: () => head("方案", {note: "当前剧本按「" + direction.title + "」来写", next: {label: "下一步：剧本", step: "script"}})
    + keep("方案页（原「创意」）", "候选方案的生成与阅读不变；页内出现的「创意」字样统一改为「方案」。"),
  script: () => head("剧本", {note: "按方案「" + direction.title + "」", history: "历史稿 · " + T.scripts.length, next: {label: "下一步：参考图", step: "refs"}})
    + keep("剧本页", "剧本阅读与编辑不变；锁定提示里的「角色与场景」改为「参考图」。"),

  refs() {
    const b = state.board;
    return head("参考图", {note: slots.length + " / " + slots.length + " 张 · 都已就绪", next: b && {label: "去分镜", step: "storyboard", secondary: true}})
      + `<div class="studio-prep"><section class="studio-prep-refs" aria-label="参考图">
          <ol class="studio-storyboard proto-slots">${slots.map((x, i) => `<li><div class="studio-shot-card"><figure><img src="${IMG(x.asset)}" alt=""></figure>
            <header><b>${pad2(i + 1)}</b><span>${esc(x.name)}</span></header></div></li>`).join("")}</ol></section>
        <aside class="studio-prep-side" aria-labelledby="prep-title"><header><h2 id="prep-title">切分镜头</h2>
          <p class="muted">按剧本和选中的参考图，把整首歌切成镜头，然后在「分镜」里检查每一镜。</p>
          ${b ? `<p class="proto-hint">这稿剧本已经切过 ${boards.length} 次镜头。再切一次会成为当前分镜，之前的在分镜的「切镜历史」里。</p>` : ""}</header>
          <ul class="studio-checks"><li class="is-ok">${icon("check")}<div><b>歌曲听感与歌词</b><small>${T.lyrics} 句歌词</small></div></li>
            <li class="is-ok">${icon("check")}<div><b>剧本</b><small>${script.sections.length} 段</small></div></li>
            <li class="is-ok">${icon("check")}<div><b>参考图</b><small>都已就绪 · ${slots.length} 张可用</small></div></li></ul>
          <div class="proto-form"><label><span>单镜最长</span><select><option>8 秒</option><option>10 秒</option></select></label>
            <label><span>额外要求</span><textarea rows="3" placeholder="例如：副歌每镜不超过 6 秒"></textarea></label>
            <a class="primary proto-go" href="#storyboard" data-cut>${icon("film")}${b ? "重新切镜" : "切分镜头"}</a></div>
        </aside></div>`;
  },

  storyboard() {
    const b = state.board;
    if (!b) return head("分镜") + empty("film", "还没有切分镜头", "在「参考图」里选好要用的图，按剧本把整首歌切成镜头。", "refs", "去参考图切镜");
    return head("分镜", {note: b.shots.length + " 镜 · 单镜 ≤ 8 秒", history: boards.length > 1 && "切镜历史 · " + boards.length,
        actions: boards.length > 1 ? "" : `<a class="secondary" href="#refs">重新切镜</a>`, next: {label: "下一步：拍摄", step: "board"}})
      + (state.stale ? `<p class="studio-line-note is-warn">${icon("alert")}<span>切镜之后，参考图又换过。已拍的镜头不受影响；想让所有镜头用新图，可以重新切镜。</span><a class="secondary" href="#refs">去参考图重新切镜</a></p>` : "")
      + `<ol class="studio-storyboard">${b.shots.map((shot, i) => `<li><a class="studio-shot-card" href="#board" aria-label="镜 ${i + 1}，在拍摄中打开">
          <figure><img src="${shotImage(shot)}" alt=""></figure>
          <header><b>${pad2(i + 1)}</b><span>${esc(shot.title)}</span>${STATE[shot.status] ? `<span class="studio-shot-state" data-state="${{done: "done", fail: "failed", run: "running"}[shot.status]}">${STATE[shot.status]}</span>` : ""}</header>
          <small>${clock(shot.start)}–${clock(shot.end)} · ${(shot.end - shot.start).toFixed(1)} 秒 · 图 ${shot.picture} ${esc((slots[shot.picture - 1] || slots[0]).name)}</small></a></li>`).join("")}</ol>`;
  },

  board() {
    const b = state.board;
    if (!b) return head("拍摄") + empty("film", "先切分镜头", "拍摄按分镜逐镜生成视频。", "storyboard", "去分镜");
    const left = b.shots.length - done();
    return head("拍摄", {note: done() + " / " + b.shots.length + " 镜有成片",
        actions: left ? `<button type="button" class="secondary">${icon("wand")}批量生成 ${left} 镜</button>` : "",
        next: done() ? {label: "下一步：成片", step: "review"} : null})
      + keep("拍摄时间线", "大预览 + 按歌曲时长排列的镜头时间线 + 当前镜检查器，内容不变。页头去掉「镜头表 / 时间线」切换：镜头表就是上一步「分镜」。")
      + track(b, "镜头时间线示意");
  },

  review() {
    const b = state.board;
    if (!done()) return head("成片") + empty("film", "还没有可用的成片", "至少有一镜成片后，可以在这里预览和导出。", "board", "去拍摄");
    return head("成片", {note: done() + " / " + b.shots.length + " 镜有成片"})
      + keep("导出成片页", "预览与导出不变。页头标题「导出成片」改为步骤名「成片」，去掉「返回拍摄」按钮，返回改用步骤条。")
      + track(b, "成片构成示意");
  },
};

// 切镜历史: the same menu the shipped desk shows, ending with 重新切镜.
const historyMenu = () => `<p>这稿剧本的切镜 · 选一次设为当前</p>${boards.slice().reverse().map((x, i) => {
    const here = x.n === state.board?.n;
    return `<a href="#storyboard" ${here ? 'aria-current="true"' : ""}>${here ? icon("check") : "<i></i>"}<span>第 ${boards.length - i} 次切镜</span>
      <small>${x.shots.length} 镜${x.n === 1 ? " · 参考图有改动" : ""}</small></a>`;
  }).join("")}<hr><a href="#refs">${icon("plus")}<span>重新切镜</span><small>在参考图</small></a>`;

/* ───── Shell ───── */
const route = () => { const r = location.hash.slice(1); return PAGES[r] ? r : "storyboard"; };
function render() {
  const here = route();
  document.getElementById("mv2-content").innerHTML = `<header class="studio-head">
      <nav class="studio-links" aria-label="位置"><a href="#">MV 导演台</a><span aria-hidden="true">/</span></nav>
      <div class="v2-project-title"><h1><a href="#">${esc(T.project)}</a></h1><button type="button" class="icon-button" title="修改项目名称" aria-label="修改项目名称">${icon("edit")}</button></div>
      <div class="studio-head-tools"><div class="studio-transport"><button class="icon-button" type="button" aria-label="播放原曲">${icon("play")}</button>
        <span class="studio-time">00:00 / ${clock(T.duration)}</span><input type="range" aria-label="原曲播放进度" min="0" max="93" value="0"></div>
        <button type="button" class="secondary" data-copy-project>${icon("copy")}复制为新项目</button></div></header>
    <nav class="studio-steps" aria-label="制作步骤">${stepsHtml(here)}</nav>
    <section class="v2-body" data-step="${here}">${PAGES[here]()}</section>
    <div class="studio-picker" popover>${historyMenu()}</div>`;
  document.title = STEPS.find(([k]) => k === here)[1] + " · 七步流程设计稿";
}

async function mountShell() {
  // Sidebar and icons come from the shipped page so the prototype never drifts from it.
  try {
    const doc = new DOMParser().parseFromString(await (await fetch("../../src/videoreplicator/static/index.html")).text(), "text/html");
    document.body.prepend(doc.querySelector("svg.sprite"));
    const sidebar = doc.querySelector("aside.sidebar");
    for (const link of sidebar.querySelectorAll(".nav-link")) link.classList.toggle("active", link.getAttribute("href") === "#mv-studio");
    for (const link of sidebar.querySelectorAll("a")) link.setAttribute("href", "#");
    document.getElementById("app-shell").prepend(sidebar);
  } catch { document.body.classList.add("proto-no-shell"); }
}

document.getElementById("scenario").onchange = event => { state = scenario(event.target.value); render(); };
document.getElementById("theme").onclick = () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
};
document.addEventListener("click", event => {
  // 切分镜头 in the prototype simply lands on a fresh shot list.
  if (event.target.closest("[data-cut]")) { state = scenario("fresh"); document.getElementById("scenario").value = "fresh"; }
  if (event.target.closest('a[href="#"]')) event.preventDefault();
  const history = event.target.closest(".studio-history-button"), menu = document.querySelector(".studio-picker");
  if (history) {
    const rect = history.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(innerWidth - 344, rect.right - 336)) + "px";
    menu.style.top = rect.bottom + 4 + "px";
    menu.showPopover();
  } else if (event.target.closest(".studio-picker a")) menu.hidePopover();
});
addEventListener("hashchange", render);
mountShell().then(render);
