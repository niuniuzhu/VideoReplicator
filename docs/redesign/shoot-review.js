// 拍摄 / 成片分工设计稿. The two steps used to share one layout (preview, shot timeline,
// right panel) and differed only in the right panel. Here each gets one job:
//   拍摄 — one shot at a time: generate takes, pick the take the cut uses.
//   成片 — the whole song: play the cut exactly as it will export, see what is missing,
//          check the junctions, export. It changes no shot; every fix links back to 拍摄.
"use strict";
const D = window.SR;
const IMG = id => "../../data/mv2/assets/" + id;
const SONG = "../../data/mv2/ebbc4ac547d943a0ac4c8e18e4d32848/song.mp3";
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"})[c]);
const pad2 = n => String(n).padStart(2, "0");
const clock = t => pad2(Math.floor(t / 60)) + ":" + pad2(Math.floor(t % 60));
const tc = t => clock(t) + "." + Math.floor((t % 1) * 10);
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const shotNo = i => pad2(i + 1);
const pct = t => (t / D.duration * 100).toFixed(3) + "%";
const span = c => c.end - c.start;

/* ───── Scenario: how far shooting has got ───── */
const PLAN = ["done", "done", "none", "failed", "done", "running", "none"];
const TAKES = [1, 2, 1, 1, 3, 1, 1];
const CHOSEN = {1: 2, 4: 2};
let shots = [];
function scenario(name) {
  shots = D.clips.map((clip, i) => {
    const status = name === "all" ? "done" : name === "fresh" ? "none" : PLAN[i];
    const takes = status === "done" ? TAKES[i] : status === "running" ? TAKES[i] - 1 : 0;
    return {...clip, i, status, takes, chosen: takes ? Math.min(CHOSEN[i] || takes, takes) : 0};
  });
}
scenario("shooting");
const S = {view: "review", shot: 2, t: 0, playing: false, gaps: "still", quality: "upscale", export: null};
const done = () => shots.filter(s => s.status === "done").length;
const at = t => Math.max(0, shots.findIndex(s => t >= s.start && t < s.end) === -1 ? shots.length - 1 : shots.findIndex(s => t >= s.start && t < s.end));
const ref = s => D.refs[s.picture - 1];
const named = s => [...new Set([...s.prompt.matchAll(/图 (\d+)/g)].map(m => Number(m[1])))].filter(n => D.refs[n - 1]);
const STATUS = {done: "已有成片", running: "生成中", failed: "生成失败", none: "未拍"};

/* ───── Steps (the app's own markup) ───── */
const STEPS = [["audio", "歌曲"], ["directions", "方案"], ["script", "剧本"], ["refs", "参考图"],
  ["storyboard", "分镜"], ["board", "拍摄"], ["review", "成片"]];
function stepStatus(step) {
  const n = shots.length, k = done();
  return {
    audio: {state: "done", sub: clock(D.duration)},
    directions: {state: "done", sub: "这次把自己拍进去"},
    script: {state: "done", sub: "这次把自己拍进去"},
    refs: {state: "done", sub: D.refs.length + " 张"},
    storyboard: {state: "done", sub: n + " 镜"},
    board: k === n ? {state: "done", sub: n + " 镜都有成片"} : {state: k ? "partial" : "todo", sub: k + " / " + n + " 镜有成片"},
    review: {state: "todo", sub: k === n ? "可导出" : n - k + " 镜缺片"},
  }[step];
}
const mark = (s, i) => s === "done" ? icon("check") : s === "warn" ? icon("alert") : String(i + 1);
const stepsHtml = here => STEPS.map(([key, name], i) => {
  const s = stepStatus(key);
  const href = key === "board" ? "#board/" + (S.shot + 1) : key === "review" ? "#review" : "#";
  return `<a class="studio-step is-${s.state}" href="${href}" ${key === here ? 'aria-current="step"' : ""} title="${esc(name + " · " + s.sub)}">
    <span class="studio-step-mark">${mark(s.state, i)}</span><span class="studio-step-text"><b>${name}</b><small>${esc(s.sub)}</small></span></a>`;
}).join('<i class="studio-step-link" aria-hidden="true"></i>');

