// 拍摄 / 成片布局拉开 · 设计稿.
// Both steps used to be "preview + multi-lane timeline + right panel" and differed only in
// the right panel. Here each layout follows its job:
//   拍摄 · 剪辑台 — one shot, many takes: takes column | stage | inspector, full timeline below
//                   (shots / lyrics / audio lanes, one selection, snapping, export / reshoot).
//   成片 · 放映室 — the whole song: a dark screening monitor with lyrics as subtitles, a single
//                   reel strip under it that is also the scrubber, and a full-height delivery
//                   column (完成度 · 待补 · 接点 · 导出). No lanes, no selection, no generation.
"use strict";
const D = window.SR;
const IMG = id => "../../data/mv2/assets/" + id;
const SONG = "../../data/mv2/ebbc4ac547d943a0ac4c8e18e4d32848/song.mp3";
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"})[c]);
const pad2 = n => String(n).padStart(2, "0");
const clock = t => pad2(Math.floor(t / 60)) + ":" + pad2(Math.floor(t % 60));
const tc = t => clock(t) + "." + Math.floor((t % 1) * 10);
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const no = i => pad2(i + 1);
const pct = t => (t / D.duration * 100).toFixed(3) + "%";
const span = c => c.end - c.start;

/* ───── Scenario ───── */
const PLAN = ["done", "done", "done", "failed", "done", "running", "none"];
const TAKES = [1, 2, 3, 1, 2, 1, 0];
const CHOSEN = {1: 2, 2: 2, 4: 1};
const STAMP = ["12-04 21:10", "12-05 09:42", "12-05 10:15", "12-05 14:03", "12-05 14:20"];
let shots = [];
function scenario(name) {
  shots = D.clips.map((clip, i) => {
    const status = name === "all" ? "done" : name === "fresh" ? "none" : PLAN[i];
    const takes = status === "done" ? Math.max(1, TAKES[i]) : status === "failed" ? 1 : 0;
    const chosen = status === "done" ? Math.min(CHOSEN[i] || takes, takes) : 0;
    return {...clip, i, status, takes, chosen, viewed: takes ? takes : 0, generating: status === "running"};
  });
}
scenario("shooting");
const S = {view: "board", shot: 2, t: 0, playing: false, gaps: "still", quality: "upscale", export: null,
  tab: "shot", compare: false, snap: true, range: null};
const done = () => shots.filter(s => s.status === "done").length;
const at = t => { const i = shots.findIndex(s => t >= s.start && t < s.end); return i < 0 ? shots.length - 1 : i; };
const ref = s => D.refs[s.picture - 1];
// Vary the take thumbnails so versions read as different footage.
// Scene-like pictures only (6 矮墙旁, 5 招手, 4 空球场, 7 录制起点, 2 旧影像); the character sheets would not read as footage.
const SCENES = [5, 4, 3, 6, 1];
const takeImg = (s, v) => IMG(D.refs[SCENES[(s.i * 2 + v) % SCENES.length]].asset);
const named = s => [...new Set([...s.prompt.matchAll(/图 ?(\d+)/g)].map(m => Number(m[1])))].filter(n => D.refs[n - 1]);
const STATUS = {done: "已有成片", running: "生成中", failed: "生成失败", none: "未拍"};
const lyricAt = t => D.lyrics.find(l => t >= l.start && t < l.end);

/* ───── Steps and step head (the app's own markup) ───── */
const STEPS = [["audio", "歌曲"], ["directions", "方案"], ["script", "剧本"], ["refs", "参考图"],
  ["storyboard", "分镜"], ["board", "拍摄"], ["review", "成片"]];
function stepStatus(step) {
  const n = shots.length, k = done();
  return {
    audio: {state: "done", sub: clock(D.duration)}, directions: {state: "done", sub: "这次把自己拍进去"},
    script: {state: "done", sub: "这次把自己拍进去"}, refs: {state: "done", sub: D.refs.length + " 张"},
    storyboard: {state: "done", sub: n + " 镜"},
    board: k === n ? {state: "done", sub: n + " 镜都有成片"} : {state: k ? "partial" : "todo", sub: k + " / " + n + " 镜有成片"},
    review: {state: "todo", sub: k === n ? "可导出" : n - k + " 镜缺片"},
  }[step];
}
const mark = (s, i) => s === "done" ? icon("check") : String(i + 1);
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

