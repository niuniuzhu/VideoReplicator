/* VideoReplicator redesign prototype.
   Static, clickable mock of the new information architecture. Content comes from
   the real workspace (data.js); images, video and the song stream from the local
   service at 127.0.0.1:8765 when it is running, with striped placeholders otherwise.
   Generation states on the MV shooting screen are illustrative. */

const API = "http://127.0.0.1:8765";
const M = window.MV, V = window.VIDEO, CALLS = window.CALLS, PROJECTS = window.PROJECTS;
const MV_ID = "0d0dd3c690124f1992fcbf6283a40cd2";
const DUR = M.duration;
const main = document.getElementById("main");
const app = document.getElementById("app");
const song = document.getElementById("song");

/* ───────── helpers ───────── */
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const icon = (n, cls = "") => `<svg class="i ${cls}" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const pad = n => String(n).padStart(2, "0");
const fmt = (t, ms = true) => {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60), s = t - m * 60;
  return pad(m) + ":" + (ms ? s.toFixed(2).padStart(5, "0") : pad(Math.floor(s)));
};
const pct = (t, d) => (t / d * 100).toFixed(3) + "%";
const mvImg = id => id ? `${API}/api/mv2/assets/${id}` : "";
const assetImg = id => `${API}/api/assets/${id}/image`;
const frameImg = i => `${API}/api/analyses/${V.analysis}/frames/${i}`;
const thumb = (src, label, style = "") =>
  `<div class="thumb ph" data-label="${esc(label)}" style="${style}">${src ? `<img src="${src}" alt="${esc(label)}" loading="lazy" onerror="this.classList.add('lazy-fail')">` : ""}</div>`;
const localTime = iso => new Date(iso).toLocaleString("zh-CN", {month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false});
let uid = 0;

/* ───────── derived data ───────── */
const refImg = n => mvImg(M.refs[n - 1]?.id);
const sectionStart = n => Math.min(...M.clips.filter(c => c.sec?.includes(n)).map(c => c.s));
const SECTIONS = M.sections.map((s, i, all) => ({...s, s: sectionStart(s.n), e: i < all.length - 1 ? sectionStart(all[i + 1].n) : DUR}));
const clipSection = c => SECTIONS.find(s => s.n === c.sec?.[c.sec.length - 1]) || SECTIONS[0];
// Illustrative generation states for the prototype only.
const CLIP_STATE = [
  {st: "ok", takes: [{n: 2, note: "连看版本 · 已超分", live: true, hd: true}, {n: 1, note: "首版"}]},
  {st: "ok", takes: [{n: 1, note: "连看版本", live: true}]},
  {st: "run", pct: 46},
  {st: "err", msg: "远端返回 HTTP 429，自动重试 3 次后停止"},
  {}, {}, {}, {}, {}
];
const stateLabel = st => ({ok: ["ok", "已成片"], run: ["run", "生成中"], err: ["err", "失败"]}[st] || ["plain", "未生成"]);
const ENERGY = [[0, 14, "e1", "低回叙事"], [14, 29, "e2", "逐步推升"], [29, 50, "e4", "爆发 · 全曲峰值"], [50, 77, "e3", "坚定叙事"], [77, DUR, "e1", "器乐余响"]];
const VDUR = V.result.duration || 15.08;

/* ───────── state ───────── */
const S = {
  shot: 0, shotTab: "shot", zoom: 1, loop: false, quality: "原片",
  vShot: -1, vTab: "overview", lib: 0, mvSel: 0, cat: 22, call: 0, callFilter: "全部",
  refSel: 0, railPref: null, scriptV: M.scripts.length
};
try { const t = localStorage.getItem("vr-proto-theme"); if (t) document.documentElement.dataset.theme = t; } catch { /* storage unavailable */ }

/* ───────── playback clock (real media, or simulated when the service is offline) ───────── */
const clock = {
  el: null, dur: DUR, sim: false, t: 0, playing: false, last: 0, range: null,
  attach(el, dur) {
    if (this.el && this.el !== el && !this.el.paused) this.el.pause();
    this.playing = false;
    this.el = el; this.dur = dur; this.sim = false; this.t = 0;
    el.addEventListener("error", () => { this.sim = true; }, {once: true});
  },
  get time() { return this.sim ? this.t : (this.el?.currentTime || 0); },
  set time(v) { v = Math.min(Math.max(0, v), this.dur); this.t = v; if (!this.sim && this.el) { try { this.el.currentTime = v; } catch { /* not seekable yet */ } } },
  get paused() { return this.sim ? !this.playing : (this.el ? this.el.paused : true); },
  play() {
    if (!this.el) return;
    const sim = () => { this.sim = true; this.t = this.el.currentTime || this.t; this.playing = true; this.last = performance.now(); };
    if (this.sim) return sim();
    const p = this.el.play();
    if (p) p.catch(sim);
  },
  pause() { if (this.sim) this.playing = false; else this.el?.pause(); },
  toggle() { this.paused ? this.play() : this.pause(); }
};
song.src = `${API}/api/mv2/projects/${MV_ID}/audio`;

function tick(now) {
  if (clock.sim && clock.playing) {
    clock.t += (now - clock.last) / 1000; clock.last = now;
    if (clock.t >= clock.dur) { clock.t = clock.dur; clock.playing = false; }
  }
  const t = clock.time;
  if (clock.range && !clock.paused && t >= clock.range[1]) clock.time = clock.range[0];
  const p = t / clock.dur * 100;
  document.querySelectorAll("[data-ph]").forEach(e => { e.style.left = p + "%"; });
  document.querySelectorAll("[data-wclip]").forEach(r => r.setAttribute("width", (p / 100 * M.peaks.length).toFixed(1)));
  document.querySelectorAll("[data-tc-now]").forEach(e => { e.textContent = fmt(t); });
  const playing = !clock.paused;
  document.querySelectorAll("[data-act=play]").forEach(b => {
    const want = playing ? "pause" : "play";
    if (b.dataset.icon !== want) { b.dataset.icon = want; b.innerHTML = icon(want); b.setAttribute("aria-label", playing ? "暂停" : "播放"); }
  });
  document.querySelectorAll("[data-lyric]").forEach(e => {
    const [a, b] = e.dataset.lyric.split(",").map(Number);
    e.classList.toggle("on", t >= a && t < b);
  });
  if (location.hash.startsWith("#mv/shoot") || location.hash.startsWith("#mv/review")) {
    const c = M.clips[S.shot];
    const inShot = document.querySelector("[data-tc-shot]");
    if (inShot) inShot.textContent = (Math.min(Math.max(t - c.s, 0), c.e - c.s)).toFixed(2);
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

/* ───────── shared fragments ───────── */
function waveSvg(cls = "wave") {
  const n = M.peaks.length; let d = "";
  M.peaks.forEach((v, i) => { const h = Math.max(2, v * .92); d += `M${i + .5} ${(50 - h / 2).toFixed(1)}V${(50 + h / 2).toFixed(1)}`; });
  const id = "wc" + (++uid);
  return `<svg class="${cls}" viewBox="0 0 ${n} 100" preserveAspectRatio="none" aria-hidden="true"><defs><clipPath id="${id}"><rect data-wclip x="0" y="0" width="0" height="100"/></clipPath></defs><path d="${d}" style="stroke:var(--c-wave)" stroke-width=".62"/><path d="${d}" style="stroke:var(--c-wave-played)" stroke-width=".62" clip-path="url(#${id})"/></svg>`;
}

function ruler(d, zoom) {
  const major = d > 60 ? (zoom >= 4 ? 5 : zoom >= 2 ? 5 : 10) : (zoom >= 2 ? 1 : 2);
  const minor = d > 60 ? (zoom >= 2 ? 1 : 2) : .5;
  let h = "";
  for (let t = 0; t <= d + .001; t += minor) {
    const isMajor = Math.abs(t / major - Math.round(t / major)) < .001;
    h += isMajor ? `<span style="left:${pct(t, d)}">${fmt(t, false)}</span>` : `<span class="minor" style="left:${pct(t, d)}"></span>`;
  }
  return `<div class="tl-ruler" data-seek-bar data-dur="${d}" title="点击定位">${h}</div>`;
}

const VSTEPS = [["analysis", "分析"], ["story", "故事"], ["assets", "资产"], ["boards", "分镜成片"]];
const MSTEPS = [["audio", "听歌"], ["script", "剧本"], ["refs", "用图"], ["shoot", "拍摄"], ["review", "审片"]];

function wsHead({base, back, backLabel, title, steps, cur, done, tools = "", primary = ""}) {
  const st = steps.map(([k, label], i) =>
    (i ? '<span class="gap" aria-hidden="true"></span>' : "") +
    `<a href="#${base}/${k}" class="${done.includes(k) && k !== cur ? "done" : ""}" ${k === cur ? 'aria-current="step"' : ""}><span class="n">${done.includes(k) && k !== cur ? icon("check") : i + 1}</span><span class="lbl">${label}</span></a>`).join("");
  return `<header class="ws-head">
    <div class="crumb"><a href="#${back}" title="返回${backLabel}">${icon("back")}</a><a href="#${back}">${backLabel}</a><span class="sep">/</span><strong>${esc(title)}</strong><button class="btn ghost icon sm" type="button" aria-label="重命名" data-toast="原型：重命名在此原位编辑">${icon("edit")}</button></div>
    <nav class="stepper" aria-label="制作步骤">${st}</nav>
    <span class="spacer"></span>
    <div class="ws-tools">${tools}${primary}</div>
  </header>`;
}

const songMini = () => `<div class="transport-mini"><button class="btn ghost icon sm" type="button" data-act="play" aria-label="播放">${icon("play")}</button><span class="tc"><span data-tc-now>00:00.00</span> / ${fmt(DUR)}</span>${waveSvg("wave-mini")}</div>`;

/* ───────── pages: 视频库 ───────── */
function pageLibrary() {
  const r = V.result, st = V.story;
  return `
  <header class="page-head"><h1>视频库</h1><span class="sub">1 个视频</span><span class="spacer"></span>
    <button class="btn primary" type="button" data-dialog="dlg-import">${icon("plus")}导入视频</button></header>
  <div class="toolbar">
    <label class="search">${icon("search")}<input class="input" placeholder="搜索文件名" aria-label="搜索视频"></label>
    <div class="seg" role="group" aria-label="分析状态"><button type="button" aria-pressed="true">全部</button><button type="button" aria-pressed="false">已分析</button><button type="button" aria-pressed="false">分析中</button><button type="button" aria-pressed="false">失败</button></div>
    <span class="spacer"></span>
    <select class="select" style="width:auto" aria-label="排序"><option>最近更新</option><option>导入时间</option><option>文件名</option></select>
  </div>
  <div class="page-body">
    <div class="page-scroll">
      <table class="table">
        <thead><tr><th>视频</th><th>分析</th><th class="hide-sm">故事</th><th class="hide-sm">分镜与成片</th><th class="hide-sm">更新</th><th class="r"><span class="sr-only">操作</span></th></tr></thead>
        <tbody>
          <tr aria-selected="true" data-href="#video/analysis">
            <td><div class="t-name">${thumb(`${API}/api/videos/${V.id}/cover`, "封面")}<div><strong>Portrait_480p_5s_00002_.mp4</strong><small class="num">0:15 · 1280 × 736 · 7.5 MB · 本地上传</small></div></div></td>
            <td><span class="badge ok">第 4 轮 · 已完成</span></td>
            <td class="hide-sm">V1 · ${esc(st.title)}</td>
            <td class="hide-sm"><span class="muted">1 套分镜 · 1 段待提交</span></td>
            <td class="hide-sm num faint">11/07 23:28</td>
            <td class="r"><a class="btn sm" href="#video/analysis">打开${icon("chev-r")}</a></td>
          </tr>
        </tbody>
      </table>
      <div class="empty" style="padding:48px 20px">
        ${icon("upload")}<p class="faint">把视频文件拖到这里即可导入，也可以粘贴 HTTP(S) 直链。</p>
      </div>
    </div>
    <aside class="inspector" aria-label="视频详情">
      <div class="insp-sec">
        ${thumb(`${API}/api/videos/${V.id}/cover`, "封面", "width:100%")}
        <h2 class="insp-title">Portrait_480p_5s_00002_.mp4</h2>
        <dl class="kv"><dt>时长</dt><dd class="num">15.08 秒</dd><dt>画面</dt><dd class="num">1280 × 736</dd><dt>音轨</dt><dd>已识别对白 3 句</dd><dt>导入</dt><dd class="num">11/05 16:08 · 本地上传</dd></dl>
      </div>
      <div class="insp-sec">
        <h3>制作进度</h3>
        <dl class="kv">
          <dt>分析</dt><dd><span class="badge ok">第 4 轮完成</span></dd>
          <dt>故事</dt><dd>V1 · ${esc(st.title)}</dd>
          <dt>资产</dt><dd>已选 4 / 5 <span class="badge accent plain">场景待选</span></dd>
          <dt>分镜</dt><dd>V1 · 1 段 · ${V.board.shots.length} 镜</dd>
          <dt>成片</dt><dd class="muted">尚未提交</dd>
        </dl>
        <p class="prose-sm">${esc(r.summary)}</p>
      </div>
      <div class="insp-sec">
        <a class="btn primary" href="#video/analysis">打开工作区</a>
        <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" type="button" data-toast="已开始第 5 轮分析">${icon("refresh")}新一轮分析</button><button class="btn ghost danger" type="button" data-toast="原型：删除前会弹出确认">${icon("trash")}删除</button></div>
      </div>
    </aside>
  </div>`;
}

/* ───────── video workspace ───────── */
function videoHead(cur, primary) {
  return wsHead({base: "video", back: "library", backLabel: "视频库", title: "Portrait_480p_5s_00002_.mp4", steps: VSTEPS, cur, done: ["analysis", "story", "assets"], primary});
}

function pageVideoAnalysis() {
  const r = V.result;
  const shots = r.shots, tr = r.transcript || [];
  const sel = S.vShot;
  const shotLane = shots.map((s, i) => `<button class="clip" type="button" style="left:${pct(s.start, VDUR)};width:calc(${pct(s.end - s.start, VDUR)} - 2px)" aria-pressed="${i === sel}" data-vshot="${i}"><span class="c-thumb" style="background-image:url(${frameImg(Math.min(7, Math.round(s.start / VDUR * 8)))})"></span><span class="c-body"><b>镜头 ${pad(i + 1)}</b><small>${(s.end - s.start).toFixed(2)} s</small></span></button>`).join("");
  const dlgLane = tr.map(d => `<span class="lyric" data-lyric="${d.start},${d.end}" style="left:${pct(d.start, VDUR)};width:calc(${pct(d.end - d.start, VDUR)} - 2px)" title="${esc(d.text)}">${esc(d.text)}</span>`).join("");
  const kfLane = V.keyframes.map((t, i) => `<button class="clip" type="button" data-seek="${t}" style="left:calc(${pct(t, VDUR)} - 22px);width:44px" title="关键帧 ${fmt(t)}"><span class="c-thumb" style="width:100%;border:0;background-image:url(${frameImg(i)})"></span></button>`).join("");
  const tabs = [["overview", "概述"], ["shots", "镜头", shots.length], ["dialogue", "对白", tr.length], ["unsure", "不确定", r.uncertainties.length]];
  let body = "";
  if (S.vTab === "overview") {
    body = `<div class="insp-sec"><p class="prose">${esc(r.summary)}</p>
      <dl class="kv"><dt>时长</dt><dd class="num">${VDUR.toFixed(2)} 秒</dd><dt>镜头</dt><dd>${shots.length} 个</dd><dt>音轨</dt><dd>已识别 · ${tr.length} 句对白</dd><dt>保留</dt><dd>视觉分析、语音识别</dd></dl></div>
      <div class="insp-sec"><h3>关键帧<span class="faint" style="font-weight:400">点击定位</span></h3>
      <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px">${V.keyframes.map((t, i) => `<button class="m-card" type="button" data-seek="${t}">${thumb(frameImg(i), fmt(t))}<small class="tc">${fmt(t)}</small></button>`).join("")}</div></div>`;
  } else if (S.vTab === "shots") {
    body = shots.map((s, i) => `<div class="insp-sec" style="${i === sel ? "background:var(--c-accent-soft)" : ""}">
      <h3><span>镜头 ${pad(i + 1)}</span><button class="btn ghost sm act tc" type="button" data-vshot="${i}">${fmt(s.start)} – ${fmt(s.end)}</button></h3>
      <p class="prose-sm" style="color:var(--c-text)">${esc(s.description)}</p>
      <dl class="kv"><dt>运镜</dt><dd>${esc(s.camera || "—")}</dd>${s.visible_text ? `<dt>画面文字</dt><dd>${esc(s.visible_text)}</dd>` : ""}</dl></div>`).join("");
  } else if (S.vTab === "dialogue") {
    body = tr.map(d => `<div class="cue"><button class="tbtn" type="button" data-seek="${d.start}">${fmt(d.start)}</button><p style="color:var(--c-text)">${esc(d.text)}</p></div>`).join("") +
      `<div class="insp-sec"><p class="faint" style="font-size:var(--fs-xs)">对白起止时间来自 ASR；视觉镜头时间为模型估计，可能存在偏差。</p></div>`;
  } else {
    body = r.uncertainties.map(u => `<div class="insp-sec"><p class="prose-sm" style="display:flex;gap:8px">${icon("alert")}<span>${esc(u)}</span></p></div>`).join("");
  }
  return videoHead("analysis", `<a class="btn primary" href="#video/story">改写故事${icon("chev-r")}</a>`) + `
  <div class="ws-bar">
    <span class="label">分析轮次</span>
    <span class="vsel"><select class="select" aria-label="分析轮次"><option>第 4 轮 · 11/07 11:22</option><option>第 3 轮 · 11/06 18:40</option><option>第 2 轮 · 11/06 10:02</option><option>第 1 轮 · 11/05 16:12</option></select></span>
    <span class="badge ok">已完成</span><span class="faint">复用视觉分析与语音识别</span>
    <span class="spacer"></span>
    <a class="btn ghost sm" href="#calls">${icon("activity")}本轮调用</a>
    <button class="btn sm" type="button" data-toast="已开始第 5 轮分析">${icon("refresh")}新一轮分析</button>
  </div>
  <div class="ws-body editor">
    <section class="viewer" aria-label="原视频">
      <div class="viewer-stage"><div class="viewer-frame"><video id="vid" src="${API}/api/videos/${V.id}/preview" poster="${API}/api/videos/${V.id}/cover" preload="metadata" playsinline></video>
        <div class="overlay-tl"><span class="ovl">原视频</span>${sel >= 0 ? `<span class="ovl">镜头 ${pad(sel + 1)}</span>` : ""}</div></div></div>
      <div class="transport">
        <button class="btn ghost icon" type="button" data-act="prev" aria-label="上一个镜头">${icon("prev")}</button>
        <button class="btn play" type="button" data-act="play" aria-label="播放">${icon("play")}</button>
        <button class="btn ghost icon" type="button" data-act="next" aria-label="下一个镜头">${icon("next")}</button>
        <span class="tc big" data-tc-now>00:00.00</span><span class="tc dim">/ ${fmt(VDUR)}</span>
        <span class="spacer"></span>
        <button class="btn ghost sm" type="button" data-toast="原型：逐帧步进 ← →">逐帧</button>
      </div>
    </section>
    <section class="timeline" aria-label="分析时间线">
      <div class="tl-bar"><b style="font-weight:600">时间线</b><span class="faint">点击镜头或对白定位原视频</span></div>
      <div class="tl-scroll"><div class="tl-grid">
        <div class="tl-heads"><div class="ruler-h"></div><div>镜头</div><div class="short">对白</div><div>关键帧</div></div>
        <div class="tl-tracks">${ruler(VDUR, 1)}
          <div class="tl-lane">${shotLane}</div>
          <div class="tl-lane short">${dlgLane}</div>
          <div class="tl-lane">${kfLane}</div>
          <div class="playhead" data-ph></div>
        </div>
      </div></div>
    </section>
    <aside class="inspector" aria-label="分析结果">
      <div class="tabs" role="tablist">${tabs.map(([k, l, n]) => `<button type="button" role="tab" aria-selected="${S.vTab === k}" data-vtab="${k}">${l}${n != null ? `<span class="count">${n}</span>` : ""}</button>`).join("")}</div>
      ${body}
    </aside>
  </div>`;
}

