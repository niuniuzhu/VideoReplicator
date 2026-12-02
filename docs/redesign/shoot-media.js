// 拍摄 + 素材栏 design prototype: one workspace where the shot timeline and the
// project's reference materials (formerly the 用图 step) live side by side.
const D = window.SHOOT_DATA;
const IMG = id => `http://127.0.0.1:8765/api/mv2/assets/${id}`;
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"})[c]);
const clock = (t, tenth = true) => {
  const m = Math.floor(t / 60), s = t - m * 60;
  return String(m).padStart(2, "0") + ":" + (tenth ? s.toFixed(1).padStart(4, "0") : String(Math.floor(s)).padStart(2, "0"));
};
const $ = id => document.getElementById(id);
const ref = n => D.refs.find(r => r.n === n);
const shortType = r => [r.type, r.layout.replace(/^人物|^群像|^完整|^单件/, "")].filter(Boolean).join(" · ");

// Shot states are illustrative so every clip state appears once.
const STATUS = ["done", "fail", "fail", "run", "none", "none", "fail", "none", "none"];
const STATUS_TEXT = {done: "已成片", run: "生成中 46%", fail: "生成失败", none: "未生成"};

const ui = {
  state: "board",        // "board" | "prep"
  sel: {kind: "shot", i: 3},
  lastShot: 3,
  prepSel: null,         // material focused on the prep board
  missing: new Set([4]), // prep state: material 4 has no image yet
  generating: new Set(),
};

function usesOf(n) { return D.clips.map((c, i) => ({c, i})).filter(({c}) => c.pictures.includes(n)); }
function thumb(r, cls = "") {
  return `<span class="bin-thumb ${cls}"><img src="${IMG(r.asset)}" alt="" loading="lazy"><b class="bin-n">${r.n}</b></span>`;
}

function renderToolbar() {
  const t = $("toolbar");
  if (ui.state === "prep") {
    t.innerHTML = `<label>分镜<span class="muted">尚未生成</span></label><label>来源剧本<select><option>V8 · 把窗打开</option></select></label>`;
    return;
  }
  t.innerHTML = `<label>当前分镜<select><option>V5</option><option>V4</option><option>V3</option></select></label>
    <span class="muted">来源剧本 V8</span>
    <button type="button" class="btn">生成新版分镜</button>
    <button type="button" class="btn ghost"><svg class="i"><use href="#i-chev-d"/></svg>分镜设置</button>
    <button type="button" class="btn end">批量生成视频</button>`;
}

function renderBin() {
  const shot = ui.sel.kind === "shot" ? D.clips[ui.sel.i] : null;
  const hint = shot
    ? `<b>镜 ${String(ui.sel.i + 1).padStart(2, "0")}</b> 用到 ${shot.pictures.length} 张，已用描边标出`
    : `<b>素材 ${ui.sel.n}</b> 用在 ${usesOf(ui.sel.n).length} 个镜头里`;
  $("bin").innerHTML = `<div class="bin-head"><h2>素材</h2><span class="count">${D.refs.length}/${D.slotLimit}</span>
      <button type="button" class="icon" title="添加空槽位 · 批量生成 · 按剧本补图" aria-label="素材操作"><svg class="i"><use href="#i-more"/></svg></button></div>
    <p class="bin-hint">${hint}</p>
    <div class="bin-list">${D.refs.map(r => {
      const inShot = shot?.pictures.includes(r.n);
      const main = shot?.picture === r.n;
      const pressed = ui.sel.kind === "ref" && ui.sel.n === r.n;
      return `<button type="button" class="bin-item ${inShot ? "in-shot" : ""}" data-ref="${r.n}" aria-pressed="${pressed}" title="${esc(r.name)}">
        <span class="bin-thumb"><img src="${IMG(r.asset)}" alt="" loading="lazy"><b class="bin-n">${r.n}</b>${main ? '<span class="bin-flag">主</span>' : ""}
        <span class="bin-grip" title="拖动调整编号（提示词里的 Picture N）"><svg class="i"><use href="#i-grip"/></svg></span></span>
        <span class="bin-name">${esc(r.name)}</span><small>${esc(shortType(r))}</small></button>`;
    }).join("")}</div>
    <div class="bin-foot"><button type="button" class="btn ghost"><svg class="i"><use href="#i-plus"/></svg><span>添加素材</span></button></div>`;
}