/* ───── Waveform ───── */
const WAVE = Array.from({length: 260}, (_, i) => {
  const t = i / 260, body = .35 + .45 * Math.sin(Math.PI * Math.min(1, t * 1.6)) * (t > .3 && t < .34 ? .4 : 1);
  return Math.max(.08, Math.min(1, body * (.55 + .45 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * .37)))));
});
const waveSvg = () => `<svg viewBox="0 0 260 20" preserveAspectRatio="none" aria-hidden="true">${WAVE.map((h, i) =>
  `<rect x="${i}" y="${((1 - h) * 10).toFixed(2)}" width=".62" height="${(h * 20).toFixed(2)}"/>`).join("")}</svg>`;

/* ═════════ 拍摄 · 剪辑台 ═════════ */
function takeCard(s, v) {
  const chosen = v === s.chosen, viewed = v === s.viewed, failed = s.status === "failed";
  return `<li class="ss-take${viewed ? " is-viewed" : ""}${chosen ? " is-chosen" : ""}${failed ? " is-failed" : ""}">
    <button type="button" class="ss-take-pick" data-take="${v}" aria-pressed="${viewed}" aria-label="预览 V${v}">
      ${failed ? `<span class="ss-take-fail">${icon("alert")}参考图过多被拒</span>` : `<img src="${takeImg(s, v)}" alt="">`}
      ${chosen ? `<span class="ss-badge">${icon("check")}成片用</span>` : ""}</button>
    <div class="ss-take-meta"><b>V${v}</b><small>${failed ? "生成失败" : STAMP[(s.i + v) % STAMP.length] + " · " + span(s).toFixed(1) + " 秒"}</small>
      ${failed ? "" : chosen ? `<span class="ss-take-up">${v % 2 ? "超分完成" : "未超分"}</span>`
        : `<button type="button" class="secondary ss-take-use" data-adopt="${v}">设为成片</button>`}</div></li>`;
}
function takesPanel(s) {
  const list = [];
  if (s.generating) list.push(`<li class="ss-take is-running"><div class="ss-take-pick"><span class="ss-spin" aria-hidden="true"></span><span>V${s.takes + 1} 生成中 · 约 2 分钟</span></div></li>`);
  for (let v = s.takes; v >= 1; v--) list.push(takeCard(s, v));
  const ok = shots[S.shot].status === "done" ? s.takes : 0;
  return `<aside class="ss-takes" aria-label="镜 ${no(s.i)} 的版本" data-why="本镜的版本放到最显眼处：比、选、设为成片都在这一栏">
    <header><h3>版本 <span class="muted">· ${s.takes + (s.generating ? 1 : 0)}</span></h3>
      <button type="button" class="text-button ss-compare" data-compare aria-pressed="${S.compare}"${ok < 2 ? " disabled" : ""} title="${ok < 2 ? "两个以上版本才能对比" : "所有版本并排同步播放"}">${icon("grid")}对比</button></header>
    ${list.length ? `<ol>${list.join("")}</ol>` : `<p class="ss-empty">还没有版本。<br>在右侧点「生成视频」，生成的每一版都排在这里。</p>`}
  </aside>`;
}
function stageHtml(s) {
  const n = shots.length;
  let frame;
  if (S.compare && s.takes > 1) {
    frame = `<div class="ss-compare-grid" style="--n:${s.takes}">${Array.from({length: s.takes}, (_, k) => s.takes - k).map(v =>
      `<figure class="${v === s.chosen ? "is-chosen" : ""}"><img src="${takeImg(s, v)}" alt="V${v}"><figcaption><b>V${v}</b>${v === s.chosen ? "成片用" : `<button type="button" class="secondary" data-adopt="${v}">设为成片</button>`}</figcaption></figure>`).join("")}</div>`;
  } else {
    const has = s.viewed && s.status !== "failed";
    const chip = has ? `V${s.viewed}${s.viewed === s.chosen ? " · 成片用" : " · 不是成片用的版本"}` : STATUS[s.status] + " · 显示主参考图";
    frame = `<div class="ss-frame${has ? "" : " is-ref"}"><img src="${has ? takeImg(s, s.viewed) : IMG(ref(s).asset)}" alt="镜 ${no(s.i)} 画面"><span class="ss-chip">${chip}</span></div>`;
  }
  return `<section class="ss-stage" aria-label="镜 ${no(s.i)} 预览">${frame}
    <div class="ss-transport">
      <button type="button" class="icon-button" data-shot-step="-1" aria-label="上一镜"${S.shot ? "" : " disabled"}>${icon("prev")}</button>
      <button type="button" class="ss-play" data-play aria-label="播放本镜">${icon(S.playing ? "pause" : "play")}</button>
      <button type="button" class="icon-button" data-shot-step="1" aria-label="下一镜"${S.shot < n - 1 ? "" : " disabled"}>${icon("next")}</button>
      <span class="ss-time" data-time>${tc(S.t)}</span><span class="muted ss-inshot" data-inshot></span>
      <span class="ss-spacer"></span>
      <button type="button" class="text-button ss-loop" aria-pressed="true" aria-label="循环本镜">${icon("refresh")}<span>循环本镜</span></button>
    </div></section>`;
}
function inspectorHtml(s) {
  const names = named(s), busy = s.generating;
  const label = busy ? "生成中…" : s.takes ? "再生成一版" : "生成视频";
  const body = S.tab === "shot"
    ? `<section><h4>提示词点名 · ${names.length} 张<small class="muted">发送 ${D.refs.length} 张</small></h4>
        <div class="ss-named">${names.map(j => `<figure><img src="${IMG(D.refs[j - 1].asset)}" alt=""><figcaption><b>${j}</b>${j === s.picture ? "主参考 · " : ""}${esc(D.refs[j - 1].name)}</figcaption></figure>`).join("")}</div></section>
       <section><h4>分镜提示词<button type="button" class="text-button">${icon("edit")}改写</button></h4><p class="ss-prompt">${esc(s.prompt)}</p><button type="button" class="text-button ss-more" data-more>展开全文</button></section>`
    : `<ul class="ss-bin">${D.refs.map((x, j) => `<li class="${j + 1 === s.picture ? "is-main" : names.includes(j + 1) ? "is-named" : ""}">
        <img src="${IMG(x.asset)}" alt=""><span><b>${j + 1}</b>${esc(x.name)}</span><small>${j + 1 === s.picture ? "主参考" : names.includes(j + 1) ? "已点名" : "随附发送"}</small></li>`).join("")}</ul>`;
  return `<aside class="ss-insp" aria-label="镜 ${no(s.i)} 检视器">
    <header class="ss-insp-head"><div><h3>镜 ${no(s.i)} · ${esc(s.title)}</h3><small class="muted">${tc(s.start)}–${tc(s.end)} · ${span(s).toFixed(2)} 秒 · ${esc(s.entry)}</small></div>
      <button type="button" class="primary" data-generate${busy ? " disabled" : ""}>${icon(s.takes ? "refresh" : "video")}${label}</button></header>
    ${s.status === "failed" ? `<p class="ss-alert">${icon("alert")}V1 生成失败：参考图过多被拒。可减少点名的图后再生成。</p>` : ""}
    <div class="ss-tabs" role="tablist"><button type="button" role="tab" data-tab="shot" aria-selected="${S.tab === "shot"}">本镜</button>
      <button type="button" role="tab" data-tab="bin" aria-selected="${S.tab === "bin"}">素材 · ${D.refs.length}</button></div>
    <div class="ss-insp-body" data-why="素材栏收进页签：拍摄时多数时间只看本镜点名的图">${body}</div>
  </aside>`;
}
function rangeShots(r) { return shots.filter(s => s.end > r.from + .01 && s.start < r.to - .01); }
function shootTimeline() {
  const ticks = Array.from({length: Math.floor(D.duration / 10) + 1}, (_, k) => `<span style="left:${pct(k * 10)}">${clock(k * 10)}</span>`).join("");
  const clips = shots.map(s => `<button type="button" class="ss-clip is-${s.status}${s.i === S.shot ? " is-current" : ""}" data-clip="${s.i}"
      style="left:${pct(s.start)};width:${pct(span(s))}" aria-label="镜 ${no(s.i)} · ${esc(s.title)} · ${STATUS[s.status]}">
      <img src="${s.chosen ? takeImg(s, s.chosen) : IMG(ref(s).asset)}" alt=""><b>${no(s.i)}</b><small>${s.takes ? s.takes + " 版" : STATUS[s.status]}</small></button>`).join("");
  const lyrics = D.lyrics.map(l => `<span style="left:${pct(l.start)};width:${pct(l.end - l.start)}" title="${esc(l.text)}">${esc(l.text)}</span>`).join("");
  const r = S.range, inR = r ? rangeShots(r) : [];
  const sel = r ? `<div class="ss-range" style="left:${pct(r.from)};width:${pct(r.to - r.from)}" aria-hidden="true"></div>
    <div class="ss-range-chip" style="left:${pct((r.from + r.to) / 2)}"><span>${tc(r.from)}–${tc(r.to)} · ${inR.length} 镜</span>
      <button type="button" class="text-button" data-range-export>${icon("download")}导出</button>
      <button type="button" class="text-button" data-range-reshoot>${icon("refresh")}重拍 ${inR.length} 镜</button>
      <button type="button" class="icon-button" data-range-clear aria-label="清除选区">${icon("close")}</button></div>` : "";
  return `<section class="ss-tl" aria-label="时间线" data-why="多轨时间线只留在拍摄：选区、吸附、导出一段、重拍几镜">
    <header>
      <h3>时间线 · ${shots.length} 镜</h3>
      <button type="button" class="text-button ss-snap" data-snap aria-pressed="${S.snap}">${icon("magnet")}吸附</button>
      <label class="ss-filter">显示<select><option>全部</option><option>待生成</option><option>生成中</option><option>已有成片</option><option>失败</option></select></label>
      <span class="ss-hint">Shift + 拖动选一段 · 右键选区有更多操作</span>
      <span class="ss-legend"><i class="is-done"></i>已有成片<i class="is-running"></i>生成中<i class="is-failed"></i>失败<i class="is-none"></i>未拍</span>
      <span class="ss-zoom" role="group" aria-label="缩放"><button type="button" class="is-on">适应</button><button type="button">2×</button><button type="button">4×</button></span>
    </header>
    <div class="ss-lanes">
      <span class="ss-lane-label" aria-hidden="true"></span><div class="ss-area ss-ruler" aria-hidden="true">${ticks}</div>
      <span class="ss-lane-label">镜头</span><div class="ss-area ss-clips" data-lane>${clips}</div>
      <span class="ss-lane-label">歌词</span><div class="ss-area ss-lyrics" data-lane>${lyrics}</div>
      <span class="ss-lane-label ss-wave-label">音频</span><div class="ss-area ss-wave" data-lane>${waveSvg()}<div class="ss-played">${waveSvg()}</div></div>
      <div class="ss-overlay">${sel}<i class="ss-playhead" aria-hidden="true"></i></div>
    </div></section>`;
}
function shootView() {
  const s = shots[S.shot], k = done(), n = shots.length;
  const running = shots.filter(x => x.generating).length;
  return head("拍摄", {
    note: `镜 ${no(S.shot)} / ${pad2(n)} · ${esc(s.title)}`,
    actions: `<button type="button" class="secondary">批量生成视频</button>
      <button type="button" class="secondary">${icon("clock")}生成队列${running ? " · " + running : ""}</button>`,
    next: {label: "下一步：成片", href: "#review", secondary: k < n},
  }) + `<div class="ss-work ss-shoot">${takesPanel(s)}${stageHtml(s)}${inspectorHtml(s)}${shootTimeline()}</div>`;
}