function head(title, {note = "", actions = "", next = null} = {}) {
  const nextLink = next ? `<a class="${next.secondary ? "secondary" : "primary"} studio-step-next" href="${next.href}">${esc(next.label)}${icon("next")}</a>` : "";
  return `<header class="studio-step-head"><div class="studio-step-title"><h2>${title}</h2>${note ? `<span class="studio-step-note">${note}</span>` : ""}</div>
    <div class="studio-step-actions">${actions}${nextLink}</div></header>`;
}

/* ───── Shared: the song timeline ───── */
const WAVE = Array.from({length: 260}, (_, i) => {
  const t = i / 260, body = .35 + .45 * Math.sin(Math.PI * Math.min(1, t * 1.6)) * (t > .3 && t < .34 ? .4 : 1);
  return Math.max(.08, Math.min(1, body * (.55 + .45 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * .37)))));
});
const waveSvg = () => `<svg viewBox="0 0 260 20" preserveAspectRatio="none" aria-hidden="true">${WAVE.map((h, i) =>
  `<rect x="${i}" y="${((1 - h) * 10).toFixed(2)}" width=".62" height="${(h * 20).toFixed(2)}"/>`).join("")}</svg>`;

function seams() {
  return shots.slice(0, -1).map((a, i) => {
    const b = shots[i + 1];
    const ok = a.status === "done" && b.status === "done";
    return {i, a, b, ok, at: a.end, cont: b.entry === "同镜续段"};
  });
}

function timeline(mode) {
  const ticks = Array.from({length: Math.floor(D.duration / 10) + 1}, (_, k) => `<span style="left:${pct(k * 10)}">${clock(k * 10)}</span>`).join("");
  const clips = shots.map(s => {
    const r = ref(s), current = mode === "select" && s.i === S.shot;
    return `<button type="button" class="sr-clip is-${s.status}${current ? " is-current" : ""}" data-clip="${s.i}" style="left:${pct(s.start)};width:${pct(span(s))}"
      aria-label="镜 ${shotNo(s.i)} · ${esc(s.title)} · ${STATUS[s.status]}"${current ? ' aria-current="true"' : ""}>
      <img src="${IMG(r.asset)}" alt=""><b>${shotNo(s.i)}</b><small>${esc(s.title)}</small></button>`;
  }).join("");
  const marks = mode === "play" ? seams().map(j => `<button type="button" class="sr-seam${j.ok ? " is-ok" : ""}${j.cont ? " is-cont" : ""}" data-seam="${j.i}"
      style="left:${pct(j.at)}" title="接点 ${shotNo(j.i)} → ${shotNo(j.i + 1)}${j.cont ? " · 同镜续段" : ""} · ${j.ok ? "可预览" : "等两边都有成片"}"
      aria-label="接点 ${shotNo(j.i)} → ${shotNo(j.i + 1)}"></button>`).join("") : "";
  const lyrics = D.lyrics.map(l => `<span style="left:${pct(l.start)};width:${pct(l.end - l.start)}" title="${esc(l.text)}">${esc(l.text)}</span>`).join("");
  const tools = mode === "select"
    ? `<label class="sr-filter">显示<select><option>全部</option><option>待生成</option><option>生成中</option><option>已有成片</option><option>失败</option></select></label>
       <span class="sr-legend"><i class="is-done"></i>已有成片<i class="is-running"></i>生成中<i class="is-failed"></i>失败<i class="is-none"></i>未拍</span>`
    : `<span class="sr-hint">点任意位置，从那一刻播放</span>
       <span class="sr-legend"><i class="is-done"></i>成片<i class="is-standin"></i>代替画面<i class="is-seam"></i>可预览的接点</span>`;
  return `<section class="sr-timeline" data-mode="${mode}" aria-label="时间线" ${mode === "select" ? 'data-keep="沿用 · 时间线"' : 'data-change="时间线改为播放用：点哪儿播哪儿，标出接点"'}>
    <header><h3>时间线 · ${shots.length} 镜</h3>${tools}<span class="sr-zoom" role="group" aria-label="缩放"><button type="button" class="is-on">适应</button><button type="button">2×</button><button type="button">4×</button></span></header>
    <div class="sr-lanes">
      <span class="sr-lane-label sr-ruler-label" aria-hidden="true"></span><div class="sr-area sr-ruler" aria-hidden="true">${ticks}</div>
      <span class="sr-lane-label">${mode === "select" ? "镜头" : "画面"}</span><div class="sr-area sr-clips">${clips}${marks}</div>
      <span class="sr-lane-label">歌词</span><div class="sr-area sr-lyrics">${lyrics}</div>
      <span class="sr-lane-label">音频</span><div class="sr-area sr-wave">${waveSvg()}<div class="sr-played">${waveSvg()}</div></div>
      <i class="sr-playhead" aria-hidden="true"></i>
    </div></section>`;
}