function pageVideoStory() {
  const st = V.story;
  const kinds = {character: "角色", scene: "场景", prop: "道具"};
  return videoHead("story", `<a class="btn" href="#video/assets">下一步 · 资产${icon("chev-r")}</a>`) + `
  <div class="ws-body doc-layout">
    <nav class="vlist" aria-label="故事版本">
      <h3>故事版本<button class="btn ghost icon sm" type="button" aria-label="新建版本" data-toast="在右侧填写改写要求后生成">${icon("plus")}</button></h3>
      <button class="vitem" type="button" aria-current="true"><span class="vtop"><span class="vtag">V1</span><b>${esc(st.title)}</b></span><small>${esc(st.instruction)}</small><small class="num">第 4 轮 · ${st.target} 秒 · 11/07 11:28</small></button>
    </nav>
    <article class="doc"><div class="doc-inner">
      <div class="doc-kicker"><span class="badge accent plain">故事 V1</span><span>基于第 4 轮分析</span><span>·</span><span>目标 ${st.target} 秒</span><span>·</span><span>${st.narrative.length} 字</span><span class="spacer" style="flex:1"></span><button class="btn ghost sm" type="button" data-toast="已复制故事正文">${icon("copy")}复制</button></div>
      <h1>${esc(st.title)}</h1>
      <div class="doc-sec">${st.narrative.split("\n").map(p => `<p class="prose">${esc(p)}</p>`).join("")}</div>
      <div class="doc-sec"><h2>视觉风格</h2><p class="lead">${esc(st.style)}</p></div>
      <div class="doc-sec"><h2>资产清单 <span class="faint" style="font-weight:400;font-size:var(--fs-sm)">${st.assets.length} 项</span></h2>
        ${st.assets.map(a => `<div class="scene"><div class="s-meta"><b>${kinds[a.kind] || a.kind}</b></div><div><h3>${esc(a.name)}</h3><p>${esc(a.design)}</p></div></div>`).join("")}
      </div>
    </div></article>
    <aside class="inspector" aria-label="改写设置">
      <div class="insp-sec"><h3>生成新版本</h3>
        <label class="field"><span>改写要求</span><textarea class="textarea" rows="5">${esc(st.instruction)}</textarea></label>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
          <label class="field"><span>目标时长</span><select class="select"><option>15 秒</option><option>30 秒</option><option>与原视频一致</option></select></label>
          <label class="field"><span>依据</span><select class="select"><option>第 4 轮分析</option><option>第 3 轮分析</option></select></label>
        </div>
        <button class="btn primary" type="button" data-toast="已开始生成故事 V2">${icon("wand")}生成故事 V2</button>
        <p class="faint" style="font-size:var(--fs-xs)">新版本不会覆盖 V1；资产和分镜各自记录所用的故事版本。</p>
      </div>
      <div class="insp-sec"><h3>本版下游</h3>
        <dl class="kv"><dt>资产</dt><dd>5 项 · 已选 4</dd><dt>分镜</dt><dd>V1 · ${V.board.shots.length} 镜</dd><dt>成片</dt><dd class="muted">未提交</dd></dl>
      </div>
    </aside>
  </div>`;
}