/* ═════════ 成片 · 放映室 ═════════ */
function monitorHtml() {
  const i = at(S.t), s = shots[i], has = s.status === "done", line = lyricAt(S.t);
  let body;
  if (has) body = `<img src="${takeImg(s, s.chosen)}" alt="镜 ${no(i)} 成片">`;
  else if (S.gaps === "still") body = `<img src="${IMG(ref(s).asset)}" alt="镜 ${no(i)} 参考图静帧"><span class="ss-standin">${icon("image")}缺片 · 导出时用参考图静帧代替</span>`;
  else if (S.gaps === "black") body = `<span class="ss-standin is-center">${icon("film")}缺片 · 导出时这 ${span(s).toFixed(1)} 秒是黑场</span>`;
  else body = `<span class="ss-standin is-center">${icon("next")}缺片 · 导出时跳过，全片短 ${span(s).toFixed(1)} 秒</span>`;
  return `<div class="ss-picture${has ? "" : " is-gap"}" data-monitor>${body}
    <span class="ss-slate"><b>镜 ${no(i)}</b>${esc(s.title)}${has ? ` · V${s.chosen}` : ""}</span>
    ${line ? `<p class="ss-sub">${esc(line.text)}</p>` : ""}</div>`;
}
function seams() {
  return shots.slice(0, -1).map((a, i) => {
    const b = shots[i + 1];
    return {i, a, b, ok: a.status === "done" && b.status === "done", at: a.end, cont: b.entry === "同镜续段"};
  });
}
function reelHtml() {
  const segs = shots.map(s => {
    const has = s.status === "done";
    return `<button type="button" class="ss-seg${has ? "" : " is-gap"}" data-seek="${s.start}" style="left:${pct(s.start)};width:${pct(span(s))}"
      aria-label="从镜 ${no(s.i)} 播放 · ${has ? "V" + s.chosen : "缺片"}"><img src="${has ? takeImg(s, s.chosen) : IMG(ref(s).asset)}" alt=""><b>${no(s.i)}</b></button>`;
  }).join("");
  const marks = seams().map(j => `<button type="button" class="ss-seam${j.ok ? " is-ok" : ""}${j.cont ? " is-cont" : ""}" data-seam="${j.i}" style="left:${pct(j.at)}"
      title="接点 ${no(j.i)} → ${no(j.i + 1)}${j.cont ? " · 同镜续段" : ""} · ${j.ok ? "点开预览" : "两边都有成片才能预览"}" aria-label="接点 ${no(j.i)} → ${no(j.i + 1)}"></button>`).join("");
  const ticks = Array.from({length: Math.floor((D.duration - 8) / 15) + 1}, (_, k) => `<span style="left:${pct(k * 15)}">${clock(k * 15)}</span>`).join("");
  return `<div class="ss-reel" data-why="多轨时间线换成一条全片条：按时长排的成片画面，点哪儿播哪儿">
    <div class="ss-reel-track" data-reel>${segs}${marks}<i class="ss-playhead" aria-hidden="true"></i></div>
    <div class="ss-reel-ticks" aria-hidden="true">${ticks}</div></div>`;
}
function deliverHtml() {
  const k = done(), n = shots.length, missing = shots.filter(s => s.status !== "done");
  const covered = shots.filter(s => s.status === "done").reduce((a, s) => a + span(s), 0);
  const fill = {still: "用参考图静帧", black: "用黑场", skip: "跳过"}[S.gaps];
  const length = S.gaps === "skip" ? D.duration - missing.reduce((a, s) => a + span(s), 0) : D.duration;
  const joins = seams(), ready = joins.filter(j => j.ok), waiting = joins.filter(j => !j.ok);
  const ex = S.export;
  return `<aside class="ss-deliver" aria-label="交付" data-why="交付栏通高：从上到下就是交付前要过的几关">
    <section class="ss-score"><h3>完成度</h3>
      <p class="ss-count"><b>${k}</b><span>/ ${n} 镜有成片</span><small class="muted">覆盖 ${clock(covered)} / ${clock(D.duration)}</small></p>
      <div class="ss-meter" role="img" aria-label="成片覆盖 ${covered.toFixed(1)} / ${D.duration.toFixed(1)} 秒">${shots.map(s =>
        `<i class="is-${s.status}" style="width:${pct(span(s))}"></i>`).join("")}</div></section>
    <section class="ss-gaps">${missing.length ? `<h3>待补 · ${missing.length} 镜</h3><ul>${missing.map(s => `<li data-state="${s.status}">
        <button type="button" class="ss-row" data-seek="${s.start}" title="从镜 ${no(s.i)} 播放"><img src="${IMG(ref(s).asset)}" alt=""><b>${no(s.i)}</b><span>${esc(s.title)}</span><small>${STATUS[s.status]}</small></button>
        <a href="#board/${s.i + 1}">去拍摄 ›</a></li>`).join("")}</ul>`
      : `<p class="ss-allgood">${icon("check")}${n} 镜都有成片，导出不含代替画面。</p>`}</section>
    <section class="ss-joins"><h3>接点 · ${joins.length} 处<small class="muted">${ready.length} 处可预览</small></h3>
      ${ready.length ? `<ul>${ready.map(j => `<li><span class="ss-dot" aria-hidden="true"></span><b>${no(j.i)} → ${no(j.i + 1)}</b>${j.cont ? "<em>同镜续段</em>" : ""}
        <small>${tc(j.at)}</small><button type="button" class="secondary" data-seam="${j.i}">预览</button></li>`).join("")}</ul>` : ""}
      ${waiting.length ? `<p class="ss-rest">另 ${waiting.length} 处要等两边都有成片。</p>` : ""}</section>
    <section class="ss-export"><h3>导出全片</h3>
      <label class="ss-field">画质<select data-quality><option value="upscale"${S.quality === "upscale" ? " selected" : ""}>优先超分</option><option value="original"${S.quality === "original" ? " selected" : ""}>全部原片</option></select></label>
      <fieldset class="ss-field"><legend>缺片处理</legend><div class="ss-segctl">${[["still", "参考图静帧"], ["black", "黑场"], ["skip", "跳过"]].map(([v, l]) =>
        `<label><input type="radio" name="gaps" value="${v}"${S.gaps === v ? " checked" : ""}><span>${l}</span></label>`).join("")}</div></fieldset>
      <p class="muted ss-sum">${missing.length ? missing.length + " 镜缺片" + fill + "，放映窗里看到的就是导出效果" : n + " 镜都用成片"} · 时长 ${clock(length)}</p>
      <button type="button" class="primary" data-export${ex && ex.p < 100 ? " disabled" : ""}>${icon("download")}${ex && ex.p < 100 ? "正在合并… " + ex.p + "%" : "合并导出全片"}</button>
      <p role="status" class="ss-status">${ex && ex.p >= 100 ? icon("check") + "已导出「" + esc(D.project) + "_分镜V1.mp4」· " + clock(ex.length) : ""}</p></section>
  </aside>`;
}
function reviewView() {
  const k = done(), n = shots.length;
  const nextGap = shots.find(s => s.status !== "done" && s.start > S.t + .05) || shots.find(s => s.status !== "done");
  return head("成片", {note: `整首 ${clock(D.duration)} · 按各镜「成片用」的版本合成`}) + `<div class="ss-work ss-review">
    <section class="ss-screen" aria-label="全片放映" data-why="放映窗：暗场、字幕、连续播放整首，缺片处显示导出时的代替画面">
      <div class="ss-monitor">${monitorHtml()}</div>
      ${reelHtml()}
      <div class="ss-transport">
        <button type="button" class="icon-button" data-jump="-1" aria-label="上一镜开头">${icon("prev")}</button>
        <button type="button" class="ss-play" data-play aria-label="播放全片">${icon(S.playing ? "pause" : "play")}</button>
        <button type="button" class="icon-button" data-jump="1" aria-label="下一镜开头">${icon("next")}</button>
        <span class="ss-time"><span data-time>${tc(S.t)}</span> / ${tc(D.duration)}</span>
        <span class="muted" data-now>镜 ${no(at(S.t))} / ${pad2(n)}</span>
        <span class="ss-spacer"></span>
        <button type="button" class="text-button" data-seek="0">从头看</button>
        ${k < n ? `<button type="button" class="text-button" data-seek="${nextGap.start}">下一处缺片 · 镜 ${no(nextGap.i)} ›</button>` : ""}
      </div>
    </section>
    ${deliverHtml()}
  </div>`;
}