/* ───── 拍摄: one shot at a time ───── */
function takesHtml(s) {
  const tiles = [];
  if (s.status === "running" || s.generating) tiles.push(`<span class="sr-take is-running"><span class="sr-spin" aria-hidden="true"></span><b>V${s.takes + 1}</b><small>生成中</small></span>`);
  for (let v = s.takes; v >= 1; v--) {
    const chosen = v === s.chosen;
    tiles.push(`<button type="button" class="sr-take${chosen ? " is-chosen" : ""}" role="radio" aria-checked="${chosen}" data-take="${v}">
      <img src="${IMG(ref(s).asset)}" alt=""><b>V${v}</b><small>${chosen ? "成片用这版" : v === s.takes ? "最新" : "&nbsp;"}</small></button>`);
  }
  const empty = s.status === "failed" ? `<p class="sr-takes-empty is-failed">${icon("alert")}上次生成失败：参考图过多被拒。在右侧调整后重新生成。</p>`
    : !tiles.length ? `<p class="sr-takes-empty">还没有版本。在右侧生成后，版本会排在这里。</p>` : "";
  return `<div class="sr-takes" data-change="新：版本条，替代原「历史版本」下拉">
    <div class="sr-takes-head"><h3>版本</h3><span class="muted">${s.takes ? "成片按选中的版本合成" : ""}</span></div>
    ${tiles.length ? `<div class="sr-take-list" role="radiogroup" aria-label="镜 ${shotNo(s.i)} 的版本">${tiles.join("")}</div>` : ""}${empty}</div>`;
}

