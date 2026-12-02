// Production-tree prototype: 歌曲 → 导演方案 → 剧本（含参考图）→ 分镜（拍摄 / 审片）.
// One page per node type, a path bar instead of the step bar, and a project home
// that shows the whole tree.
const T = window.TREE;
const IMG = id => `http://127.0.0.1:8765/api/mv2/assets/${id}`;
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"})[c]);
const pad = n => String(n).padStart(2, "0");
const clock = t => pad(Math.floor(t / 60)) + ":" + pad(Math.floor(t % 60));
const $ = id => document.getElementById(id);
const icon = name => `<svg class="i"><use href="#i-${name}"/></svg>`;

/* ───────── Model ───────── */
const dirOf = id => T.directions.find(d => d.id === id);
const script = n => T.scripts.find(s => s.n === n);
const board = n => T.boards.find(b => b.n === n);
const scriptsOf = dirId => T.scripts.filter(s => s.direction === dirId);
const boardsOf = n => T.boards.filter(b => b.script === n);
const batches = [...new Set(T.directions.map(d => d.batch))].sort((a, b) => b - a);
const images = s => s.slots.filter(x => x.asset);
const refsReady = s => s.refs.length ? Math.min(images(s).length, s.refs.length) : images(s).length;
const refsComplete = s => !s.draft && s.refs.length > 0 && refsReady(s) >= s.refs.length;
const progress = b => {
  const count = k => b.shots.filter(x => x.status === k).length;
  return {done: count("done"), fail: count("fail"), run: count("run"), total: b.shots.length};
};
const shotImage = (b, shot) => IMG(images(script(b.script))[shot.picture - 1]?.asset || images(script(b.script))[0]?.asset);
const scriptLabel = s => "剧本 V" + s.n + (s.draft ? " · 草稿" : " · " + s.title);
const STATUS = {done: "已成片", run: "生成中", fail: "失败", none: "未生成"};

// Next step for any node: the one primary action the summary and pages offer.
function nextStep(type, id) {
  if (type === "song") return {label: "打开听歌", href: "#song"};
  if (type === "dir") {
    const own = scriptsOf(id);
    return own.length ? {label: "打开剧本 V" + own.at(-1).n, href: `#script/${own.at(-1).n}/text`} : {label: "写成剧本", href: `#script/6/text`};
  }
  if (type === "script") {
    const s = script(id), own = boardsOf(id);
    if (s.draft) return {label: "写成剧本", href: `#script/${id}/text`};
    if (!refsComplete(s)) return {label: "补参考图 · 还缺 " + (s.refs.length - refsReady(s)) + " 张", href: `#script/${id}/refs`};
    if (!own.length) return {label: "生成分镜", href: `#script/${id}/refs`};
    return {label: "继续拍摄 · 分镜 V" + own.at(-1).n, href: `#board/${own.at(-1).n}/shoot`};
  }
  const p = progress(board(id));
  return p.done === p.total ? {label: "审片", href: `#board/${id}/review`} : {label: "继续拍摄", href: `#board/${id}/shoot`};
}