function renderStage() {
  const s = $("stage");
  if (ui.sel.kind === "ref") {
    const r = ref(ui.sel.n);
    s.innerHTML = `<div class="viewer"><img src="${IMG(r.asset)}" alt="${esc(r.name)}"><span class="viewer-tag"><b>素材 ${r.n}</b>${esc(r.name)}</span></div>
      <div class="viewer-note"><svg class="i"><use href="#i-image"/></svg>素材原图 · 1536×864<span class="end">${esc(r.ratio)}</span></div>`;
    return;
  }
  const c = D.clips[ui.sel.i], r = ref(c.picture), st = STATUS[ui.sel.i];
  const note = st === "done" ? "已成片 · 点击播放本镜" : "镜头还没有成片，这里显示开场画面使用的主参考图";
  s.innerHTML = `<div class="viewer"><img src="${IMG(r.asset)}" alt=""><span class="viewer-tag"><b>镜 ${String(ui.sel.i + 1).padStart(2, "0")}</b>${esc(c.title)}</span></div>
    <div class="viewer-note"><svg class="i"><use href="#i-${st === "done" ? "play" : "image"}"/></svg>${note}<span class="end">${clock(c.start)} – ${clock(c.end)}</span></div>`;
}

function promptHtml(text) {
  return esc(text).replace(/&lt;Picture (\d+)&gt;/g, (_, n) => {
    const r = ref(+n);
    return r ? `<button type="button" class="pic" data-ref="${n}" title="${esc(r.name)}">图${n} ${esc(r.name)}</button>` : _;
  });
}

function shotInspector() {
  const i = ui.sel.i, c = D.clips[i], st = STATUS[i];
  const action = st === "done" ? "重新生成" : st === "fail" ? "重试生成" : st === "run" ? "生成中…" : "生成视频";
  return `<div class="insp-title"><h2>镜 ${String(i + 1).padStart(2, "0")} · ${esc(c.title)}</h2>
      <button type="button" class="btn primary" ${st === "run" ? "disabled" : ""}>${action}</button></div>
    <div class="meta"><span class="mono">${clock(c.start)} – ${clock(c.end)}</span><span>${Math.round(c.end - c.start)} 秒</span>
      <span class="tag ${st === "fail" ? "" : "neutral"}">${STATUS_TEXT[st]}</span><button type="button" class="btn ghost">试听本镜</button></div>
    <section class="insp-sec"><h3>本镜素材 · ${c.pictures.length}</h3>
      <div class="mats">${c.pictures.map(n => {
        const r = ref(n);
        return `<button type="button" class="mat" data-ref="${n}" title="查看素材 ${n}">${thumb(r)}<span>${c.picture === n ? "主参考 · " : ""}${esc(r.name)}</span></button>`;
      }).join("")}</div></section>
    <section class="insp-sec"><h3>开场画面</h3><p class="prose">${esc(c.opening)}</p></section>
    <section class="insp-sec"><h3>分镜提示词<button type="button" class="icon" aria-label="复制"><svg class="i"><use href="#i-copy"/></svg></button><button type="button" class="icon" aria-label="编辑"><svg class="i"><use href="#i-edit"/></svg></button></h3>
      <p class="prose dim">${promptHtml(c.prompt)}</p></section>
    <section class="insp-sec"><details><summary>规划备注 · ${esc(c.entry)}</summary><p class="prose dim">${esc(c.reason)}</p></details></section>`;
}