function shootView() {
  const s = shots[S.shot], r = ref(s), k = done(), n = shots.length;
  const running = shots.filter(x => x.status === "running" || x.generating).length;
  const names = named(s);
  const chip = s.status === "done" ? `V${s.chosen} · 成片用这版${s.generating ? " · 新版本生成中" : ""}` : s.status === "running" ? "生成中 · 显示主参考图" : s.status === "failed" ? "生成失败 · 显示主参考图" : "未拍 · 显示主参考图";
  const html = head("拍摄", {
    note: `镜 ${shotNo(S.shot)} / ${pad2(n)} · ${esc(s.title)}`,
    actions: `<span class="sr-head-tools" data-change="从成片的「制作设置」移来"><button type="button" class="secondary">批量生成视频</button>
      <button type="button" class="secondary">${icon("clock")}生成队列${running ? " · " + running : ""}</button></span>`,
    next: {label: "下一步：成片", href: "#review", secondary: k < n},
  }) + `<div class="sr-work sr-shoot">
    <aside class="sr-bin" aria-label="素材" data-keep="沿用 · 素材栏">
      <header><h3>素材 · ${D.refs.length}</h3><small class="muted">镜 ${shotNo(S.shot)} 点名 ${names.length} 张</small></header>
      <ul>${D.refs.map((x, j) => `<li class="${j + 1 === s.picture ? "is-main" : names.includes(j + 1) ? "is-named" : ""}">
        <img src="${IMG(x.asset)}" alt=""><span><b>${j + 1}</b>${esc(x.name)}</span>${j + 1 === s.picture ? "<small>主参考</small>" : names.includes(j + 1) ? "<small>已点名</small>" : ""}</li>`).join("")}</ul>
    </aside>
    <section class="sr-stage" aria-label="镜 ${shotNo(S.shot)} 预览">
      <div class="sr-frame${s.status === "done" ? "" : " is-ref"}"><img src="${IMG(r.asset)}" alt="镜 ${shotNo(S.shot)} 画面"><span class="sr-chip">${chip}</span></div>
      ${takesHtml(s)}
      <div class="sr-transport">
        <button type="button" class="icon-button" data-shot-step="-1" aria-label="上一镜"${S.shot ? "" : " disabled"}>${icon("prev")}</button>
        <button type="button" class="sr-play" data-play aria-label="${S.playing ? "暂停" : "播放本镜"}">${icon(S.playing ? "pause" : "play")}</button>
        <button type="button" class="icon-button" data-shot-step="1" aria-label="下一镜"${S.shot < n - 1 ? "" : " disabled"}>${icon("next")}</button>
        <span class="sr-time" data-time>${tc(S.t)} / ${tc(s.end)}</span><span class="muted">镜内 ${(S.t - s.start).toFixed(1)} / ${span(s).toFixed(1)} 秒</span>
        <button type="button" class="text-button sr-loop" aria-pressed="true">${icon("refresh")}循环本镜</button>
      </div>
    </section>
    <aside class="sr-inspector" aria-label="镜 ${shotNo(S.shot)}" data-keep="沿用 · 镜头检视器">
      <header><div><h3>分镜 ${S.shot + 1} · ${esc(s.title)}</h3><small class="muted">${tc(s.start)}–${tc(s.end)} · ${span(s).toFixed(2)} 秒 · ${esc(s.entry)}</small></div>
        <button type="button" class="primary" data-generate${s.status === "running" || s.generating ? " disabled" : ""}>${s.status === "running" || s.generating ? "生成中…" : s.takes ? "再生成一版" : "生成视频"}</button></header>
      <section><h4>提示词点名 · ${names.length} 张</h4><p class="muted">生成时发送 ${D.refs.length} 张参考图，没点名的 ${D.refs.length - names.length} 张也会一起发给模型。</p>
        <div class="sr-named">${names.map(j => `<figure><img src="${IMG(D.refs[j - 1].asset)}" alt=""><figcaption>${j === s.picture ? "主参考 · " : ""}${esc(D.refs[j - 1].name)}</figcaption></figure>`).join("")}</div></section>
      <section><h4>分镜提示词</h4><p class="sr-prompt">${esc(s.prompt)}</p></section>
    </aside>
    ${timeline("select")}
  </div>`;
  return html;
}

/* ───── 成片: the whole song, exactly as it will export ───── */
function programHtml() {
  const i = at(S.t), s = shots[i], r = ref(s), has = s.status === "done";
  const slate = `<span class="sr-slate"><b>镜 ${shotNo(i)}</b>${esc(s.title)}${has ? ` · V${s.chosen}` : ""}</span>`;
  let body;
  if (has) body = `<img src="${IMG(r.asset)}" alt="镜 ${shotNo(i)} 成片">`;
  else if (S.gaps === "still") body = `<img src="${IMG(r.asset)}" alt="镜 ${shotNo(i)} 参考图静帧"><span class="sr-standin">${icon("image")}缺片 · 导出时用参考图静帧代替</span>`;
  else if (S.gaps === "black") body = `<span class="sr-standin is-center">${icon("film")}缺片 · 导出时这 ${span(s).toFixed(1)} 秒是黑场</span>`;
  else body = `<span class="sr-standin is-center">${icon("next")}缺片 · 导出时跳过这一镜，全片短 ${span(s).toFixed(1)} 秒</span>`;
  return `<div class="sr-frame is-program${has ? "" : " is-gap is-" + S.gaps}" data-program>${body}${slate}<span class="sr-tc" data-time>${tc(S.t)}</span></div>`;
}