/* ───────── Path bar ───────── */
function crumbsFor(route) {
  const list = [{label: T.project, href: "#home", menu: "project"}];
  let s, d, b;
  if (route.type === "song") list.push({label: "歌曲", href: "#song"});
  if (route.type === "dir") d = dirOf(route.id);
  if (route.type === "script") { s = script(route.id); d = dirOf(s.direction); }
  if (route.type === "board") { b = board(route.id); s = script(b.script); d = dirOf(s.direction); }
  if (route.type === "dir" || s) list.push(d ? {label: `第 ${d.batch} 批 · ${d.title}`, href: `#dir/${d.id}`, menu: "dir"}
    : {label: "不来自方案", href: "#home", menu: "dir"});
  if (s) list.push({label: "剧本 V" + s.n, href: `#script/${s.n}/text`, menu: "script", ctx: s});
  if (b) list.push({label: "分镜 V" + b.n, href: `#board/${b.n}/shoot`, menu: "board", ctx: b});
  return list;
}
function renderPath(route) {
  const crumbs = crumbsFor(route);
  $("path").innerHTML = crumbs.map((c, i) => `${i ? `<span class="sep">${icon("chev-r")}</span>` : ""}
    <span class="crumb ${i === crumbs.length - 1 ? "is-here" : ""}"><a href="${c.href}">${esc(c.label)}</a>${c.menu ?
      `<button type="button" class="crumb-menu" data-menu="${c.menu}" data-ctx="${c.ctx ? c.ctx.n : ""}" aria-label="切换${esc(c.label)}" title="同一层的其他节点">${icon("chev-d")}</button>` : ""}</span>`).join("");
}
function menuItems(kind, ctx) {
  const route = current;
  if (kind === "project") return [{label: "制作树", href: "#home", here: route.type === "home"}, {label: "歌曲 · 听歌", href: "#song"}, {sep: true}, {label: "切换项目…", href: "#home", muted: true}];
  if (kind === "dir") {
    const items = batches.flatMap(n => [{group: `第 ${n} 批`}, ...T.directions.filter(d => d.batch === n).map(d => ({
      label: d.title, meta: scriptsOf(d.id).length ? scriptsOf(d.id).length + " 版剧本" : "未写剧本", href: `#dir/${d.id}`}))]);
    return [...items, {group: "其他"}, {label: "不来自方案的剧本", meta: "剧本 V1", href: "#script/1/text"}, {sep: true}, {label: "生成新一批方案", href: "#home", add: true}];
  }
  if (kind === "script") {
    const s = script(Number(ctx)), siblings = s.direction ? scriptsOf(s.direction) : T.scripts.filter(x => !x.direction);
    return [...siblings.map(x => ({label: scriptLabel(x), meta: x.source ? "修订自 V" + x.source : boardsOf(x.n).length + " 版分镜", href: `#script/${x.n}/text`, here: x.n === s.n})),
      {sep: true}, {label: s.direction ? "按此方案再写一版" : "修订这版剧本", add: true, href: `#script/${s.n}/text`}];
  }
  const b = board(Number(ctx)), siblings = boardsOf(b.script);
  return [...siblings.map(x => {const p = progress(x); return {label: "分镜 V" + x.n, meta: `${p.done}/${p.total} 镜有成片 · ${x.created}`, href: `#board/${x.n}/${route.tab || "shoot"}`, here: x.n === b.n};}),
    {sep: true}, {label: "生成新版分镜", meta: "在剧本 V" + b.script + " 的参考图里", add: true, href: `#script/${b.script}/refs`}];
}
function openMenu(button) {
  const menu = $("menu");
  menu.innerHTML = menuItems(button.dataset.menu, button.dataset.ctx).map(item => item.sep ? "<hr>"
    : item.group ? `<p class="menu-group">${esc(item.group)}</p>`
    : `<a href="${item.href}" class="${item.add ? "is-add" : ""} ${item.muted ? "is-muted" : ""}" ${item.here ? 'aria-current="true"' : ""}>${item.add ? icon("plus") : ""}<span>${esc(item.label)}</span>${item.meta ? `<small>${esc(item.meta)}</small>` : ""}</a>`).join("");
  const rect = button.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(innerWidth - 336, rect.left - 120)) + "px";
  menu.style.top = rect.bottom + 6 + "px";
  menu.showPopover();
}