function pageVideoAssets() {
  const st = V.story;
  const kinds = {character: "角色", scene: "场景", prop: "道具"};
  const rows = st.assets.map((a, idx) => {
    const cands = V.assets.filter(x => x.asset_index === idx);
    const selId = st.selected[String(idx)];
    const sel = cands.find(c => c.id === selId);
    const views = st.views[String(idx)];
    return `<article class="slot ${sel ? "" : "is-drop"}">
      <div class="slot-main">${sel ? thumb(assetImg(sel.id), a.name) : `<div class="thumb ph" data-label="尚未选择" style="width:100%"></div>`}</div>
      <div class="slot-meta">
        <div class="top"><span class="chip">${kinds[a.kind]}</span><h3>${esc(a.name)}</h3>${sel ? '<span class="badge ok">已选</span>' : '<span class="badge accent">待选择</span>'}<span class="spacer" style="flex:1"></span><button class="btn ghost icon sm" type="button" aria-label="更多">${icon("more")}</button></div>
        <p class="desc">${esc(a.design)}</p>
        ${views ? `<div class="ref-row">${views.map((v, i) => `<span class="chip" title="${esc(v)}">视角 ${i + 1}</span>`).join("")}<span class="faint" style="font-size:var(--fs-xs)">场景组 · 分镜按视角取图</span></div>` : ""}
        <div class="cand-strip">${cands.map(c => `<button class="cand" type="button" aria-pressed="${c.id === selId}" data-toast="已选为「${esc(a.name)}」">${thumb(assetImg(c.id), a.name)}${c.id === selId ? '<span class="badge accent plain sel">已选</span>' : ""}</button>`).join("")}
          <button class="cand add" type="button" data-toast="已提交生成候选">${icon("plus")}</button></div>
        <div class="slot-actions"><button class="btn sm" type="button" data-toast="已提交生成候选">${icon("wand")}生成候选</button><a class="btn ghost sm" href="#catalog">${icon("image")}从资产库选</a><button class="btn ghost sm" type="button">${icon("upload")}上传</button></div>
      </div>
    </article>`;
  }).join("");
  return videoHead("assets", `<a class="btn primary" href="#video/boards">生成分镜${icon("chev-r")}</a>`) + `
  <div class="ws-bar"><span class="label">故事 V1 · ${esc(st.title)}</span><span class="badge accent plain">已选 4 / 5</span><span class="faint">「雨夜宫门外石道」还没有选定图片</span><span class="spacer"></span>
    <span class="label">生图画质</span><select class="select" style="width:auto;height:26px" aria-label="生图画质"><option>标准</option><option>高</option></select>
    <button class="btn sm" type="button" data-toast="已为 1 项缺图资产提交生成">${icon("wand")}补齐缺图</button></div>
  <div class="ws-body" style="overflow:auto"><div class="slot-list">${rows}</div></div>`;
}