function deliverHtml() {
  const k = done(), n = shots.length, missing = shots.filter(s => s.status !== "done");
  const covered = shots.filter(s => s.status === "done").reduce((a, s) => a + span(s), 0);
  const fill = {still: "用参考图静帧", black: "用黑场", skip: "跳过"}[S.gaps];
  const length = S.gaps === "skip" ? D.duration - missing.reduce((a, s) => a + span(s), 0) : D.duration;
  const joins = seams(), ready = joins.filter(j => j.ok), waiting = joins.filter(j => !j.ok), waitingCont = waiting.filter(j => j.cont);
  const ex = S.export;
  return `<aside class="sr-deliver" aria-label="交付" data-change="右栏只管交付">
    <section class="sr-gaps"><h3>完成度<small class="muted">成片覆盖 ${clock(covered)} / ${clock(D.duration)}</small></h3>
      <p class="sr-count"><b>${k}</b><span>/ ${n} 镜有成片</span></p>
      <div class="sr-meter" role="img" aria-label="成片覆盖 ${covered.toFixed(1)} / ${D.duration.toFixed(1)} 秒"><i style="width:${(covered / D.duration * 100).toFixed(1)}%"></i></div>
      ${!k ? `<p class="sr-join-rest">还没有镜头拍出成片。现在导出，得到的是一段按歌曲剪好的参考图动态分镜。</p>` : ""}
      ${missing.length ? `<h4>待补 · ${missing.length} 镜</h4><ul>${missing.map(s => `<li data-state="${s.status}">
        <button type="button" class="sr-row" data-seek="${s.start}" title="从镜 ${shotNo(s.i)} 播放 · ${span(s).toFixed(1)} 秒"><b>${shotNo(s.i)}</b><span>${esc(s.title)}</span><small>${STATUS[s.status]}</small></button>
        <a href="#board/${s.i + 1}" aria-label="去拍摄镜 ${shotNo(s.i)}">去拍摄 ›</a></li>`).join("")}</ul>`
        : `<p class="sr-allgood">${icon("check")}${n} 镜都有成片，导出的全片不含代替画面。</p>`}</section>
    <section class="sr-joins"><h3>接点 · ${joins.length} 处<small class="muted">${ready.length ? ready.length + " 处可预览" : "两边都有成片才能预览"}</small></h3>
      ${ready.length ? `<ul>${ready.map(j => `<li><span class="sr-dot" aria-hidden="true"></span><span><b>${shotNo(j.i)} → ${shotNo(j.i + 1)}</b>${j.cont ? "<em>同镜续段</em>" : ""}</span>
        <small>${tc(j.at)}</small><button type="button" class="secondary" data-seam="${j.i}">预览</button></li>`).join("")}</ul>` : ""}
      ${waiting.length ? `<p class="sr-join-rest">${ready.length ? "另 " : ""}${waiting.length} 处要等两边都有成片才能预览${waitingCont.length ? `；其中 ${waitingCont.map(j => shotNo(j.i) + " → " + shotNo(j.i + 1)).join("、")} 是同镜续段，拍好后先看这几处` : ""}。</p>` : ""}</section>
    <section class="sr-export"><h3>导出全片</h3>
      <label class="sr-field">画质<select data-quality><option value="upscale"${S.quality === "upscale" ? " selected" : ""}>优先超分</option><option value="original"${S.quality === "original" ? " selected" : ""}>全部原片</option></select></label>
      <fieldset class="sr-field"><legend>缺片处理</legend><div class="sr-seg">${[["still", "参考图静帧"], ["black", "黑场"], ["skip", "跳过"]].map(([v, l]) =>
        `<label><input type="radio" name="gaps" value="${v}"${S.gaps === v ? " checked" : ""}><span>${l}</span></label>`).join("")}</div></fieldset>
      <p class="muted sr-export-sum">${missing.length ? missing.length + " 镜缺片" + fill + "，预览窗里看到的就是导出效果" : n + " 镜都用成片"} · 时长 ${clock(length)}</p>
      <button type="button" class="primary" data-export${ex && ex.p < 100 ? " disabled" : ""}>${icon("download")}${ex && ex.p < 100 ? "正在合并… " + ex.p + "%" : "合并导出全片"}</button>
      <p role="status" class="sr-export-status">${ex && ex.p >= 100 ? icon("check") + "已导出「" + esc(D.project) + "_分镜V1.mp4」· " + clock(ex.length) : ""}</p></section>
  </aside>`;
}