/* ───────── 制作树（项目首页） ───────── */
let selected = {type: "board", id: T.recent.board};
const collapsed = new Set(batches.filter(n => !T.directions.some(d => d.batch === n && scriptsOf(d.id).length)));
function treeRows() {
  const rows = [{type: "song", depth: 0}];
  for (const n of batches) {
    const dirs = T.directions.filter(d => d.batch === n);
    const written = dirs.filter(d => scriptsOf(d.id).length).length;
    rows.push({type: "batch", id: n, depth: 1, meta: dirs.length + " 个方案" + (written ? " · " + written + " 个已写剧本" : " · 未写剧本")});
    if (collapsed.has(n)) continue;
    for (const d of dirs) {
      rows.push({type: "dir", id: d.id, depth: 2});
      for (const s of scriptsOf(d.id).filter(x => !x.source)) pushScript(rows, s, 3);
    }
  }
  rows.push({type: "group", depth: 1, label: "不来自方案的剧本"});
  for (const s of T.scripts.filter(x => !x.direction && !x.source)) pushScript(rows, s, 2);
  return rows;
}
function pushScript(rows, s, depth) {
  rows.push({type: "script", id: s.n, depth});
  for (const b of boardsOf(s.n)) rows.push({type: "board", id: b.n, depth: depth + 1});
  if (!s.draft && !boardsOf(s.n).length) rows.push({type: "ghost", id: s.n, depth: depth + 1});
  for (const r of T.scripts.filter(x => x.source === s.n)) pushScript(rows, r, depth + 1);
}
function rowHtml(r) {
  const sel = selected.type === r.type && String(selected.id) === String(r.id);
  if (r.type === "batch") return `<button type="button" class="row row-batch" data-toggle="${r.id}" aria-expanded="${!collapsed.has(r.id)}">
    ${icon(collapsed.has(r.id) ? "chev-r" : "chev-d")}<b>第 ${r.id} 批</b><small>${esc(r.meta)}</small></button>`;
  if (r.type === "group") return `<p class="row row-group">${esc(r.label)}</p>`;
  if (r.type === "ghost") return `<a class="row row-ghost" href="#script/${r.id}/refs">${icon("plus")}<span>未生成分镜</span><small>${refsComplete(script(r.id)) ? "素材已齐，可生成" : "先补参考图"}</small></a>`;
  let ic, title, meta = "", tag = "";
  if (r.type === "song") { ic = "music"; title = T.project; meta = `听感 ${T.sections} 段 · 歌词 ${T.lyrics} 句`; }
  if (r.type === "dir") { const d = dirOf(r.id); ic = "wand"; title = d.title; meta = scriptsOf(d.id).length ? "" : "未写剧本"; }
  if (r.type === "script") {
    const s = script(r.id); ic = s.source ? "branch" : "doc"; title = "剧本 V" + s.n + (s.draft ? "" : " · " + s.title);
    meta = s.draft ? "草稿" : (s.source ? "修订自 V" + s.source + " · " : "") + "参考图 " + refsReady(s) + "/" + s.refs.length;
    if (!s.draft && !refsComplete(s)) tag = `<span class="tag warn">缺图</span>`;
  }
  if (r.type === "board") {
    const b = board(r.id), p = progress(b); ic = "film"; title = "分镜 V" + b.n;
    meta = `${p.total} 镜 · ${p.done} 镜有成片${p.fail ? " · " + p.fail + " 失败" : ""}`;
    tag = (b.n === T.recent.board ? `<span class="tag">最近在做</span>` : "") +
      `<span class="bar-mini" aria-hidden="true">${b.shots.map(x => `<i class="st-${x.status}"></i>`).join("")}</span>`;
  }
  return `<button type="button" class="row row-${r.type}" data-node="${r.type}:${r.id ?? ""}" aria-pressed="${sel}">
    ${icon(ic)}<span class="row-title">${esc(title)}</span><span class="row-tags">${tag}</span><small>${esc(meta)}</small></button>`;
}
function summary() {
  const {type, id} = selected, step = nextStep(type, id);
  let kind = "", title = "", meta = "", body = "", children = "";
  if (type === "song") {
    kind = "歌曲"; title = T.project; meta = `${clock(T.duration)} · 听感 ${T.sections} 段 · 歌词 ${T.lyrics} 句`;
    body = `<p class="prose">所有方案、剧本和分镜都建立在这首歌的听感与歌词上。</p>`;
    children = `<p class="muted">${batches.length} 批方案 · ${T.scripts.length} 版剧本 · ${T.boards.length} 版分镜</p>`;
  } else if (type === "dir") {
    const d = dirOf(id); kind = `导演方案 · 第 ${d.batch} 批`; title = d.title;
    body = `<p class="prose">${esc(d.concept)}…</p>`;
    children = scriptsOf(id).map(s => `<a class="child" href="#script/${s.n}/text">${icon("doc")}<span>${esc(scriptLabel(s))}</span></a>`).join("") || `<p class="muted">还没有按这个方案写的剧本。</p>`;
  } else if (type === "script") {
    const s = script(id); kind = "剧本"; title = "剧本 V" + s.n + (s.draft ? " · 草稿" : " · " + s.title);
    meta = s.draft ? "按方案写成剧本后，才能准备参考图" : `${s.sections.length} 段 · 参考图 ${refsReady(s)}/${s.refs.length}` + (s.source ? ` · 修订自 V${s.source}` : "");
    body = s.draft ? "" : `<div class="thumbs">${s.refs.map((r, i) => images(s)[i] ? `<img src="${IMG(images(s)[i].asset)}" alt="" title="${esc(r.name)}">` : `<span class="missing" title="${esc(r.name)}">缺</span>`).join("")}</div>`;
    children = boardsOf(id).map(b => `<a class="child" href="#board/${b.n}/shoot">${icon("film")}<span>分镜 V${b.n}</span><small>${progress(b).done}/${progress(b).total} 镜有成片</small></a>`).join("");
  } else {
    const b = board(id), p = progress(b), s = script(b.script); kind = "分镜"; title = "分镜 V" + b.n;
    meta = `来自剧本 V${s.n} · ${p.total} 镜 · ${p.done} 镜有成片${p.fail ? " · " + p.fail + " 失败" : ""}${p.run ? " · " + p.run + " 生成中" : ""}`;
    body = `<div class="strip">${b.shots.map((x, i) => `<a href="#board/${b.n}/shoot/${i}" class="st-${x.status}" title="镜 ${pad(i + 1)} · ${esc(x.title)} · ${STATUS[x.status]}"><img src="${shotImage(b, x)}" alt=""><b>${pad(i + 1)}</b></a>`).join("")}</div>`;
    children = `<a class="child" href="#board/${b.n}/review">${icon("play")}<span>审片</span><small>选版本、导出全片、接点检查</small></a>`;
  }
  return `<p class="kind">${esc(kind)}</p><h2>${esc(title)}</h2>${meta ? `<p class="meta">${esc(meta)}</p>` : ""}
    <a class="btn primary big" href="${step.href}">${esc(step.label)} ${icon("chev-r")}</a>${body}
    ${children ? `<section class="children"><h3>下一层</h3>${children}</section>` : ""}`;
}
function pageHome() {
  return `<div class="home"><section class="tree" aria-label="制作树"><header><h1>制作树</h1>
      <span class="legend"><span>${icon("wand")}方案</span><span>${icon("doc")}剧本</span><span>${icon("branch")}修订</span><span>${icon("film")}分镜</span></span></header>
      <div class="rows">${treeRows().map(rowHtml).join("")}</div></section>
    <aside class="summary" aria-live="polite">${summary()}</aside></div>`;
}