function refInspector(n, backLabel) {
  const r = ref(n), uses = usesOf(n);
  const missing = ui.state === "prep" && ui.missing.has(n);
  const gen = ui.generating.has(n);
  return `${backLabel ? `<button type="button" class="btn ghost insp-back" data-back><svg class="i"><use href="#i-back"/></svg>${backLabel}</button>` : ""}
    <div class="insp-title"><h2>${esc(r.name)}</h2></div>
    <div class="meta"><span class="mono">素材 ${r.n}</span><span>${esc(r.type)} · ${esc(r.layout)}</span><span class="mono">${esc(r.ratio)}</span></div>
    <div class="actions">${missing
      ? `<button type="button" class="btn primary" data-gen="${n}" ${gen ? "disabled" : ""}><svg class="i"><use href="#i-wand"/></svg>${gen ? "生成中…" : "生成这张"}</button><button type="button" class="btn"><svg class="i"><use href="#i-upload"/></svg>上传图片</button>`
      : `<button type="button" class="btn"><svg class="i"><use href="#i-refresh"/></svg>重新生成</button><button type="button" class="btn"><svg class="i"><use href="#i-upload"/></svg>换图</button>`}</div>
    ${missing ? "" : `<section class="insp-sec"><h3>候选</h3><div class="cands"><span class="cand current"><img src="${IMG(r.asset)}" alt=""></span>
      <button type="button" class="cand add"><svg class="i"><use href="#i-plus"/></svg>再生成一张</button></div></section>`}
    ${ui.state === "board" ? `<section class="insp-sec"><h3>用到这张的镜头 · ${uses.length}</h3>
      <p class="meta uses-note">换图后，这些镜头需要重新生成</p>
      <div class="uses">${uses.map(({c, i}) => `<button type="button" class="use" data-shot="${i}"><img src="${IMG(ref(c.picture).asset)}" alt="">
        <span><b>镜 ${String(i + 1).padStart(2, "0")}</b> ${esc(c.title)}<small>${clock(c.start, false)}–${clock(c.end, false)}</small></span>
        ${c.picture === n ? '<span class="tag">主参考</span>' : ""}</button>`).join("")}</div></section>` : ""}
    <section class="insp-sec"><h3>生图提示词<button type="button" class="icon" aria-label="复制"><svg class="i"><use href="#i-copy"/></svg></button><button type="button" class="icon" aria-label="编辑"><svg class="i"><use href="#i-edit"/></svg></button></h3>
      <p class="prose">${esc(r.prompt)}</p>
      ${r.framing ? `<details class="insp-sec"><summary>构图要求</summary><p class="prose dim">${esc(r.framing)}</p></details>` : ""}</section>`;
}

function prepInspector() {
  const ready = D.refs.length - ui.missing.size;
  const missing = [...ui.missing].map(ref);
  const busy = missing.some(r => ui.generating.has(r.n));
  return `<div class="insp-title"><h2>生成分镜</h2></div>
    <p class="meta">素材齐了以后，按剧本 V8 把整首歌切成镜头。</p>
    <ul class="checks">
      <li><span class="dot"><svg class="i"><use href="#i-check"/></svg></span><div>歌曲听感与歌词<small>5 段听感 · 15 句歌词</small></div></li>
      <li><span class="dot"><svg class="i"><use href="#i-check"/></svg></span><div>剧本 V8 · 把窗打开<small>6 段剧本 · 需要 ${D.refs.length} 张素材</small></div></li>
      <li class="${missing.length ? (busy ? "run" : "warn") : ""}"><span class="dot"><svg class="i"><use href="#i-${missing.length ? "alert" : "check"}"/></svg></span>
        <div>素材 ${ready}/${D.refs.length}${missing.length ? `<small>${busy ? "正在生成" : "还缺"}「${missing.map(r => esc(r.name)).join("、")}」</small>
          ${busy ? "" : `<button type="button" class="btn" data-gen="${missing[0].n}"><svg class="i"><use href="#i-wand"/></svg>生成缺的素材</button>`}` : "<small>都已就绪</small>"}</div></li>
    </ul>
    <section class="insp-sec"><details><summary>分镜设置</summary>
      <label class="field">镜头数上限<select><option>自动（建议 8–10 镜）</option><option>12 镜</option></select></label>
      <label class="field">切镜策略<select><option>跟随段落与情绪转折</option><option>跟随歌词</option></select></label></details></section>
    <div class="go"><button type="button" class="btn primary" data-make-board ${missing.length ? "disabled" : ""}>生成分镜</button>
      <p>${missing.length ? `还缺 ${missing.length} 张素材` : "约需 1 分钟，完成后进入拍摄"}</p></div>`;
}

