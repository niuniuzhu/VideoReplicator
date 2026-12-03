// 制作流程 prototype: one current line through seven fixed steps.
// Versions are switched inside each step; the whole tree lives in a drawer.
"use strict";
const T = window.TREE;
const IMG = id => `http://127.0.0.1:8765/api/mv2/assets/${id}`;
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"})[c]);
const pad = n => String(n).padStart(2, "0");
const clock = t => pad(Math.floor(t / 60)) + ":" + pad(Math.floor(t % 60));
const $ = id => document.getElementById(id);
const icon = name => `<svg class="i"><use href="#i-${name}"/></svg>`;

const dirOf = id => T.directions.find(d => d.id === id);
const script = n => T.scripts.find(s => s.n === n);
const board = n => T.boards.find(b => b.n === n);
const scriptsOf = id => T.scripts.filter(s => s.direction === id);
const boardsOf = n => T.boards.filter(b => b.script === n);
const batches = [...new Set(T.directions.map(d => d.batch))].sort((a, b) => b - a);
const filled = s => s.slots.filter(x => x.asset);
const refTotal = s => Math.max(s.refs.length, s.slots.length);
const refsDone = s => !s.draft && refTotal(s) > 0 && filled(s).length >= refTotal(s);
const count = (b, k) => b.shots.filter(x => x.status === k).length;
const stale = b => b.n === 1; // 示意：分镜 V1 生成后参考图又改过
const shotImage = (b, shot) => { const imgs = filled(script(b.script)); return IMG((imgs[shot.picture - 1] || imgs[0])?.asset); };
const STATUS = {done: "已成片", run: "生成中", fail: "失败", none: "未生成"};
const LYRICS = [[8.2, "主歌 1", "第一行该写什么"], [14.6, "主歌 1", "名字、年龄，还是这些年"], [21.3, "主歌 1", "格子很整齐，我却站不直"], [30.1, "副歌 1", "可我还是想再疯一场"], [38.4, "副歌 1", "跳出这一行"], [49.5, "主歌 2", "擦掉的又写回来"], [66.6, "副歌 2", "把横线交给所有人"], [85, "尾声", "留一页空白给自己"]];
const SONG = [["前奏", 0, 8.2], ["主歌 1", 8.2, 30.1], ["副歌 1", 30.1, 49.5], ["主歌 2", 49.5, 66.6], ["副歌 2", 66.6, 85], ["尾声", 85, 93.2]];

/* ───── Current line ───── */
const latestOf = list => list.length ? list[list.length - 1] : null;
const DEFAULT = {dir: script(5).direction, script: 5, board: 2};
let line = {...DEFAULT};
function setDirection(id) {
  const s = latestOf(scriptsOf(id).filter(x => !x.draft)) || latestOf(scriptsOf(id));
  line = {dir: id, script: s?.n || null, board: s ? latestOf(boardsOf(s.n))?.n || null : null};
}
function setScript(n) { line = {dir: script(n).direction || line.dir, script: n, board: latestOf(boardsOf(n))?.n || null}; }
const cur = () => ({d: line.dir ? dirOf(line.dir) : null, s: line.script ? script(line.script) : null, b: line.board ? board(line.board) : null});

/* ───── Steps ───── */
const STEPS = [
  {id: "song", name: "歌曲"}, {id: "direction", name: "方案"}, {id: "script", name: "剧本"},
  {id: "refs", name: "参考图"}, {id: "board", name: "分镜"}, {id: "shoot", name: "拍摄"}, {id: "final", name: "成片"}];