function pageVideoBoards() {
  const b = V.board, D = 15;
  const shots = b.shots;
  const usedAssets = [...new Set(shots.flatMap(s => s.asset_indices || []))];
  const sel = Math.max(0, S.vShot);
  return videoHead("boards", `<button class="btn primary" type="button" data-toast="片段 1 已提交 Pika">${icon("film")}提交成片</button>`) + `
  <div class="ws-bar"><span class="label">分镜</span><span class="vsel"><select class="select" aria-label="分镜版本"><option>V1 · 11/07 23:28</option></select></span><span class="faint">来源故事 V1 · 1 段 · ${V.board.shots.length} 镜 · 单段 ≤ 15 秒</span><span class="spacer"></span><button class="btn sm" type="button" data-toast="已开始生成分镜 V2">${icon("refresh")}重新生成分镜</button></div>
  <div class="ws-body editor">
    <section class="viewer" aria-label="成片预览">
      <div class="viewer-stage"><div class="viewer-frame">
        <div class="viewer-empty">${icon("film")}<b>片段 1 还没有成片</b><p>提交后由 Pika 生成，完成后在这里播放并可下载。</p><button class="btn primary" type="button" data-toast="片段 1 已提交 Pika">提交片段 1</button></div></div></div>
      <div class="transport"><button class="btn play" type="button" disabled aria-label="播放">${icon("play")}</button><span class="tc big">00:00.00</span><span class="tc dim">/ 00:15.00</span><span class="spacer"></span><span class="faint">模型 Pika_Flex_Ref2VA_FirstLast</span></div>
    </section>
    <section class="timeline" aria-label="分镜时间线">
      <div class="tl-bar"><b style="font-weight:600">时间线</b><span class="faint">片段是提交单位，镜头是片段内的切换</span></div>
      <div class="tl-scroll"><div class="tl-grid">
        <div class="tl-heads"><div class="ruler-h"></div><div>片段</div><div>镜头</div></div>
        <div class="tl-tracks">${ruler(D, 1)}
          <div class="tl-lane"><button class="clip" type="button" style="left:0;width:calc(100% - 2px)" aria-pressed="true"><span class="c-thumb" style="background-image:url(${assetImg(V.story.selected["1"])})"></span><span class="c-body"><b>片段 1 · ${esc(b.summary.slice(0, 40))}…</b><small>00:00 – 00:15 · 未提交</small></span></button></div>
          <div class="tl-lane">${shots.map((s, i) => `<button class="clip" type="button" data-vshot="${i}" aria-pressed="${i === sel}" style="left:${pct(s.start, D)};width:calc(${pct(s.end - s.start, D)} - 2px)"><span class="c-body"><b>镜 ${i + 1}</b><small>${(s.end - s.start).toFixed(1)} s</small></span></button>`).join("")}</div>
        </div></div></div>
    </section>
    <aside class="inspector" aria-label="片段详情">
      <div class="insp-sec"><h2 class="insp-title">片段 1</h2><p class="prose-sm">${esc(b.summary)}</p>
        <dl class="kv"><dt>时长</dt><dd class="num">15.00 秒 · ${shots.length} 镜</dd><dt>状态</dt><dd><span class="badge">未提交</span></dd></dl></div>
      <div class="insp-sec"><h3>镜 ${sel + 1} <span class="tc faint">${fmt(shots[sel].start)} – ${fmt(shots[sel].end)}</span></h3><p class="prose-sm" style="color:var(--c-text)">${esc(shots[sel].description)}</p></div>
      <div class="insp-sec"><h3>参考资产<span class="faint" style="font-weight:400">按故事 V1 的选择冻结</span></h3>
        <div class="ref-row">${usedAssets.map(i => { const a = V.story.assets[i]; const id = V.story.selected[String(i)] || V.assets.find(x => x.asset_index === i)?.id; return `<div class="ref-tile">${thumb(assetImg(id), a.name)}<div><b>${esc(a.name)}</b><small>图 ${i + 1}</small></div></div>`; }).join("")}</div></div>
      <div class="insp-sec"><h3>提示词<button class="btn ghost sm act" type="button" data-toast="已复制提示词">${icon("copy")}复制</button></h3><div class="mono-box">${esc(b.clips[0].context)}</div></div>
    </aside>
  </div>`;
}

/* ───────── MV ───────── */
function pageMvList() {
  const rows = PROJECTS.map((p, i) => {
    const steps = [p.listening, p.scripts > 0, p.slots > 0, p.boards > 0, false];
    const cur = steps.indexOf(false);
    return `<tr aria-selected="${i === S.mvSel}" data-mvsel="${i}">
      <td><div class="t-name"><div class="thumb" style="width:40px;display:grid;place-items:center;color:var(--c-text-3)">${icon("music")}</div><div><strong>${esc(p.name)}</strong><small class="num">${p.dur ? fmt(p.dur, false) : "未选歌曲"} · ${p.scripts} 版剧本 · ${p.boards} 版分镜</small></div></div></td>
      <td><span class="steps-mini" aria-label="已完成 ${cur} / 5 步">${steps.map((d, k) => `<i class="${k < cur ? "done" : k === cur ? "cur" : ""}"></i>`).join("")}</span></td>
      <td>${esc(p.stage)}</td>
      <td class="hide-sm num faint">${localTime(p.updated)}</td>
      <td class="r"><a class="btn sm" href="#mv/${["audio", "script", "refs", "shoot", "review"][Math.min(cur, 4)]}">继续${icon("chev-r")}</a></td></tr>`;
  }).join("");
  const p = PROJECTS[S.mvSel];
  return `
  <header class="page-head"><h1>MV 导演台</h1><span class="sub">${PROJECTS.length} 个项目</span><span class="spacer"></span><button class="btn primary" type="button" data-dialog="dlg-new">${icon("plus")}新建项目</button></header>
  <div class="toolbar"><label class="search">${icon("search")}<input class="input" placeholder="搜索项目" aria-label="搜索项目"></label>
    <div class="seg" role="group" aria-label="阶段"><button type="button" aria-pressed="true">全部</button><button type="button" aria-pressed="false">写剧本</button><button type="button" aria-pressed="false">拍摄中</button></div></div>
  <div class="page-body">
    <div class="page-scroll"><table class="table"><thead><tr><th>项目</th><th>进度</th><th>当前阶段</th><th class="hide-sm">更新</th><th class="r"><span class="sr-only">操作</span></th></tr></thead><tbody>${rows}</tbody></table></div>
    <aside class="inspector" aria-label="项目详情">
      <div class="insp-sec"><h2 class="insp-title">${esc(p.name)}</h2>
        <dl class="kv"><dt>歌曲</dt><dd class="num">${p.dur ? fmt(p.dur) : "未选择"}</dd><dt>听感</dt><dd>${p.listening ? "已分析" : "未分析"}</dd><dt>剧本</dt><dd>${p.scripts} 个版本</dd><dt>用图</dt><dd>${p.slots} 张候选</dd><dt>分镜</dt><dd>${p.boards} 个版本</dd><dt>更新</dt><dd class="num">${localTime(p.updated)}</dd></dl></div>
      <div class="insp-sec"><a class="btn primary" href="#mv/shoot">打开项目</a><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" type="button" data-toast="原型：复制为新项目">${icon("copy")}复制项目</button><button class="btn ghost danger" type="button" data-toast="原型：删除前会弹出确认">${icon("trash")}删除</button></div></div>
      <div class="insp-sec"><p class="faint" style="font-size:var(--fs-xs)">旧版「MV 制作」的记录不再出现在界面中，数据仍保留在工作区目录。</p></div>
    </aside>
  </div>`;
}

function mvHead(cur, primary, tools = "") {
  return wsHead({base: "mv", back: "mv", backLabel: "MV 导演台", title: M.name, steps: MSTEPS, cur, done: ["audio", "script", "refs"], tools: songMini() + tools, primary});
}

function parseListening(text) {
  const blocks = text.trim().split(/\n\s*\n/);
  const summary = blocks.shift();
  const cues = [];
  blocks.forEach(b => b.split("\n").forEach(line => {
    const m = line.match(/^(\s*)((?:约\s*)?(\d{2}):(\d{2})(?:\s*[–-]\s*\d{2}:\d{2})?)\s*｜\s*(.*)$/);
    if (m) cues.push({sub: !!m[1], label: m[2], t: +m[3] * 60 + +m[4], text: m[5]});
  }));
  return {summary, cues};
}

function pageMvAudio() {
  const L = parseListening(M.listening);
  const lyr = [];
  M.lyrics.forEach((l, i) => {
    const prev = M.lyrics[i - 1];
    if (prev && l.s - prev.e > 6) lyr.push(`<tr class="gap" data-seek="${prev.e}"><td class="tc">${fmt(prev.e)} – ${fmt(l.s)}</td><td>器乐段 · 无词长啸与失真吉他</td></tr>`);
    lyr.push(`<tr data-seek="${l.s}" data-lyric="${l.s},${l.e}"><td class="tc faint">${fmt(l.s)} – ${fmt(l.e)}</td><td>${esc(l.t)}</td></tr>`);
  });
  return mvHead("audio", `<a class="btn primary" href="#mv/script">写剧本${icon("chev-r")}</a>`) + `
  <div class="ws-body audio-ws">
    <section class="audio-main">
      <div class="audio-hero">
        <div class="song-row"><button class="btn play" type="button" data-act="play" aria-label="播放">${icon("play")}</button><div><h2>该怎么写我.mp3</h2><span class="faint num">${fmt(DUR)} · 歌词 ${M.lyrics.length} 句 · 听感已分析</span></div><span class="spacer"></span>
          <button class="btn" type="button" data-toast="已重新生成听感">${icon("refresh")}重新分析听感</button><button class="btn ghost" type="button">${icon("upload")}更换歌曲</button></div>
        <div class="big-wave" data-seek-bar data-dur="${DUR}" title="点击定位">
          ${ENERGY.map(([a, b, c, l]) => `<span class="energy ${c}" style="left:${pct(a, DUR)};width:${pct(b - a, DUR)}">${l}</span>`).join("")}
          ${waveSvg()}
          <div class="axis">${[0, 15, 30, 45, 60, 75, 90].map(t => `<span style="left:${pct(t, DUR)}">${fmt(t, false)}</span>`).join("")}</div>
          <div class="playhead" data-ph></div>
        </div>
      </div>
      <table class="lyric-table" aria-label="歌词"><tbody>${lyr.join("")}</tbody></table>
    </section>
    <aside class="inspector" aria-label="全曲听感" style="width:auto">
      <div class="insp-sec"><h3>全曲听感<span class="badge ok act">Gemini · 已完成</span></h3><p class="prose-sm" style="color:var(--c-text)">${esc(L.summary)}</p></div>
      ${L.cues.map(c => `<div class="cue ${c.sub ? "sub" : ""}"><button class="tbtn" type="button" data-seek="${c.t}">${esc(c.label.replace(/\s/g, ""))}</button><p>${esc(c.text)}</p></div>`).join("")}
    </aside>
  </div>`;
}