function reviewView() {
  const k = done(), n = shots.length;
  const nextGap = shots.find(s => s.status !== "done" && s.start > S.t + .05) || shots.find(s => s.status !== "done");
  return head("成片", {note: `整首 ${clock(D.duration)} · 按各镜选中的版本合成`}) + `<div class="sr-work sr-review">
    <section class="sr-program" aria-label="全片预览" data-change="预览窗改为连续播放整首；缺片处显示导出时的代替画面">
      ${programHtml()}
      <div class="sr-transport">
        <button type="button" class="icon-button" data-jump="-1" aria-label="上一镜开头">${icon("prev")}</button>
        <button type="button" class="sr-play" data-play aria-label="${S.playing ? "暂停" : "播放全片"}">${icon(S.playing ? "pause" : "play")}</button>
        <button type="button" class="icon-button" data-jump="1" aria-label="下一镜开头">${icon("next")}</button>
        <span class="sr-time"><span data-time>${tc(S.t)}</span> / ${tc(D.duration)}</span>
        <span class="muted sr-now" data-now>镜 ${shotNo(at(S.t))} / ${pad2(n)}</span>
        <span class="sr-spacer"></span>
        <button type="button" class="text-button" data-seek="0">从头看</button>
        ${k && k < n ? `<button type="button" class="text-button" data-seek="${nextGap.start}">下一处缺片 · 镜 ${shotNo(nextGap.i)} ›</button>` : ""}
      </div>
    </section>
    ${deliverHtml()}
    ${timeline("play")}
  </div>`;
}

/* ───── Shell ───── */
function route() {
  const [view, n] = location.hash.slice(1).split("/");
  if (view === "board") { S.view = "board"; if (n) S.shot = Math.min(shots.length - 1, Math.max(0, Number(n) - 1)); }
  else S.view = "review";
}
function render() {
  const here = S.view;
  if (here === "board" && (S.t < shots[S.shot].start || S.t >= shots[S.shot].end)) S.t = shots[S.shot].start;
  document.getElementById("mv2-content").innerHTML = `<header class="studio-head">
      <nav class="studio-links" aria-label="位置"><a href="#">MV 导演台</a><span aria-hidden="true">/</span></nav>
      <div class="v2-project-title"><h1><a href="#">${esc(D.project)}</a></h1><button type="button" class="icon-button" title="修改项目名称" aria-label="修改项目名称">${icon("edit")}</button></div>
      <div class="studio-head-tools"><div class="studio-transport"><button class="icon-button" type="button" aria-label="播放原曲">${icon("play")}</button>
        <span class="studio-time">00:00 / ${clock(D.duration)}</span><input type="range" aria-label="原曲播放进度" min="0" max="93" value="0"></div>
        <button type="button" class="secondary">${icon("copy")}复制为新项目</button></div></header>
    <nav class="studio-steps" aria-label="制作步骤">${stepsHtml(here)}</nav>
    <section class="v2-body sr-body" data-step="proto-${here}">${here === "board" ? shootView() : reviewView()}</section>
    <dialog class="sr-dialog" aria-labelledby="sr-dialog-title"></dialog>
    <p class="sr-toast" role="status" aria-live="polite"></p>`;
  document.title = (here === "board" ? "拍摄" : "成片") + " · 拍摄 / 成片分工设计稿";
  tick();
}