/* ───── Shell ───── */
function route() {
  const [view, n] = location.hash.slice(1).split("/");
  if (view === "review") S.view = "review";
  else { S.view = "board"; if (n) S.shot = Math.min(shots.length - 1, Math.max(0, Number(n) - 1)); }
}
function render() {
  const here = S.view;
  if (here === "board" && (S.t < shots[S.shot].start || S.t >= shots[S.shot].end)) S.t = shots[S.shot].start;
  document.getElementById("mv2-content").innerHTML = `<header class="studio-head">
      <nav class="studio-links" aria-label="位置"><a href="#">MV 导演台</a><span aria-hidden="true">/</span></nav>
      <div class="v2-project-title"><h1><a href="#">${esc(D.project)}</a></h1><button type="button" class="icon-button" aria-label="修改项目名称">${icon("edit")}</button></div>
      <div class="studio-head-tools"><button type="button" class="secondary">${icon("copy")}复制为新项目</button></div></header>
    <nav class="studio-steps" aria-label="制作步骤">${stepsHtml(here)}</nav>
    <section class="v2-body ss-body" data-page="${here}">${here === "board" ? shootView() : reviewView()}</section>
    <dialog class="ss-dialog" aria-labelledby="ss-dialog-title"></dialog>
    <p class="ss-toast" role="status" aria-live="polite"></p>`;
  document.title = (here === "board" ? "拍摄" : "成片") + " · 布局拉开设计稿";
  for (const a of document.querySelectorAll(".proto-seg a")) a.toggleAttribute("aria-current", a.dataset.page === here);
  shown = -1;
  tick();
}
let shown = -1;
function tick() {
  const root = document.getElementById("mv2-content");
  for (const el of root.querySelectorAll(".ss-lanes, .ss-reel-track")) el.style.setProperty("--x", S.t / D.duration);
  if (S.view === "review") {
    const i = at(S.t), line = lyricAt(S.t)?.text || "";
    const key = i + "|" + line;
    if (key !== shown) { const m = root.querySelector("[data-monitor]"); if (m) m.outerHTML = monitorHtml(); shown = key;
      const now = root.querySelector("[data-now]"); if (now) now.textContent = `镜 ${no(i)} / ${pad2(shots.length)}`; }
    for (const el of root.querySelectorAll("[data-time]")) el.textContent = tc(S.t);
  } else {
    const s = shots[S.shot], time = root.querySelector("[data-time]"), inner = root.querySelector("[data-inshot]");
    if (time) time.textContent = tc(S.t) + " / " + tc(s.end);
    if (inner) inner.textContent = `镜内 ${(S.t - s.start).toFixed(1)} / ${span(s).toFixed(1)} 秒`;
  }
}