/* ───────── 节点页面 ───────── */
function tabs(items, active) {
  $("tabs").hidden = false;
  $("tabs").innerHTML = items.map(([key, label, href, note]) => `<a href="${href}" ${key === active ? 'aria-current="page"' : ""}>${esc(label)}${note ? `<small>${esc(note)}</small>` : ""}</a>`).join("");
}
function pageSong() {
  return `<div class="placeholder">${icon("music")}<h2>听歌</h2><p>沿用现有的歌曲结构板：每个听感段落一行，听感与歌词并排。</p>
    <p class="muted">在新结构里它是整棵树的根，路径栏最左边永远能回到这里。</p></div>`;
}
function pageDir(id) {
  const d = dirOf(id), own = scriptsOf(id), siblings = T.directions.filter(x => x.batch === d.batch);
  return `<div class="dir-page"><section class="cols">${siblings.map(x => `<article class="${x.id === id ? "is-selected" : ""}">
      <p class="kind">第 ${x.batch} 批</p><h2>${esc(x.title)}</h2><p class="prose">${esc(x.concept)}…</p>
      ${x.id === id ? `<a class="btn primary" href="${nextStep("dir", x.id).href}">${esc(nextStep("dir", x.id).label)}</a>` : `<a class="btn" href="#dir/${x.id}">选这个方案</a>`}
      ${scriptsOf(x.id).length ? `<p class="muted">已写：${scriptsOf(x.id).map(s => "剧本 V" + s.n).join("、")}</p>` : ""}</article>`).join("")}</section>
    <p class="muted note">导演方案页沿用现有的同批三栏比较；在路径上点「第 ${d.batch} 批」的下拉可以换到其他批次。${own.length ? "" : "这个方案还没有剧本。"}</p></div>`;
}
function pageScript(n, tab) {
  const s = script(n), own = boardsOf(n), missing = s.refs.length - refsReady(s);
  tabs([["text", "段落剧本", `#script/${n}/text`], ["refs", "参考图", `#script/${n}/refs`, s.draft ? "" : refsReady(s) + "/" + s.refs.length],
    ["boards", "分镜", `#script/${n}/boards`, String(own.length)]], tab);
  if (s.draft) return `<div class="placeholder">${icon("doc")}<h2>剧本 V${n} · 草稿</h2><p>已选方案「${esc(dirOf(s.direction)?.title || "")}」，写成剧本后才能准备参考图和分镜。</p>
    <a class="btn primary big" href="#script/${n}/text">按此方案写剧本</a></div>`;
  if (tab === "refs") return `<div class="split"><section class="grid-area"><header class="area-head"><h2>参考图</h2>
      <p class="muted">剧本 V${n} 需要的人物、场景和道具。参考图只在这里管理：生成、上传、从资产库选图、按剧本补图。</p></header>
      <div class="ref-grid">${s.refs.map((r, i) => { const img = images(s)[i]; return img
        ? `<article class="ref"><img src="${IMG(img.asset)}" alt=""><div><b>${i + 1} · ${esc(r.name)}</b><small>${esc([r.type, r.layout].filter(Boolean).join(" · "))}</small></div></article>`
        : `<article class="ref is-missing"><div class="ref-empty"><button type="button" class="btn primary">生成图片</button><button type="button" class="btn">从资产库选</button></div><div><b>${i + 1} · ${esc(r.name)}</b><small>${esc(r.prompt.slice(0, 60))}…</small></div></article>`; }).join("")}</div></section>
    <aside class="side"><h2>生成分镜</h2><ul class="checks"><li class="ok">${icon("check")}<div><b>歌曲听感与歌词</b><small>${T.lyrics} 句歌词</small></div></li>
      <li class="ok">${icon("check")}<div><b>剧本 V${n}</b><small>${s.sections.length} 段 · 需要 ${s.refs.length} 张参考图</small></div></li>
      <li class="${missing ? "warn" : "ok"}">${icon(missing ? "x" : "check")}<div><b>参考图</b><small>${missing ? "还缺 " + missing + " 张" : "都已就绪"}</small></div></li></ul>
      <button type="button" class="btn primary big" ${missing ? "disabled" : ""} data-make-board="${n}">生成分镜</button>
      <p class="muted">${missing ? "补齐参考图后可生成。" : own.length ? "将生成分镜 V" + (T.boards.length + 1) + "，与已有的 " + own.map(b => "V" + b.n).join("、") + " 并列在「分镜」标签里。" : "生成后进入拍摄。"}</p></aside></div>`;
  if (tab === "boards") return `<div class="boards"><header class="area-head"><h2>剧本 V${n} 的分镜</h2><p class="muted">每次生成都会固定当时的参考图，作为这版分镜的共用图。</p></header>
    <div class="board-cards">${own.map(b => { const p = progress(b); return `<a class="board-card" href="#board/${b.n}/shoot"><header><b>分镜 V${b.n}</b><small>${esc(b.created)}</small></header>
      <div class="strip">${b.shots.map(x => `<span class="st-${x.status}"><img src="${shotImage(b, x)}" alt=""></span>`).join("")}</div>
      <p>${p.total} 镜 · ${p.done} 镜有成片${p.fail ? " · " + p.fail + " 失败" : ""}</p><span class="btn">打开拍摄 ${icon("chev-r")}</span></a>`; }).join("")}
      <a class="board-card is-new" href="#script/${n}/refs">${icon("plus")}<b>生成新版分镜</b><small>${refsComplete(s) ? "参考图已齐" : "先补参考图"}</small></a></div></div>`;
  return `<div class="reading"><article>${s.sections.map((x, i) => `<section><h3>${pad(i + 1)} · ${esc(x.title)}</h3><p class="prose">${esc(x.text)}</p></section>`).join("")}</article>
    <aside class="side"><p class="kind">来源</p>${s.direction ? `<a class="child" href="#dir/${s.direction}">${icon("wand")}<span>方案「${esc(dirOf(s.direction).title)}」</span></a>` : `<p class="muted">初稿，不来自方案</p>`}
      ${s.source ? `<a class="child" href="#script/${s.source}/text">${icon("branch")}<span>修订自剧本 V${s.source}</span></a>` : ""}
      <h3>${esc(s.title)}</h3><p class="prose">${esc(s.concept)}</p><a class="btn primary" href="${nextStep("script", n).href}">${esc(nextStep("script", n).label)} ${icon("chev-r")}</a></aside></div>`;
}
function pageBoard(n, tab, shotIndex) {
  const b = board(n), s = script(b.script), p = progress(b);
  tabs([["shoot", "拍摄", `#board/${n}/shoot`, `${p.done}/${p.total}`], ["review", "审片", `#board/${n}/review`]], tab);
  const i = Math.min(b.shots.length - 1, Math.max(0, shotIndex || 0)), shot = b.shots[i];
  const timeline = `<section class="timeline"><div class="lane">${b.shots.map((x, k) => `<a href="#board/${n}/${tab}/${k}" class="clip st-${x.status} ${k === i ? "is-current" : ""}" data-l="${x.start}" data-w="${x.end - x.start}"><img src="${shotImage(b, x)}" alt=""><span><b>${pad(k + 1)}</b>${esc(x.title)}</span></a>`).join("")}</div></section>`;
  const viewer = `<div class="viewer"><img src="${shotImage(b, shot)}" alt=""><span class="tagline">镜 ${pad(i + 1)} · ${esc(shot.title)}</span></div>`;
  if (tab === "review") return `<div class="board-page review"><section class="stage">${viewer}</section>
    <aside class="side"><h2>导出全片</h2><div class="fields"><label>画质<select><option>优先超分</option><option>全部原片</option></select></label><label>缺片处理<select><option>参考图静帧</option><option>黑场</option><option>跳过</option></select></label></div>
      <p class="muted">${p.total} 镜 · ${p.done} 镜有成片 · ${p.total - p.done} 镜用参考图静帧</p><button type="button" class="btn primary big">${icon("download")}合并导出全片</button>
      <h2 class="sp">接点检查 <small>${p.total - 1} 处</small></h2>${b.shots.slice(0, -1).map((x, k) => { const a = x.status === "done", c = b.shots[k + 1].status === "done";
        return `<div class="join ${a && c ? "ok" : a || c ? "half" : ""}"><i></i><span><b>${pad(k + 1)} → ${pad(k + 2)}</b><small>${a && c ? "两镜都有成片" : a || c ? "镜 " + pad(a ? k + 2 : k + 1) + " 缺片" : "两镜都缺片"}</small></span>${a && c ? `<button type="button" class="btn">预览</button>` : ""}</div>`; }).join("")}</aside>${timeline}</div>`;
  return `<div class="board-page"><aside class="bin"><header><b>本版共用图</b><small>${images(s).length}</small></header>
      ${images(s).slice(0, s.refs.length || 8).map((x, k) => `<div class="bin-item ${k + 1 === shot.picture ? "is-used" : ""}"><img src="${IMG(x.asset)}" alt=""><span>${k + 1} · ${esc(x.name)}</span></div>`).join("")}
      <p class="muted">生成分镜时固定下来的图；要换剧本的参考图，去「剧本 V${s.n} › 参考图」。</p></aside>
    <section class="stage">${viewer}<div class="shotbar"><button type="button" class="icon">‹</button><button type="button" class="icon play">${icon("play")}</button><button type="button" class="icon">›</button><span class="tc">${clock(shot.start)} / ${clock(shot.end)}</span><span class="muted">镜内 0.0 / ${(shot.end - shot.start).toFixed(1)} 秒</span></div></section>
    <aside class="side"><p class="kind">镜 ${pad(i + 1)}</p><h2>${esc(shot.title)}</h2><p class="meta">${clock(shot.start)} – ${clock(shot.end)} · <span class="tag st st-${shot.status}">${STATUS[shot.status]}</span></p>
      <button type="button" class="btn primary">${shot.status === "done" ? "重新生成" : shot.status === "fail" ? "重试生成" : "生成视频"}</button>
      <h3>对应剧本段落</h3><p class="prose">${esc(s.sections[i]?.text || "")}</p></aside>${timeline}</div>`;
}