function renderInspector() {
  const el = $("inspector");
  if (ui.state === "prep") {
    el.innerHTML = ui.prepSel ? refInspector(ui.prepSel, "生成分镜") : prepInspector();
  } else if (ui.sel.kind === "ref") {
    el.innerHTML = refInspector(ui.sel.n, "镜 " + String(ui.lastShot + 1).padStart(2, "0"));
  } else {
    el.innerHTML = shotInspector();
  }
}

function renderPrep() {
  const ready = D.refs.length - ui.missing.size;
  $("prep").innerHTML = `<div class="prep-head"><h2>准备素材</h2><span>${ready}/${D.refs.length} 就绪 · 槽位 ${D.refs.length}/${D.slotLimit}</span><button type="button" class="btn ghost"><svg class="i"><use href="#i-plus"/></svg>添加空槽位</button></div>
    <p>剧本 V8 里出现的人物、场景和道具各需要一张参考图，生成镜头时靠它们保持人物和场景前后一致。生成分镜以后，这些素材会收进拍摄页左侧的素材栏，随时可以查看和替换。</p>
    <div class="prep-grid">${D.refs.map(r => {
      const missing = ui.missing.has(r.n), gen = ui.generating.has(r.n);
      const img = missing
        ? `<span class="bin-thumb"><svg class="i"><use href="#i-${gen ? "refresh" : "image"}"/></svg>${gen ? "生成中…" : "缺图"}<b class="bin-n">${r.n}</b></span>`
        : `<span class="bin-thumb"><img src="${IMG(r.asset)}" alt="" loading="lazy"><b class="bin-n">${r.n}</b></span>`;
      return `<button type="button" class="card ${missing ? "missing" : ""} ${gen ? "generating" : ""}" data-prep="${r.n}" aria-pressed="${ui.prepSel === r.n}">${img}
        <span class="card-body"><b>${esc(r.name)}</b><small>${esc(r.type)} · ${esc(r.layout)}</small><p>${esc(r.prompt)}</p>
        ${missing && !gen ? `<span class="btn primary" data-gen="${r.n}"><svg class="i"><use href="#i-wand"/></svg>生成这张</span>` : ""}</span></button>`;
    }).join("")}</div>`;
}

function renderTimeline() {
  const T = D.duration, pct = t => (t / T * 100) + "%";
  const refFocus = ui.state === "board" && ui.sel.kind === "ref";
  const head = ui.state === "board"
    ? `<h2>时间线 · ${D.clips.length} 镜</h2><span class="muted">1 镜已成片 · 1 镜生成中 · 3 镜失败</span>${refFocus ? `<span class="tag">高亮：用到素材 ${ui.sel.n} 的镜头</span>` : ""}
       <span class="legend"><span class="st-done">已成片</span><span class="st-run">生成中</span><span class="st-fail">失败</span><span class="st-none">未生成</span></span>`
    : `<h2>时间线</h2><span class="muted">生成分镜后，镜头按时间排在这里</span>`;
  const ticks = Array.from({length: Math.floor(T / 10) + 1}, (_, k) => `<span data-t="${k * 10}">${clock(k * 10, false)}</span>`).join("");
  const clips = ui.state === "board" ? D.clips.map((c, i) => {
    const uses = refFocus && c.pictures.includes(ui.sel.n);
    const pressed = ui.sel.kind === "shot" && ui.sel.i === i;
    return `<button type="button" class="clip st-${STATUS[i]} ${uses ? "uses-ref" : ""}" data-shot="${i}" aria-pressed="${pressed}" data-l="${c.start}" data-w="${c.end - c.start}">
      <img src="${IMG(ref(c.picture).asset)}" alt=""><span><b>${String(i + 1).padStart(2, "0")}</b><span>${esc(c.title)}</span></span></button>`;
  }).join("") : `<div class="empty-lane">还没有镜头</div>`;
  const lyrics = D.lyrics.map(l => `<span class="lyric" data-l="${l.start}" data-w="${l.end - l.start}" title="${esc(l.text)}">${esc(l.text)}</span>`).join("");
  const head0 = ui.state === "board" ? (ui.sel.kind === "shot" ? D.clips[ui.sel.i].start : D.clips[ui.lastShot].start) : 0;
  $("timeline").className = "timeline" + (refFocus ? " ref-focus" : "");
  $("timeline").innerHTML = `<div class="tl-head">${head}</div>
    <div class="tl-body">
      <span></span><div class="lane ruler">${ticks}</div>
      <span class="lane-label">镜头</span><div class="lane shots">${clips}</div>
      <span class="lane-label">歌词</span><div class="lane lyrics">${lyrics}</div>
      <span class="lane-label">音频</span><div class="lane audio">${wave()}</div>
    </div>`;
  // Positions are set through the CSSOM, as the app's CSP requires.
  for (const el of $("timeline").querySelectorAll("[data-l]")) { el.style.left = pct(+el.dataset.l); el.style.width = `calc(${pct(+el.dataset.w)} - 2px)`; }
  for (const el of $("timeline").querySelectorAll("[data-t]")) el.style.left = pct(+el.dataset.t);
  const ph = document.createElement("span"); ph.className = "playhead";
  for (const lane of $("timeline").querySelectorAll(".lane")) { const p = ph.cloneNode(); p.style.left = pct(head0); lane.append(p); }
  $("tc").textContent = clock(head0) + " / " + clock(T, false);
  $("scrub").style.width = pct(head0);
}