// state: done | partial | warn | todo | locked ; sub: what the step currently holds
function status(id) {
  const {d, s, b} = cur();
  switch (id) {
    case "song": return {state: "done", sub: clock(T.duration) + " · 已听歌"};
    case "direction": return d ? {state: "done", sub: d.title} : {state: "todo", sub: "未采用"};
    case "script":
      if (!d) return {state: "locked", sub: "先选方案"};
      if (!s) return {state: "todo", sub: "未写"};
      return s.draft ? {state: "partial", sub: "V" + s.n + " 草稿"} : {state: "done", sub: "V" + s.n};
    case "refs":
      if (!s || s.draft) return {state: "locked", sub: "先写剧本"};
      return refsDone(s) ? {state: "done", sub: filled(s).length + " 张"} : {state: "partial", sub: filled(s).length + " / " + refTotal(s)};
    case "board":
      if (!s || s.draft || !filled(s).length) return {state: "locked", sub: "先备参考图"};
      if (!b) return {state: "todo", sub: "未生成"};
      return stale(b) ? {state: "warn", sub: "V" + b.n + " 需更新"} : {state: "done", sub: "V" + b.n + " · " + b.shots.length + " 镜"};
    case "shoot": {
      if (!b) return {state: "locked", sub: "先生成分镜"};
      const done = count(b, "done");
      return done === b.shots.length ? {state: "done", sub: "全部成片"} : {state: done ? "partial" : "todo", sub: done + " / " + b.shots.length + " 镜"};
    }
    case "final":
      if (!b || !count(b, "done")) return {state: "locked", sub: "先拍摄"};
      return {state: "todo", sub: "未导出"};
  }
}
const firstOpen = () => (STEPS.find(x => ["todo", "partial", "warn"].includes(status(x.id).state)) || STEPS[6]).id;
const route = () => { const id = location.hash.slice(1); return STEPS.some(x => x.id === id) ? id : firstOpen(); };

function renderSteps(here) {
  $("steps").innerHTML = STEPS.map((x, i) => {
    const st = status(x.id);
    const mark = st.state === "done" ? icon("check") : st.state === "warn" ? icon("alert") : st.state === "locked" ? icon("lock") : i + 1;
    return `<a href="#${x.id}" class="step is-${st.state}" ${x.id === here ? 'aria-current="step"' : ""}>
      <span class="step-mark">${mark}</span><span class="step-text"><b>${x.name}</b><small>${esc(st.sub)}</small></span></a>`;
  }).join(`<span class="step-link" aria-hidden="true"></span>`);
}

/* ───── Version menu ───── */
let menuItems = [];
function openMenu(button, items) {
  menuItems = items;
  const menu = $("menu");
  menu.innerHTML = items.map((it, i) => it.group ? `<div class="menu-group">${esc(it.group)}</div>` : it.hr ? "<hr>" :
    `<a href="#" data-i="${i}" class="${it.add ? "is-add" : ""}" ${it.here ? 'aria-current="true"' : ""}>
      ${it.add ? icon("plus") : it.here ? icon("check") : '<span></span>'}<span>${esc(it.label)}</span><small>${esc(it.meta || "")}</small></a>`).join("");
  const r = button.getBoundingClientRect();
  menu.style.left = Math.min(r.left, innerWidth - 340) + "px";
  menu.style.top = r.bottom + 4 + "px";
  menu.showPopover();
}
$("menu").addEventListener("click", e => {
  const a = e.target.closest("a[data-i]");
  if (!a) return;
  e.preventDefault();
  $("menu").hidePopover();
  menuItems[a.dataset.i].go();
  render();
});
// Inline --w widths are fine in the prototype; the app sets them from JS (CSP).
const picker = label => ({html: `<button type="button" class="picker" data-picker>${esc(label)}${icon("chev-d")}</button>`});

/* ───── Step pages ───── */
function head(title, {pick, note, actions = "", next}) {
  return `<header class="step-head">
    <div class="step-title"><h2>${title}</h2>${pick ? pick.html : ""}${note ? `<span class="note">${note}</span>` : ""}</div>
    <div class="step-actions">${actions}${next || ""}</div></header>`;
}
const nextLink = (label, step) => `<a class="btn primary" href="#${step}">${label}${icon("chev-r")}</a>`;
const blocked = (title, text, label, step) => `<div class="blocked">${icon("lock")}<h3>${title}</h3><p>${text}</p>${nextLink(label, step)}</div>`;