function pageMvScript() {
  const d = M.director;
  const scripts = M.scripts.slice().reverse();
  return mvHead("script", `<a class="btn" href="#mv/refs">下一步 · 用图${icon("chev-r")}</a>`) + `
  <div class="ws-body doc-layout">
    <nav class="vlist" aria-label="剧本版本"><h3>剧本版本 · ${M.scripts.length}<button class="btn ghost icon sm" type="button" aria-label="从空白开始" data-toast="原型：可从空白或当前版本修订">${icon("plus")}</button></h3>
      ${scripts.map(s => `<button class="vitem" type="button" aria-current="${s.v === M.scripts.length}"><span class="vtop"><span class="vtag">V${s.v}</span><b>${esc(s.title || "未命名")}</b></span><small>${s.v === M.scripts.length ? "当前 · 分镜 V5 使用" : s.v === 1 ? "初稿" : "修订"}</small></button>`).join("")}
    </nav>
    <article class="doc"><div class="doc-inner">
      <div class="doc-kicker"><span class="badge accent plain">剧本 V${M.scripts.length}</span><span>导演方案</span><span>·</span><span>${M.scriptsec.length} 段</span><span>·</span><span>${M.refs.length} 张参考图需求</span><span style="flex:1"></span><button class="btn ghost sm" type="button">${icon("edit")}编辑</button></div>
      <h1>${esc(d.title)}</h1>
      <p class="lead">${esc(d.concept)}</p>
      <div class="doc-sec"><h2>视觉风格</h2><p class="lead">${esc(d.visual_style)}</p></div>
      <div class="doc-sec"><h2>段落</h2>
        ${M.scriptsec.map((s, i) => { const r = SECTIONS[i]; return `<div class="scene"><div class="s-meta"><b>${pad(i + 1)}</b>${r ? `<button class="btn ghost sm tc" type="button" data-seek="${r.s}" style="justify-self:start;padding:0 4px">${fmt(r.s, false)}–${fmt(r.e, false)}</button>` : ""}</div><div><h3>${esc(s.t)}</h3><p>${esc(s.n)}</p></div></div>`; }).join("")}
      </div>
    </div></article>
    <aside class="inspector" aria-label="修订">
      <div class="insp-sec"><h3>修订剧本</h3>
        <label class="field"><span>修订要求</span><textarea class="textarea" rows="5" placeholder="例如：让第 3 段的爆发更克制，保留四人同框"></textarea></label>
        <label class="field"><span>写作模型</span><select class="select"><option>gpt-6.1-sol</option></select></label>
        <button class="btn primary" type="button" data-toast="已开始生成剧本 V9">${icon("wand")}生成剧本 V9</button>
      </div>
      <div class="insp-sec"><h3>参考图需求<a class="btn ghost sm act" href="#mv/refs">去用图${icon("chev-r")}</a></h3>
        ${M.refs.map(r => `<div class="ref-tile">${thumb(mvImg(r.id), r.name)}<div><b>${esc(r.name)}</b><small>${esc(r.type)} · ${esc(r.layout)}</small></div></div>`).join("")}
      </div>
    </aside>
  </div>`;
}

function pageMvRefs() {
  const sameType = r => {
    const pool = M.slots.filter(s => s.id !== r.id && (s.type === r.type || (r.type === "完整场景" && s.type === "场景")));
    return [M.slots.find(s => s.id === r.id), ...pool.slice(-3)].filter(Boolean);
  };
  return mvHead("refs", `<a class="btn primary" href="#mv/shoot">生成分镜${icon("chev-r")}</a>`) + `
  <div class="ws-bar"><span class="label">剧本 V${M.scripts.length} 的参考图</span><span class="badge ok">${M.refs.length} / ${M.refs.length} 已就绪</span><span class="faint">分镜生成时冻结当时的选择</span><span class="spacer"></span><button class="btn sm" type="button" data-toast="已为全部槽位重新生成候选">${icon("wand")}全部重新生成</button></div>
  <div class="ws-body" style="grid-template-columns:minmax(0,1fr) var(--w-inspector);min-height:0">
    <div style="overflow:auto;min-height:0"><div class="slot-list">
      ${M.refs.map((r, i) => `<article class="slot">
        <div class="slot-main">${thumb(mvImg(r.id), r.name)}</div>
        <div class="slot-meta">
          <div class="top"><span class="n">图 ${r.n}</span><h3>${esc(r.name)}</h3><span class="chip">${esc(r.type)}</span><span class="chip">${esc(r.layout)}</span><span style="flex:1"></span><span class="badge ok">已选</span></div>
          <p class="faint" style="font-size:var(--fs-xs)">被分镜 V5 的 ${M.clips.filter(c => c.pic === r.n).length} 个镜头引用</p>
          <div class="cand-strip">${sameType(r).map(s => `<button class="cand" type="button" aria-pressed="${s.id === r.id}" data-toast="已替换「${esc(r.name)}」">${thumb(mvImg(s.id), s.name)}${s.id === r.id ? '<span class="badge accent plain sel">已选</span>' : ""}</button>`).join("")}<button class="cand add" type="button" data-toast="已提交生成">${icon("plus")}</button></div>
          <div class="slot-actions"><button class="btn sm" type="button" data-toast="已提交生成">${icon("wand")}重新生成</button><button class="btn ghost sm" type="button">${icon("upload")}上传</button><button class="btn ghost sm" type="button">${icon("text")}查看提示词</button></div>
        </div></article>`).join("")}
    </div></div>
    <aside class="inspector" aria-label="资产库">
      <div class="insp-sec"><h3>资产库<a class="btn ghost sm act" href="#catalog">全部${icon("chev-r")}</a></h3><label class="search">${icon("search")}<input class="input" placeholder="搜索图片名称" aria-label="搜索资产"></label><p class="faint" style="font-size:var(--fs-xs)">把图片拖到左侧槽位即可替换。</p></div>
      <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;padding:12px 16px 16px">${M.slots.slice(0, 14).map(s => `<button class="m-card" type="button" draggable="true">${thumb(mvImg(s.id), s.name)}<small>${esc(s.name)}</small></button>`).join("")}</div>
    </aside>
  </div>`;
}

function mvTimeline(review = false) {
  const z = S.zoom;
  const clips = M.clips.map((c, i) => {
    const st = CLIP_STATE[i].st || "none", sec = clipSection(c);
    const take = CLIP_STATE[i].takes?.find(t => t.live);
    return `<button class="clip st-${st}" type="button" data-shot="${i}" aria-pressed="${i === S.shot}" style="left:${pct(c.s, DUR)};width:calc(${pct(c.e - c.s, DUR)} - 2px)" title="镜 ${i + 1} · ${esc(sec.title)} · ${stateLabel(st)[1]}">
      <span class="c-thumb" style="background-image:url(${refImg(c.pic)})"></span><span class="c-body"><b>${pad(i + 1)} ${esc(sec.title)}</b><small>${review ? (take ? "T" + take.n + (take.hd ? " · 超分" : "") : "缺片") : (c.e - c.s).toFixed(2) + " s"}</small></span><span class="c-state"></span></button>`;
  }).join("");
  const secs = SECTIONS.map(s => `<span class="section-blk" style="left:${pct(s.s, DUR)};width:calc(${pct(s.e - s.s, DUR)} - 2px)"><b>${s.n}</b>${esc(s.title)}</span>`).join("");
  const lyr = M.lyrics.map(l => `<span class="lyric" data-lyric="${l.s},${l.e}" style="left:${pct(l.s, DUR)};width:calc(${pct(l.e - l.s, DUR)} - 2px)" title="${esc(l.t)}">${esc(l.t)}</span>`).join("");
  return `<section class="timeline" aria-label="时间线">
    <div class="tl-bar"><b style="font-weight:600">时间线</b>
      <span class="legend"><span><span class="dot ok"></span>已成片</span><span><span class="dot run"></span>生成中</span><span><span class="dot err"></span>失败</span><span><span class="dot"></span>未生成</span></span>
      <span class="spacer"></span><span class="faint" style="font-size:var(--fs-xs)">空格 播放 · [ ] 切换镜头</span>
      <div class="seg" role="group" aria-label="缩放">${[[1, "适应"], [2, "2×"], [4, "4×"]].map(([v, l]) => `<button type="button" data-zoom="${v}" aria-pressed="${z === v}">${l}</button>`).join("")}</div></div>
    <div class="tl-scroll"><div class="tl-grid" style="width:calc(76px + (100% - 76px) * ${z})">
      <div class="tl-heads"><div class="ruler-h"></div><div>镜头</div><div class="short">段落</div><div class="short">歌词</div><div>音频</div></div>
      <div class="tl-tracks">${ruler(DUR, z)}
        <div class="tl-lane">${clips}</div>
        <div class="tl-lane short">${secs}</div>
        <div class="tl-lane short">${lyr}</div>
        <div class="tl-lane">${waveSvg()}</div>
        ${M.clips.map(c => `<span class="marker" style="left:${pct(c.s, DUR)}"></span>`).join("")}
        <div class="playhead" data-ph></div>
      </div></div></div>
  </section>`;
}

