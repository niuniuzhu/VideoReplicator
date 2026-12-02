import {missingReferenceIndices, scriptSlots} from "./mv2-script.js";

// The project's versions form a tree: 导演方案 → 剧本（修订版挂在原剧本下；参考图属于剧本）
// → 分镜. The desk works on one line through it at a time; this module derives the
// tree and draws it in the 全部版本 drawer.

export function projectTree(p) {
  const directions = new Map();
  (p.direction_batches || []).forEach((batch, b) => batch.directions.forEach(d => directions.set(d.id, {...d, batch: b + 1})));
  const scriptAt = n => p.scripts[n - 1];
  // A revision belongs to the direction of the script it was revised from.
  const directionId = n => {
    for (let seen = 0, s = scriptAt(n); s && seen < 50; seen++) {
      const id = s.direction_id || s.adopted_direction?.id;
      if (id) return id;
      s = s.source ? scriptAt(s.source) : null;
    }
    return null;
  };
  const direction = id => directions.get(id) || (() => {
    const n = p.scripts.findIndex((_, i) => directionId(i + 1) === id) + 1;
    return n ? {id, title: scriptAt(n).adopted_direction?.title || "已删除的方案", deleted: true, batch: 0} : null;
  })();
  const scriptsOf = id => p.scripts.flatMap((_, i) => directionId(i + 1) === id ? [i + 1] : []);
  const boardsOf = n => p.boards.flatMap((board, i) => board.script === n ? [i + 1] : []);
  const refs = n => {
    const script = scriptAt(n), slots = scriptSlots(p, n);
    const needed = script?.document?.references || [];
    const ready = slots.filter(s => s.asset && !s.asset.missing).length;
    const missing = needed.length ? missingReferenceIndices(slots, needed).length : (ready ? 0 : 1);
    return {needed: needed.length, ready: needed.length ? needed.length - missing : ready, missing, usable: ready};
  };
  // A storyboard freezes its images; a slot whose image changed since makes it stale.
  const stale = n => {
    const board = p.boards[n - 1], slots = scriptSlots(p, board.script);
    return board.refs.some(ref => {
      const slot = ref.slot_id && slots.find(s => s.slot_id === ref.slot_id);
      return slot?.asset && slot.asset.id !== ref.asset?.id;
    });
  };
  return {directions, scriptAt, directionId, direction, scriptsOf, boardsOf, refs, stale};
}

export const scriptName = (p, n) => "剧本 V" + n + (p.scripts[n - 1].draft ? " · 草稿"
  : p.scripts[n - 1].document?.director?.title ? " · " + p.scripts[n - 1].document.director.title : "");

const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;

/* ───── 全部版本 ───── */
// A drawer listing every direction that has scripts, with revisions and storyboards
// nested; the current line is highlighted and any row moves the line there.
export function versionsDrawer(p, tree, line, url) {
  const rows = [];
  const pushScript = (n, depth) => {
    const s = p.scripts[n - 1], refs = tree.refs(n);
    rows.push({depth, href: url("script?v=" + n), icon: s.source ? "branch" : "doc", title: scriptName(p, n),
      meta: s.draft ? "草稿" : (s.source ? "修订自 V" + s.source + " · " : "") + (refs.needed ? "参考图 " + refs.ready + "/" + refs.needed : refs.ready + " 张参考图"),
      here: line.script === n, kind: "script"});
    for (const b of tree.boardsOf(n)) rows.push({depth: depth + 1, href: url("storyboard/" + b), icon: "film", title: "分镜 V" + b,
      meta: p.boards[b - 1].clips.length + " 镜" + (tree.stale(b) ? " · 参考图有改动" : ""), here: line.board === b, kind: "board"});
    p.scripts.forEach((x, i) => { if (x.source === n && tree.directionId(i + 1) === tree.directionId(n)) pushScript(i + 1, depth + 1); });
  };
  const roots = id => tree.scriptsOf(id).filter(n => { const s = p.scripts[n - 1]; return !(s.source && tree.directionId(s.source) === id); });
  const used = [...new Set(p.scripts.map((_, i) => tree.directionId(i + 1)).filter(Boolean))]
    .map(id => tree.direction(id)).sort((a, b) => (b.batch || 0) - (a.batch || 0));
  if (line.direction && !used.some(d => d.id === line.direction) && tree.direction(line.direction)) used.unshift(tree.direction(line.direction));
  for (const d of used) {
    const latest = tree.scriptsOf(d.id).at(-1);
    rows.push({depth: 0, href: url(latest ? "script?v=" + latest : "directions"), direction: d.id, icon: "wand", title: d.title, kind: "direction",
      meta: d.deleted ? "已从方案库删除" : "第 " + d.batch + " 批", here: line.direction === d.id});
    const own = roots(d.id);
    own.forEach(n => pushScript(n, 1));
    if (!own.length) rows.push({depth: 1, kind: "empty", title: "还没有剧本"});
  }
  const loose = p.scripts.flatMap((s, i) => !tree.directionId(i + 1) && !(s.source && !tree.directionId(s.source) && p.scripts[s.source - 1]) ? [i + 1] : []);
  if (loose.length) {
    rows.push({kind: "group", title: "未关联方案的剧本"});
    loose.forEach(n => pushScript(n, 0));
  }
  return rows.map(r => r.kind === "group" ? `<p class="studio-version-group">${esc(r.title)}</p>`
    : r.kind === "empty" ? `<p class="studio-version-row is-empty" data-depth="${r.depth}">${esc(r.title)}</p>`
    : `<a class="studio-version-row is-${r.kind}" data-depth="${r.depth}" href="${esc(r.href)}" ${r.here ? 'aria-current="true"' : ""} ${r.direction ? `data-direction="${esc(r.direction)}"` : ""}>
      ${icon(r.icon)}<span>${esc(r.title)}</span><small>${esc(r.meta || "")}</small></a>`).join("");
}