// Time-dependent bits change without a full render, so playback stays smooth.
let shown = -1;
function tick() {
  const root = document.getElementById("mv2-content");
  for (const lanes of root.querySelectorAll(".sr-lanes")) lanes.style.setProperty("--x", S.t / D.duration);
  if (S.view === "review") {
    const i = at(S.t);
    if (i !== shown) { const frame = root.querySelector("[data-program]"); if (frame) frame.outerHTML = programHtml(); shown = i;
      const now = root.querySelector("[data-now]"); if (now) now.textContent = `镜 ${shotNo(i)} / ${pad2(shots.length)}`; }
    for (const time of root.querySelectorAll("[data-time]")) time.textContent = tc(S.t);
  } else {
    const s = shots[S.shot], time = root.querySelector("[data-time]");
    if (time) time.textContent = tc(S.t) + " / " + tc(s.end);
    const inner = root.querySelector(".sr-transport .muted");
    if (inner) inner.textContent = `镜内 ${(S.t - s.start).toFixed(1)} / ${span(s).toFixed(1)} 秒`;
  }
}

/* ───── Playback: the real song drives the playhead when it can load ───── */
const audio = new Audio(SONG);
let last = 0, raf = 0, silent = false;
audio.preload = "auto";
function loop() {
  if (!S.playing) return;
  const now = performance.now();
  // The clock drives the playhead; the song only follows it, so a slow load never stalls the page.
  S.t += (now - (last || now)) / 1000;
  last = now;
  if (!silent && !audio.paused && audio.readyState >= 3 && Math.abs(audio.currentTime - S.t) > .3) audio.currentTime = S.t;
  if (S.view === "board") {
    const s = shots[S.shot];
    if (S.t >= s.end) { S.t = s.start; if (!silent) audio.currentTime = s.start; }
  } else if (S.t >= D.duration) { S.t = D.duration - .01; stop(); }
  tick();
}
function start() {
  S.playing = true; last = 0; silent = false;
  audio.currentTime = S.t;
  audio.play().catch(() => { silent = true; });
  clearInterval(raf);
  raf = setInterval(loop, 50);
  setPlayIcons();
}
function stop() { S.playing = false; audio.pause(); clearInterval(raf); setPlayIcons(); }
function setPlayIcons() {
  for (const b of document.querySelectorAll("[data-play]")) { b.innerHTML = icon(S.playing ? "pause" : "play"); b.setAttribute("aria-label", S.playing ? "暂停" : S.view === "board" ? "播放本镜" : "播放全片"); }
}
function seek(t) { S.t = Math.max(0, Math.min(D.duration - .01, t)); if (S.playing && !silent) audio.currentTime = S.t; tick(); }

function toast(text) {
  const el = document.querySelector(".sr-toast");
  el.textContent = text; el.classList.add("is-on");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.remove("is-on"), 2600);
}

function previewSeam(i) {
  const j = seams()[i], dialog = document.querySelector(".sr-dialog");
  dialog.innerHTML = `<header class="dialog-heading"><h2 id="sr-dialog-title">接点预览 · 镜 ${shotNo(j.i)} → ${shotNo(j.i + 1)}</h2>
    <button type="button" class="secondary" data-close>关闭</button></header>
    ${j.ok ? `<div class="sr-seam-pair"><figure><img src="${IMG(ref(j.a).asset)}" alt=""><figcaption>镜 ${shotNo(j.i)} 结尾 · V${j.a.chosen}</figcaption></figure>
      <figure><img src="${IMG(ref(j.b).asset)}" alt=""><figcaption>镜 ${shotNo(j.i + 1)} 开头 · V${j.b.chosen}</figcaption></figure></div>
      <p class="muted">实际会循环播放接点 ${tc(j.at)} 前后各一秒${j.cont ? "。这是同镜续段，人物位置和光线应当连得上" : ""}。不满意就回拍摄重拍其中一镜。</p>
      <div class="v2-tools"><a class="secondary" href="#board/${j.i + 1}">去拍摄镜 ${shotNo(j.i)}</a><a class="secondary" href="#board/${j.i + 2}">去拍摄镜 ${shotNo(j.i + 1)}</a></div>`
      : `<p class="muted">镜 ${shotNo(j.i)} 和镜 ${shotNo(j.i + 1)} 都有成片后才能预览这个接点。</p>`}`;
  dialog.showModal();
}