const pages = {
  song() {
    const lanes = SONG.map(([name, a, b], i) => `<span class="lane lane-${i % 3}" style="--w:${(b - a) / T.duration}"><b>${name}</b><small>${clock(a)}</small></span>`).join("");
    return head("歌曲", {note: "该怎么写我.mp3 · " + clock(T.duration), next: nextLink("下一步：导演方案", "direction")}) +
      `<div class="song">
        <section class="panel song-structure"><h3>结构</h3><div class="wave"></div><div class="lanes">${lanes}</div>
          <p class="meta">${T.sections} 段 · ${T.lyrics} 句歌词，已对齐到时间轴</p></section>
        <section class="panel"><h3>听感</h3><p class="prose">低沉男声与稀疏钢琴起，主歌克制、留白多；副歌失真吉他与鼓同时进入，情绪从自我怀疑推向释放。尾声回到单件乐器，像一段话说完之后的停顿。</p>
          <p class="meta">听感会作为方案和剧本的依据。改动歌词或听感后，已有方案不受影响。</p></section>
        <section class="panel"><h3>歌词 <small class="meta">示意</small></h3><div class="lyrics">${LYRICS.map(([t, part, line]) => `<div class="lyric"><time>${clock(t)}</time><small>${part}</small><span>${line}</span></div>`).join("")}</div></section>
      </div>`;
  },

  direction() {
    const {d} = cur();
    const body = batches.map(n => {
      const list = T.directions.filter(x => x.batch === n);
      return `<section class="batch"><h3>第 ${n} 批 <small>${list.length} 个方案</small></h3><div class="cards">${list.map(x => {
        const written = scriptsOf(x.id).length, here = d?.id === x.id;
        return `<article class="dir ${here ? "is-current" : ""}">
          <header><b>${esc(x.title)}</b>${here ? '<span class="tag">当前方案</span>' : ""}</header>
          <p>${esc(x.concept)}</p>
          <footer><small>${written ? "已写 " + written + " 版剧本" : "未写剧本"}</small>
            ${here ? "" : `<button type="button" class="btn" data-adopt="${x.id}">${written ? "切换到此方案" : "采用"}</button>`}</footer></article>`;
      }).join("")}</div></section>`;
    }).join("");
    return head("方案", {note: d ? "当前：" + esc(d.title) : "从下面选一个方案采用",
      actions: `<button type="button" class="btn">${icon("wand")}再出一批方案</button>`,
      next: d ? nextLink(scriptsOf(d.id).length ? "下一步：剧本" : "用这个方案写剧本", "script") : ""}) + `<div class="dirs">${body}</div>`;
  },

  script() {
    const {d, s} = cur();
    if (!d) return head("剧本", {}) + blocked("还没有采用方案", "剧本按采用的方案来写。", "去选方案", "direction");
    const pick = s && picker("剧本 V" + s.n + (s.draft ? " · 草稿" : ""));
    if (!s) return head("剧本", {note: "方案「" + esc(d.title) + "」"}) +
      `<div class="blocked">${icon("doc")}<h3>这个方案还没有剧本</h3><p>${esc(d.concept)}</p><button type="button" class="btn primary">${icon("wand")}写成剧本</button></div>`;
    if (s.draft) return head("剧本", {pick, note: "草稿"}) +
      `<div class="blocked">${icon("doc")}<h3>剧本 V${s.n} 还是草稿</h3><p>写成剧本后才能准备参考图。</p><button type="button" class="btn primary">${icon("wand")}写成剧本</button></div>`;
    const sec = s.sections.map((x, i) => `<section class="sec"><h4><span>${pad(i + 1)}</span>${esc(x.title)}</h4><p>${esc(x.text)}</p></section>`).join("");
    return head("剧本", {pick, note: s.source ? "改写自 V" + s.source : "来自方案「" + esc(d.title) + "」",
      actions: `<button type="button" class="btn">${icon("branch")}改写一版</button><button type="button" class="btn">编辑</button>`,
      next: nextLink("下一步：参考图", "refs")}) +
      `<div class="script"><article class="doc"><h3>${esc(s.title)}</h3><p class="prose">${esc(s.concept)}</p>
        <dl><dt>视觉风格</dt><dd>${esc(s.style)}</dd></dl>${sec}</article>
        <aside class="side"><h3>这一版需要的参考图 <small>${s.refs.length}</small></h3>
          ${s.refs.map(r => `<div class="need"><span class="tag ghost">${esc(r.type)}</span><span>${esc(r.name)}</span></div>`).join("")}
          <p class="meta">参考图在下一步准备。改写剧本会产生新版本，新版本需要重新准备参考图。</p></aside></div>`;
  },

  refs() {
    const {s} = cur();
    if (!s || s.draft) return head("参考图", {}) + blocked("先完成剧本", "参考图清单来自剧本，剧本写成后这里会列出需要的人物、场景和道具。", "去剧本", "script");
    const imgs = filled(s), total = refTotal(s), missing = total - imgs.length, own = boardsOf(s.n);
    const slots = Array.from({length: total}, (_, i) => {
      const slot = s.slots[i], ref = s.refs[i] || s.refs[s.refs.length - 1];
      const name = slot?.name || ref?.name;
      return slot?.asset ? `<figure class="slot"><img src="${IMG(slot.asset)}" alt=""><figcaption><b>${pad(i + 1)}</b>${esc(name)}</figcaption></figure>`
        : `<figure class="slot is-empty"><div class="slot-empty"><small>${esc(ref?.layout || ref?.type || "")}</small>
            <div class="slot-buttons"><button type="button" class="btn primary sm">${icon("wand")}生成</button><button type="button" class="btn sm">${icon("upload")}上传</button><button type="button" class="btn sm">从库选</button></div></div>
            <figcaption><b>${pad(i + 1)}</b>${esc(name)}</figcaption></figure>`;
    }).join("");
    const ready = imgs.length > 0;
    const next = `<button type="button" class="btn primary" ${ready ? "" : "disabled"}>${icon("film")}生成分镜 V${T.boards.length + 1}</button>`;
    return head("参考图", {note: `剧本 V${s.n} · ${imgs.length} / ${total} 张${missing ? " · 还缺 " + missing + " 张" : ""}`,
      actions: missing ? `<button type="button" class="btn">${icon("wand")}生成全部缺图</button>` : "", next}) +
      `<div class="refs"><div class="refs-main">${s.source && !imgs.length ? `<div class="banner info">${icon("branch")}<span>剧本 V${s.n} 改写自 V${s.source}，是新的一版，参考图按这一版的清单重新准备。V${s.source} 的参考图和分镜都还在「全部版本」里。</span></div>` : ""}<div class="slots">${slots}</div></div>
        <aside class="side form"><h3>生成分镜</h3>
          <label class="field"><span>使用的参考图</span><div class="pickgrid">${imgs.map(x => `<label><input type="checkbox" checked><img src="${IMG(x.asset)}" alt="" title="${esc(x.name)}"></label>`).join("") || '<p class="meta">至少填好一张参考图，才能生成分镜。</p>'}</div></label>
          <label class="field"><span>单镜最长</span><select><option>8 秒</option><option>10 秒</option><option>12 秒</option></select></label>
          <label class="field"><span>额外要求</span><textarea rows="3" placeholder="例如：副歌每镜不超过 6 秒"></textarea></label>
          <p class="meta">${own.length ? `剧本 V${s.n} 已有 ${own.length} 版分镜（${own.map(b => "V" + b.n).join("、")}），新生成的会成为当前分镜。` : "生成后进入「分镜」查看每一镜。"}${missing && ready ? "缺图的槽位不会用到。" : ""}</p>
        </aside></div>`;
  },

  board() {
    const {s, b} = cur();
    if (!s || s.draft || !filled(s).length) return head("分镜", {}) + blocked("先准备参考图", "分镜按剧本和参考图生成。", "去参考图", "refs");
    if (!b) return head("分镜", {note: "剧本 V" + s.n}) + blocked("剧本 V" + s.n + " 还没有分镜", "在参考图这一步选好要用的图，生成分镜。", "去参考图生成", "refs");
    const pick = picker("分镜 V" + b.n);
    const shots = b.shots.map((x, i) => `<article class="shot"><img src="${shotImage(b, x)}" alt="">
      <div><header><b>${pad(i + 1)}</b><span>${esc(x.title)}</span><span class="st st-${x.status}">${STATUS[x.status]}</span></header>
      <small>${clock(x.start)} – ${clock(x.end)} · ${(x.end - x.start).toFixed(1)} 秒 · 参考图 ${x.picture}</small></div></article>`).join("");
    return head("分镜", {pick, note: `剧本 V${s.n} · ${b.shots.length} 镜 · ${b.created}`,
      actions: `<button type="button" class="btn">分镜设置</button>`, next: nextLink("下一步：拍摄", "shoot")}) +
      (stale(b) ? `<div class="banner">${icon("alert")}<span>分镜 V${b.n} 生成后，剧本 V${s.n} 的参考图有改动。已拍的镜头不受影响；想用新图，可以重新生成分镜。</span><a class="btn sm" href="#refs">去参考图重新生成</a></div>` : "") +
      `<div class="shots">${shots}</div>`;
  },

  shoot() {
    const {s, b} = cur();
    if (!b) return head("拍摄", {}) + blocked("还没有分镜", "拍摄按分镜逐镜生成视频。", "去分镜", "board");
    const todo = b.shots.length - count(b, "done");
    const track = b.shots.map((x, i) => `<span class="clip st-${x.status}${i === 3 ? " is-sel" : ""}" style="--w:${(x.end - x.start) / T.duration}"><b>${pad(i + 1)}</b><small>${STATUS[x.status]}</small></span>`).join("");
    const sel = b.shots[3];
    return head("拍摄", {note: `分镜 V${b.n} · ${count(b, "done")} / ${b.shots.length} 镜有成片`,
      actions: todo ? `<button type="button" class="btn">${icon("wand")}批量生成 ${todo} 镜</button>` : "", next: nextLink("下一步：成片", "final")}) +
      `<div class="shoot"><div class="monitor"><img src="${shotImage(b, sel)}" alt=""><span class="proto-tag">示意 · 实际沿用现有拍摄工作区</span></div>
        <aside class="side"><h3>镜 04 · ${esc(sel.title)}</h3><p class="meta">${clock(sel.start)} – ${clock(sel.end)}</p>
          <div class="banner danger">${icon("alert")}<span>上次生成失败：内容审核未通过</span></div>
          <button type="button" class="btn primary">${icon("wand")}重新生成这一镜</button></aside>
        <div class="track"><div class="wave"></div><div class="clips">${track}</div></div></div>`;
  },

  final() {
    const {b} = cur();
    if (!b || !count(b, "done")) return head("成片", {}) + blocked("还没有可用的成片", "至少有一镜成片后，可以在这里预览和导出。", "去拍摄", "shoot");
    const missing = b.shots.length - count(b, "done");
    return head("成片", {note: `分镜 V${b.n} · ${count(b, "done")} / ${b.shots.length} 镜`,
      next: `<button type="button" class="btn primary">${icon("download")}导出整片</button>`}) +
      `<div class="final"><div class="monitor"><img src="${shotImage(b, b.shots[0])}" alt=""><span class="proto-tag">示意 · 实际沿用现有审片</span></div>
        <aside class="side form"><h3>导出</h3>
          <label class="field"><span>画质</span><select><option>原画</option><option>1080p</option></select></label>
          ${missing ? `<label class="field"><span>${missing} 镜没有成片</span><select><option>用参考图占位</option><option>黑场占位</option></select></label>` : ""}
          <h3>接缝检查</h3><p class="meta">镜 03 → 04 画面跳变较大，建议预览。</p></aside>
        <div class="track"><div class="clips">${b.shots.map((x, i) => `<span class="clip st-${x.status}" style="--w:${(x.end - x.start) / T.duration}"><b>${pad(i + 1)}</b><small>${x.status === "done" ? "成片" : "占位"}</small></span>`).join("")}</div></div></div>`;
  },
};