let wavePath;
function wave() {
  if (!wavePath) {
    const N = 360, pts = [];
    for (let k = 0; k < N; k++) {
      const t = k / N * D.duration;
      const energy = t < 29 ? .35 : t < 50 ? .95 : t < 78 ? .75 : .3;
      const a = energy * (.55 + .45 * Math.abs(Math.sin(k * 1.7) * Math.cos(k * .37)));
      pts.push(a);
    }
    wavePath = "M0 50 " + pts.map((a, k) => `L${k} ${50 - a * 48}`).join(" ") + ` L${N} 50 ` + pts.map((a, k) => `L${N - k} ${50 + pts[N - k - 1] * 48}`).join(" ") + " Z";
  }
  return `<svg viewBox="0 0 360 100" preserveAspectRatio="none" aria-hidden="true"><path d="${wavePath}"/></svg>`;
}

function render() {
  $("work").dataset.state = ui.state;
  renderToolbar();
  if (ui.state === "board") { renderBin(); renderStage(); } else renderPrep();
  renderInspector();
  renderTimeline();
  document.querySelectorAll("[data-proto]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.proto === ui.state)));
}

document.addEventListener("click", e => {
  const t = e.target.closest("[data-ref],[data-shot],[data-back],[data-proto],[data-prep],[data-gen],[data-make-board],#theme");
  if (!t) return;
  if (t.id === "theme") {
    const root = document.documentElement;
    root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
    return;
  }
  if (t.dataset.proto) { ui.state = t.dataset.proto; ui.prepSel = null; if (ui.state === "prep") { ui.missing = new Set([4]); ui.generating.clear(); } }
  else if (t.dataset.gen) {
    const n = +t.dataset.gen;
    ui.generating.add(n);
    setTimeout(() => { ui.generating.delete(n); ui.missing.delete(n); render(); }, 1800);
  }
  else if (t.hasAttribute("data-make-board")) { ui.state = "board"; ui.sel = {kind: "shot", i: 0}; ui.lastShot = 0; }
  else if (t.dataset.prep) { const n = +t.dataset.prep; ui.prepSel = ui.prepSel === n ? null : n; }
  else if (t.hasAttribute("data-back")) { if (ui.state === "prep") ui.prepSel = null; else ui.sel = {kind: "shot", i: ui.lastShot}; }
  else if (t.dataset.shot) { ui.sel = {kind: "shot", i: +t.dataset.shot}; ui.lastShot = ui.sel.i; }
  else if (t.dataset.ref) { ui.sel = {kind: "ref", n: +t.dataset.ref}; }
  render();
});

render();