/* ───── Playback: a clock drives the playhead; the real song follows when it loads ───── */
const audio = new Audio(SONG);
let last = 0, timer = 0, silent = false;
function loop() {
  if (!S.playing) return;
  const now = performance.now();
  S.t += (now - (last || now)) / 1000; last = now;
  if (!silent && !audio.paused && audio.readyState >= 3 && Math.abs(audio.currentTime - S.t) > .3) audio.currentTime = S.t;
  if (S.view === "board") { const s = shots[S.shot]; if (S.t >= s.end) { S.t = s.start; if (!silent) audio.currentTime = s.start; } }
  else if (S.t >= D.duration) { S.t = D.duration - .01; stop(); }
  tick();
}
function start() { S.playing = true; last = 0; silent = false; audio.currentTime = S.t; audio.play().catch(() => { silent = true; }); clearInterval(timer); timer = setInterval(loop, 50); icons(); }
function stop() { S.playing = false; audio.pause(); clearInterval(timer); icons(); }
function icons() { for (const b of document.querySelectorAll("[data-play]")) b.innerHTML = icon(S.playing ? "pause" : "play"); }
function seek(t) { S.t = Math.max(0, Math.min(D.duration - .01, t)); if (S.playing && !silent) audio.currentTime = S.t; tick(); }
function toast(text) {
  const el = document.querySelector(".ss-toast");
  el.textContent = text; el.classList.add("is-on");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.remove("is-on"), 2600);
}
function previewSeam(i) {
  const j = seams()[i], dialog = document.querySelector(".ss-dialog");
  dialog.innerHTML = `<header class="dialog-heading"><h2 id="ss-dialog-title">接点预览 · 镜 ${no(j.i)} → ${no(j.i + 1)}</h2><button type="button" class="secondary" data-close>关闭</button></header>
    ${j.ok ? `<div class="ss-pair"><figure><img src="${takeImg(j.a, j.a.chosen)}" alt=""><figcaption>镜 ${no(j.i)} 结尾 · V${j.a.chosen}</figcaption></figure>
      <figure><img src="${takeImg(j.b, j.b.chosen)}" alt=""><figcaption>镜 ${no(j.i + 1)} 开头 · V${j.b.chosen}</figcaption></figure></div>
      <p class="muted">循环播放接点 ${tc(j.at)} 前后各一秒。不满意就回拍摄重拍其中一镜。</p>
      <div class="v2-tools"><a class="secondary" href="#board/${j.i + 1}">去拍摄镜 ${no(j.i)}</a><a class="secondary" href="#board/${j.i + 2}">去拍摄镜 ${no(j.i + 1)}</a></div>`
      : `<p class="muted">镜 ${no(j.i)} 和镜 ${no(j.i + 1)} 都有成片后才能预览这个接点。</p>`}`;
  dialog.showModal();
}