/* ───── 全部版本 drawer ───── */
function renderVersions() {
  const rows = batches.flatMap(n => T.directions.filter(d => d.batch === n && scriptsOf(d.id).length).map(d => {
    const scripts = scriptsOf(d.id).map(s => {
      const boards = boardsOf(s.n).map(b => `<a href="#" class="v-row v-board ${line.board === b.n ? "is-line" : ""}" data-board="${b.n}">${icon("film")}分镜 V${b.n}<small>${count(b, "done")}/${b.shots.length} 镜</small></a>`).join("");
      return `<a href="#" class="v-row v-script ${line.script === s.n ? "is-line" : ""}" data-script="${s.n}">${icon(s.source ? "branch" : "doc")}剧本 V${s.n}${s.draft ? " · 草稿" : ""}<small>${s.draft ? "" : filled(s).length + "/" + refTotal(s) + " 图"}</small></a>${boards}`;
    }).join("");
    return `<a href="#" class="v-row v-dir ${line.dir === d.id ? "is-line" : ""}" data-dir="${d.id}">${icon("wand")}${esc(d.title)}<small>第 ${n} 批</small></a>${scripts}`;
  })).join("");
  const loose = T.scripts.filter(s => !s.direction).map(s => `<a href="#" class="v-row v-script" data-script="${s.n}">${icon("doc")}剧本 V${s.n} · ${esc(s.title)}</a>` +
    boardsOf(s.n).map(b => `<a href="#" class="v-row v-board" data-board="${b.n}">${icon("film")}分镜 V${b.n}</a>`).join("")).join("");
  $("versions").innerHTML = `<header><h2 id="versions-title">全部版本</h2><button type="button" class="icon" data-close aria-label="关闭">${icon("x")}</button></header>
    <p class="meta">高亮的是当前线。点任一版本，当前线切换过去。</p><div class="v-list">${rows}${loose ? '<div class="v-group">未关联方案</div>' + loose : ""}</div>`;
}
$("versions-open").onclick = () => { renderVersions(); $("versions").hidden = false; };
$("versions").addEventListener("click", e => {
  if (e.target.closest("[data-close]")) { $("versions").hidden = true; return; }
  const a = e.target.closest(".v-row");
  if (!a) return;
  e.preventDefault();
  if (a.dataset.dir) { setDirection(a.dataset.dir); location.hash = "script"; }
  if (a.dataset.script) { setScript(+a.dataset.script); location.hash = "script"; }
  if (a.dataset.board) { const b = board(+a.dataset.board); setScript(b.script); line.board = b.n; location.hash = "board"; }
  $("versions").hidden = true;
  render();
});