function shotViewer(review) {
  const i = S.shot, c = M.clips[i], cs = CLIP_STATE[i], sec = clipSection(c);
  const has = cs.st === "ok";
  const take = cs.takes?.find(t => t.live);
  let overlay = "";
  if (!has && !review) {
    overlay = cs.st === "run"
      ? `<div class="viewer-empty"><span class="badge run">生成中 · ${cs.pct}%</span><b>镜 ${pad(i + 1)} 正在生成</b><p>已排队到 H3，可继续编辑其他镜头；完成后自动出现在这里。</p></div>`
      : cs.st === "err"
        ? `<div class="viewer-empty"><span class="badge err">生成失败</span><b>${esc(cs.msg)}</b><p>输入快照已保存，重试会沿用相同的提示词和参考图。</p><button class="btn primary" type="button" data-toast="已重新排队镜 ${pad(i + 1)}">重试本镜</button></div>`
        : `<div class="viewer-empty">${icon("film")}<b>本镜还没有成片</b><p>画面为主参考图「${esc(M.refs[c.pic - 1].name)}」。确认提示词后即可生成。</p><button class="btn primary" type="button" data-toast="镜 ${pad(i + 1)} 已加入队列">生成本镜</button></div>`;
  } else if (!has && review) {
    overlay = `<div class="viewer-empty"><span class="badge">缺片</span><b>镜 ${pad(i + 1)} 没有可用成片</b><p>连看时以参考图占位；导出前可在拍摄步骤补齐。</p><a class="btn" href="#mv/shoot">去拍摄</a></div>`;
  }
  return `<section class="viewer" aria-label="预览">
    <div class="viewer-stage"><div class="viewer-frame">${thumb(refImg(c.pic), M.refs[c.pic - 1].name, "width:100%;height:100%;border-radius:0;" + (has ? "" : "opacity:.4"))}
      <div class="overlay-tl"><span class="ovl">镜 ${pad(i + 1)} · ${esc(sec.title)}</span>${take ? `<span class="ovl">T${take.n}</span>` : ""}</div>
      <div class="overlay-tr">${has ? `<span class="ovl">${S.quality}</span>` : ""}</div>${overlay}</div></div>
    <div class="transport">
      <button class="btn ghost icon" type="button" data-act="prev" aria-label="上一镜 [">${icon("prev")}</button>
      <button class="btn play" type="button" data-act="play" aria-label="播放">${icon("play")}</button>
      <button class="btn ghost icon" type="button" data-act="next" aria-label="下一镜 ]">${icon("next")}</button>
      <span class="tc big" data-tc-now>00:00.00</span><span class="tc dim">/ ${fmt(DUR)}</span>
      <span class="tc dim" style="margin-left:8px">镜内 <span data-tc-shot>0.00</span> / ${(c.e - c.s).toFixed(2)}</span>
      <span class="spacer"></span>
      ${review ? "" : `<button class="btn ghost sm" type="button" data-act="loop" aria-pressed="${S.loop}" style="${S.loop ? "color:var(--c-accent-text)" : ""}">${icon("loop")}循环本镜</button>`}
      <div class="seg" role="group" aria-label="画质">${["原片", "超分"].map(q => `<button type="button" data-quality="${q}" aria-pressed="${S.quality === q}">${q}</button>`).join("")}</div>
      <button class="btn ghost icon sm" type="button" aria-label="对比两个版本" title="A/B 对比">${icon("compare")}</button>
      <button class="btn ghost icon sm" type="button" aria-label="全屏">${icon("expand")}</button>
    </div>
  </section>`;
}

function shotInspector() {
  const i = S.shot, c = M.clips[i], cs = CLIP_STATE[i], sec = clipSection(c);
  const [cls, label] = stateLabel(cs.st);
  const takes = cs.takes || [];
  const tabs = [["shot", "镜头"], ["prompt", "提示词"], ["takes", "成片", takes.length]];
  let body;
  if (S.shotTab === "shot") {
    body = `<div class="insp-sec">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><span class="badge ${cls}">${label}</span><span class="chip">${esc(c.entry)}</span><span class="chip">段落 ${sec.n}</span></div>
        <h2 class="insp-title">镜 ${pad(i + 1)} · ${esc(sec.title)}</h2>
        <p class="tc faint">${fmt(c.s)} → ${fmt(c.e)} · ${(c.e - c.s).toFixed(2)} 秒</p>
      </div>
      <div class="insp-sec">
        <div class="plan-block"><h4>开场画面</h4><p>${esc(c.opening)}</p></div>
        <div class="plan-block"><h4>动作</h4><p>${esc(c.action)}</p></div>
        ${c.ending ? `<div class="plan-block"><h4>结尾</h4><p>${esc(c.ending)}</p></div>` : ""}
        ${c.continuity ? `<details class="plan-block"><summary class="faint" style="cursor:pointer;font-size:var(--fs-xs)">连贯性约束</summary><p style="margin-top:4px">${esc(c.continuity)}</p></details>` : ""}
      </div>
      <div class="insp-sec"><h3>参考图</h3><div class="ref-row"><div class="ref-tile">${thumb(refImg(c.pic), M.refs[c.pic - 1].name)}<div><b>${esc(M.refs[c.pic - 1].name)}</b><small>图 ${c.pic} · 主参考</small></div></div></div></div>`;
  } else if (S.shotTab === "prompt") {
    body = `<div class="insp-sec"><h3>提示词<span class="act" style="display:flex;gap:4px"><button class="btn ghost sm" type="button" data-toast="已开始改写本镜提示词">${icon("wand")}改写</button><button class="btn ghost icon sm" type="button" aria-label="更多">${icon("more")}</button></span></h3>
      <textarea class="textarea" rows="16" style="font-size:var(--fs-sm);line-height:1.65">${esc(c.prompt)}</textarea>
      <p class="faint" style="font-size:var(--fs-xs)">&lt;Picture n&gt; 对应参考图编号。修改只影响之后的生成；已有成片保留各自的输入快照。</p></div>`;
  } else {
    body = takes.length ? `<div class="insp-sec">${takes.map(t => `<div class="take ${t.live ? "on" : ""}">${thumb(refImg(c.pic), "T" + t.n)}<div><b>T${t.n}</b><small>${esc(t.note)}</small></div><button class="btn ghost icon sm" type="button" aria-label="更多">${icon("more")}</button></div>`).join("")}
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn sm" type="button" data-toast="已设为连看版本">设为连看版本</button><button class="btn sm" type="button" data-toast="已提交超分">超分</button><button class="btn ghost sm" type="button">${icon("download")}下载</button></div></div>`
      : `<div class="empty" style="padding:40px 16px">${icon("film")}<p>本镜还没有成片版本。</p></div>`;
  }
  return `<aside class="inspector" aria-label="镜头详情">
    <div class="tabs" role="tablist">${tabs.map(([k, l, n]) => `<button type="button" role="tab" aria-selected="${S.shotTab === k}" data-shottab="${k}">${l}${n ? `<span class="count">${n}</span>` : ""}</button>`).join("")}</div>
    ${body}
    <div class="insp-sec" style="position:sticky;bottom:0;z-index:3;background:var(--c-panel);border-top:1px solid var(--c-line)">
      <div class="gen-box">
        <div class="row"><span class="chip">H3</span><span class="chip">参考图 1</span><span class="chip">首帧：上一镜尾帧</span><span class="spacer"></span><button class="btn ghost sm" type="button" data-toast="原型：打开本镜生成设置">设置</button></div>
        <div class="row">${cs.st === "run" ? `<button class="btn" type="button" style="flex:1" data-toast="已取消镜 ${pad(i + 1)}">取消生成</button>` : `<button class="btn primary" type="button" style="flex:1" data-toast="镜 ${pad(i + 1)} 已加入队列">${icon("wand")}${cs.st === "err" ? "重试本镜" : takes.length ? "再生成一版" : "生成本镜"}</button>`}</div>
        <p class="faint" style="font-size:var(--fs-xs)">使用歌曲区间 ${fmt(c.s)} – ${fmt(c.e)}</p>
      </div>
    </div>
  </aside>`;
}

function pageMvShoot() {
  const ok = CLIP_STATE.filter(c => c.st === "ok").length;
  return mvHead("shoot", "", `<button class="btn" type="button" data-dialog="dlg-batch">${icon("layers")}批量生成</button>`) + `
  <div class="ws-bar">
    <span class="label">分镜</span><span class="vsel"><select class="select" aria-label="分镜版本"><option>V5 · 11/28 12:08</option><option>V4</option><option>V3</option><option>V2</option><option>V1</option></select></span>
    <span class="faint">来源剧本 V8 · ${M.clips.length} 镜 · 单镜 ≤ 15 秒</span>
    <span class="spacer"></span>
    <span class="badge ok">${ok} 已成片</span><span class="badge run">1 生成中</span><span class="badge err">1 失败</span>
    <button class="btn ghost sm" type="button" data-toast="原型：打开生成新版分镜抽屉">${icon("refresh")}生成新版分镜</button>
  </div>
  <div class="ws-body editor">${shotViewer(false)}${mvTimeline(false)}${shotInspector()}</div>`;
}