/* ───── Timeline selection (拍摄) ───── */
const cuts = () => shots.flatMap(s => [s.start, s.end]);
const snapT = t => { if (!S.snap) return t; const c = cuts().reduce((a, b) => Math.abs(b - t) < Math.abs(a - t) ? b : a); return Math.abs(c - t) < 1.2 ? c : t; };
let drag = null;
document.addEventListener("pointerdown", event => {
  const lane = event.target.closest(".ss-lanes [data-lane]");
  if (!lane || !event.shiftKey) return;
  event.preventDefault();
  const r = lane.getBoundingClientRect(), t0 = snapT((event.clientX - r.left) / r.width * D.duration);
  drag = {r, t0};
});
document.addEventListener("pointermove", event => {
  if (!drag) return;
  const t = snapT((event.clientX - drag.r.left) / drag.r.width * D.duration);
  S.range = {from: Math.max(0, Math.min(t, drag.t0)), to: Math.min(D.duration, Math.max(t, drag.t0))};
  const tl = document.querySelector(".ss-tl"); if (tl) { tl.outerHTML = shootTimeline(); tick(); }
});
document.addEventListener("pointerup", () => { if (drag && S.range && S.range.to - S.range.from < .3) S.range = null; drag = null; });

document.addEventListener("click", event => {
  const t = event.target;
  if (t.closest('a[href="#"]')) { event.preventDefault(); toast("设计稿只画了拍摄和成片两步"); return; }
  if (t.closest("[data-close]")) { t.closest("dialog").close(); return; }
  if (t.closest("[data-play]")) { if (S.playing) stop(); else { if (S.view === "review" && S.t >= D.duration - .05) S.t = 0; start(); } return; }
  const step = t.closest("[data-shot-step]");
  if (step) { stop(); location.hash = "board/" + (S.shot + 1 + Number(step.dataset.shotStep)); return; }
  const jump = t.closest("[data-jump]");
  if (jump) { const i = at(S.t), d = Number(jump.dataset.jump); const target = d < 0 ? (S.t - shots[i].start > 1 ? i : i - 1) : i + 1; if (shots[target]) seek(shots[target].start); return; }
  const adopt = t.closest("[data-adopt]");
  if (adopt) { const s = shots[S.shot]; s.chosen = Number(adopt.dataset.adopt); render(); toast(`镜 ${no(S.shot)} 的成片改用 V${s.chosen}`); return; }
  const take = t.closest("[data-take]");
  if (take) { shots[S.shot].viewed = Number(take.dataset.take); S.compare = false; render(); return; }
  if (t.closest("[data-compare]")) { S.compare = !S.compare; render(); return; }
  const tab = t.closest("[data-tab]");
  if (tab) { S.tab = tab.dataset.tab; render(); return; }
  const more = t.closest("[data-more]");
  if (more) { const p = more.previousElementSibling; more.textContent = p.classList.toggle("is-open") ? "收起" : "展开全文"; return; }
  if (t.closest("[data-snap]")) { S.snap = !S.snap; render(); return; }
  if (t.closest("[data-range-clear]")) { S.range = null; render(); return; }
  if (t.closest("[data-range-export]")) { toast(`正在导出 ${tc(S.range.from)}–${tc(S.range.to)}`); return; }
  if (t.closest("[data-range-reshoot]")) { toast(`已打开批量生成，只勾选选区内的 ${rangeShots(S.range).length} 镜`); return; }
  if (t.closest("[data-generate]")) { const s = shots[S.shot]; s.generating = true; render(); toast(`镜 ${no(S.shot)} 已加入生成队列`); return; }
  const seam = t.closest("[data-seam]");
  if (seam) { previewSeam(Number(seam.dataset.seam)); return; }
  const seekTo = t.closest("[data-seek]");
  if (seekTo) { seek(Number(seekTo.dataset.seek)); return; }
  const clip = t.closest("[data-clip]");
  if (clip && !event.shiftKey) { stop(); location.hash = "board/" + (Number(clip.dataset.clip) + 1); return; }
  const reel = t.closest("[data-reel]");
  if (reel) { const r = reel.getBoundingClientRect(); seek((event.clientX - r.left) / r.width * D.duration); return; }
  if (t.closest("[data-export]")) { exportCut(); return; }
});
document.addEventListener("change", event => {
  const t = event.target;
  if (t.name === "gaps") { S.gaps = t.value; S.export = null; shown = -1; refreshDeliver(); tick(); }
  if (t.matches("[data-quality]")) { S.quality = t.value; S.export = null; refreshDeliver(); }
});
function refreshDeliver() {
  const panel = document.querySelector(".ss-deliver"); if (!panel) return;
  const y = panel.scrollTop; panel.outerHTML = deliverHtml(); document.querySelector(".ss-deliver").scrollTop = y;
}
function exportCut() {
  const missing = shots.filter(s => s.status !== "done");
  S.export = {p: 0, length: S.gaps === "skip" ? D.duration - missing.reduce((a, s) => a + span(s), 0) : D.duration};
  const step = () => { S.export.p = Math.min(100, S.export.p + 9); refreshDeliver(); if (S.export.p < 100) setTimeout(step, 160); };
  step();
}