/* ───── Render ───── */
function render() {
  const here = route();
  $("project").textContent = T.project;
  renderSteps(here);
  const page = $("page");
  page.dataset.step = here;
  const html = pages[here]();
  page.innerHTML = html;
  page.scrollTop = 0;
}
$("page").addEventListener("click", e => {
  const p = e.target.closest("[data-picker]");
  if (p) {
    const items = route() === "script" ? pages._scriptItems() : pages._boardItems();
    openMenu(p, items);
    return;
  }
  const adopt = e.target.closest("[data-adopt]");
  if (adopt) { setDirection(adopt.dataset.adopt); render(); }
});
pages._scriptItems = () => {
  const {d, s} = cur();
  return [{group: "「" + d.title + "」的剧本"},
    ...scriptsOf(d.id).map(x => ({label: "剧本 V" + x.n + (x.draft ? " · 草稿" : " · " + x.title), meta: x.source ? "改写自 V" + x.source : "", here: x.n === s.n, go: () => setScript(x.n)})),
    {hr: 1}, {label: "按此方案再写一版", add: 1, go: () => {}}];
};
pages._boardItems = () => {
  const {s, b} = cur();
  return [{group: "剧本 V" + s.n + " 的分镜"},
    ...boardsOf(s.n).map(x => ({label: "分镜 V" + x.n, meta: x.shots.length + " 镜 · " + x.created, here: x.n === b.n, go: () => { line.board = x.n; }})),
    {hr: 1}, {label: "重新生成（在参考图步骤）", add: 1, go: () => { location.hash = "refs"; }}];
};
$("theme").onclick = () => { const r = document.documentElement; r.dataset.theme = r.dataset.theme === "dark" ? "light" : "dark"; };
$("proto-reset").onclick = e => { e.preventDefault(); line = {...DEFAULT}; location.hash = ""; render(); };
window.addEventListener("hashchange", render);
document.addEventListener("keydown", e => { if (e.key === "Escape") $("versions").hidden = true; });
render();