/* ───────── Router ───────── */
let current = {type: "home"};
function parse() {
  const [type, id, tab, extra] = location.hash.slice(1).split("/");
  if (type === "dir") return {type, id};
  if (type === "script") return {type, id: Number(id), tab: tab || "text"};
  if (type === "board") return {type, id: Number(id), tab: tab || "shoot", shot: Number(extra) || 0};
  if (type === "song") return {type};
  return {type: "home"};
}
function render() {
  current = parse();
  $("tabs").hidden = true;
  renderPath(current);
  const page = $("page");
  page.className = "page page-" + current.type;
  page.innerHTML = current.type === "home" ? pageHome() : current.type === "song" ? pageSong() : current.type === "dir" ? pageDir(current.id)
    : current.type === "script" ? pageScript(current.id, current.tab) : pageBoard(current.id, current.tab, current.shot);
  const total = T.duration;
  for (const el of page.querySelectorAll("[data-l]")) { el.style.left = (el.dataset.l / total * 100) + "%"; el.style.width = `calc(${el.dataset.w / total * 100}% - 2px)`; }
  if (current.type === "home") { const rows = treeRows(); page.querySelectorAll(".rows > *").forEach((el, k) => el.style.setProperty("--d", rows[k].depth)); }
  document.querySelector(".rail a[aria-current]")?.setAttribute("aria-current", "page");
}
document.addEventListener("click", event => {
  const menuButton = event.target.closest("[data-menu]");
  if (menuButton) return openMenu(menuButton);
  if (event.target.closest("#menu a")) $("menu").hidePopover();
  const toggle = event.target.closest("[data-toggle]");
  if (toggle) { const n = Number(toggle.dataset.toggle); collapsed.has(n) ? collapsed.delete(n) : collapsed.add(n); return render(); }
  const node = event.target.closest("[data-node]");
  if (node) { const [type, id] = node.dataset.node.split(":"); selected = {type, id: type === "dir" ? id : Number(id)}; return render(); }
  if (event.target.closest("#theme")) { const r = document.documentElement; r.dataset.theme = r.dataset.theme === "light" ? "dark" : "light"; }
  const make = event.target.closest("[data-make-board]");
  if (make) { location.hash = `#board/${boardsOf(Number(make.dataset.makeBoard)).at(-1)?.n || T.recent.board}/shoot`; }
});
// Double-click (or Enter on a selected row) opens the node.
document.addEventListener("dblclick", event => {
  const node = event.target.closest("[data-node]");
  if (!node) return;
  const [type, id] = node.dataset.node.split(":");
  location.hash = nextStep(type, type === "dir" ? id : Number(id)).href;
});
window.addEventListener("hashchange", render);
render();