document.getElementById("scenario").onchange = event => {
  stop(); scenario(event.target.value); S.export = null; S.compare = false;
  S.range = event.target.value === "shooting" ? {from: shots[2].start, to: shots[3].end} : null; render();
};
document.getElementById("marks").onchange = event => document.body.classList.toggle("proto-marks", event.target.checked);
document.getElementById("theme").onclick = () => { const r = document.documentElement; r.dataset.theme = r.dataset.theme === "dark" ? "light" : "dark"; };
addEventListener("hashchange", () => { stop(); route(); render(); });

async function mountShell() {
  try {
    const doc = new DOMParser().parseFromString(await (await fetch("../../src/videoreplicator/static/index.html")).text(), "text/html");
    document.body.prepend(doc.querySelector("svg.sprite"));
    const sidebar = doc.querySelector("aside.sidebar");
    for (const link of sidebar.querySelectorAll(".nav-link")) link.classList.toggle("active", link.getAttribute("href") === "#mv-studio");
    for (const link of sidebar.querySelectorAll("a")) link.setAttribute("href", "#");
    document.getElementById("app-shell").prepend(sidebar);
  } catch { document.body.classList.add("proto-no-shell"); }
}
// Query flags make screenshots reproducible: ?marks=1&theme=light&t=24
const q = new URLSearchParams(location.search);
if (q.get("marks") === "1") { document.body.classList.add("proto-marks"); document.getElementById("marks").checked = true; }
if (q.get("bare") === "1") document.body.classList.add("proto-bare");
if (q.get("theme")) document.documentElement.dataset.theme = q.get("theme");
if (q.get("compare") === "1") S.compare = true;
S.range = {from: shots[2].start, to: shots[3].end};
route();
S.t = q.get("t") ? Number(q.get("t")) : S.view === "board" ? shots[S.shot].start : 0;
mountShell().then(render);