document.addEventListener("click", event => {
  const t = event.target;
  if (t.closest('a[href="#"]')) { event.preventDefault(); toast("设计稿只画了拍摄和成片两步"); return; }
  if (t.closest("[data-close]")) { t.closest("dialog").close(); return; }
  const play = t.closest("[data-play]");
  if (play) {
    if (S.playing) stop();
    else { if (S.view === "review" && S.t >= D.duration - .05) S.t = 0; start(); }
    return;
  }
  const step = t.closest("[data-shot-step]");
  if (step) { stop(); location.hash = "board/" + (S.shot + 1 + Number(step.dataset.shotStep)); return; }
  const jump = t.closest("[data-jump]");
  if (jump) { const i = at(S.t), d = Number(jump.dataset.jump); const target = d < 0 ? (S.t - shots[i].start > 1 ? i : i - 1) : i + 1;
    if (shots[target]) seek(shots[target].start); return; }
  const seekTo = t.closest("[data-seek]");
  if (seekTo) { seek(Number(seekTo.dataset.seek)); return; }
  const take = t.closest("[data-take]");
  if (take) { const s = shots[S.shot], v = Number(take.dataset.take); if (v !== s.chosen) { s.chosen = v; render(); toast(`镜 ${shotNo(S.shot)} 的成片改用 V${v}`); } return; }
  if (t.closest("[data-generate]")) { const s = shots[S.shot]; if (s.takes) s.generating = true; else s.status = "running"; render(); toast(`镜 ${shotNo(S.shot)} 已加入生成队列`); return; }
  const seam = t.closest("[data-seam]");
  if (seam) { previewSeam(Number(seam.dataset.seam)); return; }
  const clip = t.closest("[data-clip]");
  if (S.view === "board" && clip) { stop(); location.hash = "board/" + (Number(clip.dataset.clip) + 1); return; }
  const area = t.closest(".sr-timeline[data-mode=play] .sr-area");
  if (area) { const r = area.getBoundingClientRect(); seek((event.clientX - r.left) / r.width * D.duration); return; }
  if (t.closest("[data-export]")) { exportCut(); return; }
});

document.addEventListener("change", event => {
  const t = event.target;
  if (t.name === "gaps") { S.gaps = t.value; S.export = null; shown = -1; refreshDeliver(); tick(); }
  if (t.matches("[data-quality]")) { S.quality = t.value; S.export = null; refreshDeliver(); }
});
function refreshDeliver() {
  const panel = document.querySelector(".sr-deliver");
  if (!panel) return;
  const scroll = panel.scrollTop;
  panel.outerHTML = deliverHtml();
  document.querySelector(".sr-deliver").scrollTop = scroll;
}
function exportCut() {
  const missing = shots.filter(s => s.status !== "done");
  const length = S.gaps === "skip" ? D.duration - missing.reduce((a, s) => a + span(s), 0) : D.duration;
  S.export = {p: 0, length};
  const step = () => {
    S.export.p = Math.min(100, S.export.p + 9);
    refreshDeliver();
    if (S.export.p < 100) setTimeout(step, 160);
  };
  step();
}

document.getElementById("scenario").onchange = event => { stop(); scenario(event.target.value); S.export = null; shown = -1; render(); };
document.getElementById("marks").onchange = event => document.body.classList.toggle("proto-marks", event.target.checked);
document.body.classList.add("proto-marks");
document.getElementById("theme").onclick = () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
};
addEventListener("hashchange", () => { stop(); route(); shown = -1; render(); });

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
route();
S.t = S.view === "board" ? shots[S.shot].start : 0;
mountShell().then(render);