function pageMvReview() {
  const ok = CLIP_STATE.filter(c => c.st === "ok").length;
  const joins = M.clips.slice(0, -1).map((c, i) => {
    const a = CLIP_STATE[i].st === "ok", b = CLIP_STATE[i + 1].st === "ok";
    const [cls, txt] = a && b ? ["ok", "尾帧接首帧"] : !a && !b ? ["", "两镜都缺片"] : ["pause", (a ? "镜 " + pad(i + 2) : "镜 " + pad(i + 1)) + " 缺片"];
    return `<div class="job" style="grid-template-columns:20px minmax(0,1fr) auto"><span class="dot ${cls}"></span><div><b>${pad(i + 1)} → ${pad(i + 2)}</b><small>${txt}</small></div><button class="btn ghost sm tc" type="button" data-seek="${Math.max(0, M.clips[i + 1].s - 1.5)}">${fmt(M.clips[i + 1].s, false)}</button></div>`;
  }).join("");
  return mvHead("review", `<button class="btn primary" type="button" data-toast="原型：缺片时会先确认处理方式">${icon("download")}合并导出</button>`) + `
  <div class="ws-bar"><span class="label">连看</span><span class="vsel"><select class="select" aria-label="分镜版本"><option>分镜 V5</option></select></span><span class="badge accent plain">${ok} / ${M.clips.length} 镜有成片</span><span class="faint">缺片以参考图占位，导出前可补齐</span><span class="spacer"></span></div>
  <div class="ws-body editor">${shotViewer(true)}${mvTimeline(true)}
    <aside class="inspector" aria-label="接点与导出">
      <div class="insp-sec"><h3>导出</h3>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px"><label class="field"><span>画质</span><select class="select"><option>优先超分</option><option>全部原片</option></select></label><label class="field"><span>缺片处理</span><select class="select"><option>参考图静帧</option><option>黑场</option><option>跳过</option></select></label></div>
        <p class="faint" style="font-size:var(--fs-xs)">导出使用每镜的连看版本；可在时间线上切换。</p></div>
      <div class="insp-sec" style="padding-bottom:4px"><h3>接点检查<span class="faint" style="font-weight:400">${M.clips.length - 1} 处</span></h3></div>
      ${joins}
    </aside>
  </div>`;
}

/* ───────── 资产库 ───────── */
function pageCatalog() {
  const types = {};
  M.slots.forEach(s => { types[s.type] = (types[s.type] || 0) + 1; });
  const sel = M.slots[S.cat];
  const usedBy = M.refs.find(r => r.id === sel.id);
  return `
  <header class="page-head"><h1>资产库</h1><span class="sub">共 120 张 · 按图片内容去重</span><span class="spacer"></span><button class="btn primary" type="button">${icon("upload")}上传图片</button></header>
  <div class="toolbar"><label class="search">${icon("search")}<input class="input" placeholder="搜索图片名称" aria-label="搜索图片"></label><span class="faint">当前筛选：该怎么写我 · ${M.slots.length} 张</span><span class="spacer"></span>
    <div class="seg" role="group" aria-label="缩略图大小"><button type="button" aria-pressed="false">小</button><button type="button" aria-pressed="true">中</button><button type="button" aria-pressed="false">大</button></div></div>
  <div class="page-body">
    <aside class="filter-col" aria-label="筛选">
      <div><h4>来源项目</h4>${[["全部", 120], ["该怎么写我", M.slots.length], ["风月吻眉梢", null], ["雨夜拦驾（视频库）", 8]].map(([n, c], i) => `<label><input type="radio" name="proj" ${i === 1 ? "checked" : ""}>${n}<span class="count">${c ?? ""}</span></label>`).join("")}</div>
      <div><h4>类型</h4>${Object.entries(types).map(([t, c]) => `<label><input type="checkbox" checked>${t}<span class="count">${c}</span></label>`).join("")}</div>
      <div><h4>来源</h4>${["生成", "上传", "历史导入"].map(t => `<label><input type="checkbox" checked>${t}</label>`).join("")}</div>
    </aside>
    <div class="page-scroll"><div class="media-grid">${M.slots.map((s, i) => `<button class="m-card" type="button" data-cat="${i}" aria-pressed="${i === S.cat}">${thumb(mvImg(s.id), s.name)}<b>${esc(s.name)}</b><small>${esc(s.type)} · 该怎么写我</small></button>`).join("")}</div></div>
    <aside class="inspector" aria-label="图片详情">
      <div class="insp-sec">${thumb(mvImg(sel.id), sel.name, "width:100%")}<h2 class="insp-title">${esc(sel.name)}</h2>
        <dl class="kv"><dt>类型</dt><dd>${esc(sel.type)}</dd><dt>尺寸</dt><dd class="num">1536 × 864</dd><dt>来源</dt><dd>生成 · 该怎么写我</dd><dt>引用</dt><dd>${usedBy ? `分镜 V5 · 图 ${usedBy.n} · ${M.clips.filter(c => c.pic === usedBy.n).length} 个镜头` : '<span class="faint">当前没有分镜引用</span>'}</dd></dl></div>
      <div class="insp-sec"><button class="btn primary" type="button" data-toast="已放入当前项目的用图候选">用于当前项目</button><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" type="button">${icon("text")}查看提示词</button><button class="btn ghost" type="button">${icon("download")}下载</button></div></div>
    </aside>
  </div>`;
}

/* ───────── 调用记录 ───────── */
const ROLE = {rewrite: "改写", gemini: "听感", vision: "视觉", asr: "语音识别", image: "生图", video: "视频"};
const TAG = {"mv-rewrite-clip": "单镜改写", "mv-storyboard": "分镜编写", "mv-cut-plan": "切镜规划", "mv-h3-prompt": "镜头提示词", "music-listening": "听感分析", "mv-lyrics-1": "歌词识别", "mv-direction": "创作方向"};
const STATUS = {succeeded: ["ok", "已完成"], failed: ["err", "失败"], running: ["run", "处理中"], interrupted: ["pause", "已中断"]};
function pageCalls() {
  const list = CALLS.filter(c => S.callFilter === "全部" || STATUS[c.status]?.[1] === S.callFilter);
  const sel = list[Math.min(S.call, list.length - 1)];
  return `
  <header class="page-head"><h1>调用记录</h1><span class="sub">请求状态、耗时与返回结果 · 密钥和媒体编码不会显示</span></header>
  <div class="toolbar">
    <select class="select" style="width:auto" aria-label="关联范围"><option>全部范围</option><option>视频分析轮次</option><option>MV 项目</option><option>任务或跟踪</option></select>
    <label class="search">${icon("search")}<input class="input" placeholder="关联 ID / 调用 ID" aria-label="关联 ID"></label>
    <div class="seg" role="group" aria-label="调用状态">${["全部", "失败", "处理中", "已完成", "已中断"].map(s => `<button type="button" data-callf="${s}" aria-pressed="${S.callFilter === s}">${s}</button>`).join("")}</div>
    <span class="spacer"></span><label style="display:flex;gap:6px;align-items:center;color:var(--c-text-2)"><input type="checkbox" style="accent-color:var(--c-accent)">展开重复轮询</label>
  </div>
  <div class="page-body">
    <div class="page-scroll">${list.length ? `<table class="table"><thead><tr><th>时间</th><th>操作</th><th class="hide-sm">模型</th><th>状态</th><th class="r">耗时</th><th class="r hide-sm">Token</th></tr></thead><tbody>
      ${list.map((c, i) => { const [k, l] = STATUS[c.status] || ["", c.status]; return `<tr data-call="${i}" aria-selected="${c === sel}"><td class="num faint">${localTime(c.start)}</td><td><strong style="font-weight:500">${TAG[c.tag] || ROLE[c.role] || c.role}</strong> <span class="tc faint">${esc(c.tag || "")}</span></td><td class="hide-sm">${esc(c.model)}</td><td><span class="badge ${k}">${l}</span></td><td class="r num">${c.el?.toFixed(1)} s</td><td class="r num hide-sm faint">${c.tok?.toLocaleString() ?? "—"}</td></tr>`; }).join("")}
    </tbody></table>` : `<div class="empty">${icon("activity")}<h3>没有符合条件的调用</h3><p>调整状态筛选或清空关联 ID。</p></div>`}</div>
    ${sel ? `<aside class="inspector" aria-label="调用详情">
      <div class="insp-sec"><div style="display:flex;gap:8px;align-items:center"><span class="badge ${STATUS[sel.status]?.[0]}">${STATUS[sel.status]?.[1]}</span><span class="chip">${ROLE[sel.role] || sel.role}</span></div>
        <h2 class="insp-title">${TAG[sel.tag] || sel.tag}</h2>
        <dl class="kv"><dt>调用 ID</dt><dd class="tc">${esc(sel.id)}</dd><dt>关联</dt><dd class="tc">${esc(sel.owner)}</dd><dt>开始</dt><dd class="num">${localTime(sel.start)}</dd><dt>耗时</dt><dd class="num">${sel.el} 秒 · 第 ${sel.attempt} 次</dd><dt>HTTP</dt><dd class="num">${sel.http ?? "—"}</dd><dt>Token</dt><dd class="num">${sel.pt ?? "—"} 输入 · ${sel.ct ?? "—"} 输出</dd></dl></div>
      ${sel.err ? `<div class="insp-sec"><h3 style="color:var(--c-err)">${icon("alert")}错误</h3><p class="prose-sm" style="color:var(--c-text)">${esc(sel.err)}</p></div>` : ""}
      <div class="insp-sec"><h3>接口</h3><div class="mono-box">${esc(sel.url)}</div><div style="display:flex;gap:8px"><button class="btn sm" type="button">查看请求</button><button class="btn sm" type="button">查看响应</button></div></div>
    </aside>` : ""}
  </div>`;
}

/* ───────── router & shell ───────── */
const ROUTES = {
  library: pageLibrary, "video/analysis": pageVideoAnalysis, "video/story": pageVideoStory, "video/assets": pageVideoAssets, "video/boards": pageVideoBoards,
  mv: pageMvList, "mv/audio": pageMvAudio, "mv/script": pageMvScript, "mv/refs": pageMvRefs, "mv/shoot": pageMvShoot, "mv/review": pageMvReview,
  catalog: pageCatalog, calls: pageCalls
};
const TITLES = {library: "视频库", video: "视频工作区", mv: "MV 导演台", catalog: "资产库", calls: "调用记录"};

function renderNav(route) {
  const top = route.split("/")[0];
  const items = [["library", "film", "视频库", 1, ["library", "video"]], ["mv", "music", "MV 导演台", PROJECTS.length, ["mv"]], ["catalog", "image", "资产库", 120, ["catalog"]], ["calls", "activity", "调用记录", null, ["calls"]]];
  document.getElementById("nav").innerHTML = items.map(([h, ic, l, n, keys]) =>
    `<a class="nav-item" href="#${h}" ${keys.includes(top) ? 'aria-current="page"' : ""} title="${l}">${icon(ic)}<span class="label">${l}</span>${n != null ? `<span class="count">${n}</span>` : ""}</a>`).join("");
  document.getElementById("recent").innerHTML = [
    ["#mv/shoot", "music", "该怎么写我", "MV · 拍摄 · 镜 01"],
    ["#video/analysis", "film", "Portrait_480p_5s_00002_", "视频 · 分析第 4 轮"],
    ["#mv/script", "music", "风月吻眉梢 · v2 实测", "MV · 剧本 V5"]
  ].map(([h, ic, t, s]) => `<a href="${h}">${icon(ic)}<span>${esc(t)}</span><small>${esc(s)}</small></a>`).join("");
}

let lastRoute = "";
function render() {
  let route = location.hash.slice(1) || "library";
  if (!ROUTES[route]) route = "library";
  const sameRoute = route === lastRoute;
  const keep = sameRoute ? {
    tl: document.querySelector(".tl-scroll")?.scrollLeft, insp: document.querySelector(".editor > .inspector, .page-body > .inspector")?.scrollTop,
    page: document.querySelector(".page-scroll")?.scrollTop
  } : {};
  const vid = document.getElementById("vid");
  const vidT = vid && sameRoute ? vid.currentTime : 0;
  main.innerHTML = ROUTES[route]();
  renderNav(route);
  const isWs = route.includes("/");
  app.classList.toggle("is-rail", S.railPref ?? isWs);
  document.title = (TITLES[route.split("/")[0]] || "") + " · VideoReplicator 原型";
  if (keep.tl != null) document.querySelector(".tl-scroll").scrollLeft = keep.tl;
  if (keep.insp != null) { const el = document.querySelector(".editor > .inspector, .page-body > .inspector"); if (el) el.scrollTop = keep.insp; }
  if (keep.page != null) { const el = document.querySelector(".page-scroll"); if (el) el.scrollTop = keep.page; }
  const nv = document.getElementById("vid");
  if (nv) {
    if (clock.el !== nv) clock.attach(nv, VDUR);
    if (vidT) nv.addEventListener("loadedmetadata", () => { nv.currentTime = vidT; }, {once: true});
  } else if (route.startsWith("mv/")) {
    if (clock.el !== song) clock.attach(song, DUR);
  } else if (clock.el && !clock.paused) {
    clock.pause();
  }
  clock.range = route === "mv/shoot" && S.loop ? [M.clips[S.shot].s, M.clips[S.shot].e] : null;
  if (route === "mv/shoot") fillBatch();
  lastRoute = route;
}

function fillBatch() {
  const el = document.getElementById("batch-list");
  const pending = M.clips.map((c, i) => CLIP_STATE[i].st === "ok" || CLIP_STATE[i].st === "run" ? null : i).filter(i => i !== null);
  el.innerHTML = M.clips.map((c, i) => {
    const st = CLIP_STATE[i].st, [cls, lab] = stateLabel(st);
    return `<label><input type="checkbox" ${pending.includes(i) ? "checked" : ""} ${st === "run" ? "disabled" : ""}><span class="tc faint">${pad(i + 1)}</span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(clipSection(c).title)} · <span class="faint">${esc(c.opening.slice(0, 26))}…</span></span><span class="badge ${cls}">${lab}</span></label>`;
  }).join("");
  document.getElementById("batch-note").textContent = `将按镜号依次提交 ${pending.length} 个镜头`;
}

function selectShot(i, seek = true) {
  S.shot = Math.max(0, Math.min(M.clips.length - 1, i));
  if (seek) clock.time = M.clips[S.shot].s;
  render();
}

function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.classList.add("show");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove("show"), 1800);
}

function setTheme(next) {
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("vr-proto-theme", next); } catch { /* storage unavailable */ }
  const b = document.querySelector("[data-act=theme]");
  b.setAttribute("aria-pressed", String(next === "light"));
  b.innerHTML = icon(next === "light" ? "moon" : "sun") + `<span class="label">${next === "light" ? "深色" : "浅色"}</span>`;
}

document.addEventListener("click", e => {
  const t = e.target.closest("button, a, [data-seek-bar], tr[data-href], tr[data-mvsel], tr[data-call]");
  if (!t) return;
  const d = t.dataset;
  const route = location.hash.slice(1) || "library";
  if (d.toast) toast(d.toast);
  if (d.dialog) document.getElementById(d.dialog).showModal();
  if (t.hasAttribute("data-close")) t.closest("dialog")?.close();
  if (t.closest(".seg") && t.tagName === "BUTTON" && !d.zoom && !d.quality && !d.callf) {
    t.parentElement.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b === t)));
  }
  if (d.seekBar !== undefined) {
    const r = t.getBoundingClientRect();
    clock.time = (e.clientX - r.left) / r.width * Number(d.dur);
    return;
  }
  if (d.href && t.tagName === "TR") { if (!e.target.closest("a, button")) location.hash = d.href; return; }
  if (d.mvsel) { if (!e.target.closest("a, button")) { S.mvSel = +d.mvsel; render(); } return; }
  if (d.call) { S.call = +d.call; render(); return; }
  if (d.seek) { clock.time = +d.seek; if (clock.paused) clock.play(); }
  if (d.shot) return selectShot(+d.shot);
  if (d.vshot) { S.vShot = +d.vshot; if (route === "video/analysis") { S.vTab = "shots"; clock.time = V.result.shots[S.vShot].start; } render(); return; }
  if (d.vtab) { S.vTab = d.vtab; render(); return; }
  if (d.shottab) { S.shotTab = d.shottab; render(); return; }
  if (d.zoom) { S.zoom = +d.zoom; render(); return; }
  if (d.quality) { S.quality = d.quality; render(); return; }
  if (d.cat) { S.cat = +d.cat; render(); return; }
  if (d.callf) { S.callFilter = d.callf; S.call = 0; render(); return; }
  switch (d.act) {
    case "theme": setTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light"); break;
    case "rail": S.railPref = !app.classList.contains("is-rail"); app.classList.toggle("is-rail", S.railPref); break;
    case "queue": document.getElementById("queue").classList.add("open"); document.getElementById("queue").setAttribute("aria-hidden", "false"); break;
    case "queue-close": document.getElementById("queue").classList.remove("open"); document.getElementById("queue").setAttribute("aria-hidden", "true"); break;
    case "play": clock.toggle(); break;
    case "loop": S.loop = !S.loop; render(); break;
    case "prev": case "next": {
      const dir = d.act === "next" ? 1 : -1;
      if (route === "video/analysis") { const n = Math.max(0, Math.min(V.result.shots.length - 1, S.vShot + dir)); S.vShot = n; clock.time = V.result.shots[n].start; render(); }
      else selectShot(S.shot + dir);
      break;
    }
  }
});

document.addEventListener("keydown", e => {
  if (e.target.closest("input, textarea, select, [contenteditable]")) return;
  const route = location.hash.slice(1);
  if (!route.startsWith("mv/") && route !== "video/analysis") return;
  if (e.code === "Space" && !e.target.closest("button, a")) { e.preventDefault(); clock.toggle(); }
  if (route === "mv/shoot" || route === "mv/review") {
    if (e.key === "[") selectShot(S.shot - 1);
    if (e.key === "]") selectShot(S.shot + 1);
  }
});

window.addEventListener("hashchange", render);
setTheme(document.documentElement.dataset.theme || "dark");
render();
