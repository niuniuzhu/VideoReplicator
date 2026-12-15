import {$, esc, time} from "./ui.js";
import {api} from "./http.js";
import {names, route, state} from "./app.js";
// A project is one MV with one working copy: 歌曲 → 方案 → 剧本 → 参考图 → 分镜 → 拍摄 → 成片.
// Earlier scripts and shot lists stay in each step's 历史; trying a different
// idea means copying the project. The working copy is the project's saved line.
export const STEPS = [["audio", "歌曲"], ["directions", "方案"], ["script", "剧本"], ["refs", "参考图"],
  ["storyboard", "分镜"], ["board", "拍摄"], ["review", "成片"]];
// Each address segment is its own step.
export const stepOf = Object.fromEntries(STEPS.map(([key]) => [key, key]));
export const stepName = Object.fromEntries(STEPS);
// The three steps that work on one shot list carry its number in the address.
export const boardSteps = ["storyboard", "board", "review"];

const valid = (list, n) => Number.isInteger(n) && n >= 1 && n <= list.length;
const latestScript = (p, list) => list.findLast(n => !p.scripts[n - 1].draft) || list.at(-1) || null;

// The saved line, moved by what the address names (a script or a shot list).
export function resolveLine(p, tree, route, arg, params) {
  const saved = p.current || {};
  let direction = saved.direction || null;
  let script = valid(p.scripts, saved.script) ? saved.script : null;
  let board = valid(p.boards, saved.board) ? saved.board : null;
  const urlBoard = boardSteps.includes(route) ? parseInt(arg, 10) : NaN;
  const urlScript = ["script", "refs"].includes(route) ? parseInt(params.get("v"), 10) : NaN;
  if (valid(p.boards, urlBoard)) {
    board = urlBoard;
    script = p.boards[board - 1].script;
    direction = tree.directionId(script);
  } else if (valid(p.scripts, urlScript)) {
    script = urlScript;
    direction = tree.directionId(script);
  }
  if (!script && !direction) script = latestScript(p, p.scripts.map((_, i) => i + 1));
  if (script && tree.directionId(script) && direction !== tree.directionId(script)) {
    script = direction ? latestScript(p, tree.scriptsOf(direction)) : script;
  }
  if (!direction && script) direction = tree.directionId(script);
  if (direction && !script) script = latestScript(p, tree.scriptsOf(direction));
  if (board && p.boards[board - 1].script !== script) board = null;
  if (!board && script) board = tree.boardsOf(script).at(-1) || null;
  return {direction, script, board};
}
export const sameLine = (a, b) => (a?.direction || null) === (b?.direction || null)
  && (a?.script || null) === (b?.script || null) && (a?.board || null) === (b?.board || null);

export const scriptTitle = record => record?.document?.title
  || (record?.text || "").replace(/【[^】]*】/g, "").trim().split(/\n/)[0].slice(0, 24) || "未命名";

// state: done | partial | todo | warn | locked
export function lineStatus(p, tree, line, progress) {
  const script = line.script && p.scripts[line.script - 1];
  const board = line.board && p.boards[line.board - 1];
  const refs = script && !script.draft ? tree.refs(line.script) : null;
  const shots = board?.clips.length || 0;
  const known = line.board && progress.get(line.board);
  const status = {};
  status.audio = !p.song ? {state: "todo", sub: "上传歌曲"}
    : !p.listening || p.lyrics_ready === false || !p.song_structure ? {state: "partial", sub: "待分析"}
    : {state: "done", sub: time(p.song.duration)};
  const direction = line.direction && tree.direction(line.direction);
  status.directions = direction ? {state: "done", sub: direction.title}
    : {state: status.audio.state === "done" ? "todo" : "locked", sub: (p.direction_batches || []).length ? "未选" : "未生成"};
  status.script = !direction && !script ? {state: "locked", sub: "先选方案"}
    : !script ? {state: "todo", sub: "未写"}
    : script.draft ? {state: "partial", sub: "草稿"} : {state: "done", sub: scriptTitle(script)};
  status.refs = !refs ? {state: "locked", sub: "先写剧本"}
    : refs.missing ? {state: "partial", sub: refs.needed ? refs.ready + " / " + refs.needed : "还没有图"}
    : {state: "done", sub: refs.ready + " 张"};
  status.storyboard = !refs || !refs.usable ? {state: "locked", sub: "先备参考图"}
    : !board ? {state: "todo", sub: "未切镜"}
    : Object.hasOwn(board, "script_changes") ? {state: "warn", sub: "剧本有改动"}
    : tree.stale(line.board) ? {state: "warn", sub: "参考图有改动"}
    : {state: "done", sub: shots + " 镜"};
  // 拍摄 and 成片 fill in once the shot list's video jobs have been read.
  status.board = !board ? {state: "locked", sub: "先切分镜"}
    : !known ? {state: "todo", sub: shots + " 镜"}
    : known.done >= shots ? {state: "done", sub: shots + " 镜都有成片"}
    : {state: known.done ? "partial" : "todo", sub: known.done + " / " + shots + " 镜有成片"};
  // 成片 previews and exports with stand-ins for missing shots, so it opens as soon as there is a shot list.
  status.review = !board ? {state: "locked", sub: "先切分镜"}
    : !known ? {state: "todo", sub: "导出成片"}
    : {state: "todo", sub: known.done >= shots ? "可导出" : (shots - known.done) + " 镜缺片"};
  return status;
}

// Where each step opens for the current line.
export function stepRoute(step, line) {
  if (step === "script" || step === "refs") return line.script ? step + "?v=" + line.script : step;
  if (boardSteps.includes(step)) return line.board ? step + "/" + line.board : step;
  return step;
}

const mark = (state, i) => state === "done" ? '<svg aria-hidden="true"><use href="#i-check"/></svg>'
  : state === "warn" ? '<svg aria-hidden="true"><use href="#i-alert"/></svg>'
  : state === "locked" ? '<svg aria-hidden="true"><use href="#i-lock"/></svg>' : String(i + 1);
export function stepsHtml(status, here, line, url) {
  return STEPS.map(([key, name], i) => {
    const s = status[key];
    return `<a class="studio-step is-${s.state}" data-step-link="${key}" href="${esc(url(stepRoute(key, line)))}" ${key === here ? 'aria-current="step"' : ""}
      title="${esc(name + " · " + s.sub)}"><span class="studio-step-mark">${mark(s.state, i)}</span><span class="studio-step-text"><b>${name}</b><small>${esc(s.sub)}</small></span></a>`;
  }).join('<i class="studio-step-link" aria-hidden="true"></i>');
}

// 历史: earlier scripts (or shot lists of this script), newest first; picking one makes it current.
export function historyItems(kind, p, tree, line, url, route) {
  const item = (label, href, meta, here, extra = "") => `<a href="${esc(href)}" ${here ? 'aria-current="true"' : ""} ${extra}>
    ${here || extra.includes("data-add") ? `<svg aria-hidden="true"><use href="#i-${here ? "check" : "plus"}"/></svg>` : "<i></i>"}<span>${esc(label)}</span>${meta ? `<small>${esc(meta)}</small>` : ""}</a>`;
  if (kind === "script") {
    const list = p.scripts.map((_, i) => i + 1).reverse();
    const direction = line.direction && tree.direction(line.direction);
    return `<p>剧本历史 · 选一稿设为当前</p>` + list.map(n => {
      const s = p.scripts[n - 1];
      const target = s.draft && route === "refs" ? "script" : route;
      return item("第 " + n + " 稿 · " + (s.draft ? "草稿" : scriptTitle(s)), url(target + "?v=" + n), "", n === line.script);
    }).join("") + (direction && !direction.deleted ? `<hr>${item("按「" + direction.title + "」重写一稿", url("directions"), "", false, `data-add data-direction="${esc(direction.id)}"`)}` : "");
  }
  const own = tree.boardsOf(line.script).reverse();
  return `<p>这稿剧本的切镜 · 选一次设为当前</p>` + own.map((n, i) => item("第 " + (own.length - i) + " 次切镜", url(route + "/" + n),
    p.boards[n - 1].clips.length + " 镜" + (Object.hasOwn(p.boards[n - 1], "script_changes") ? " · 剧本有改动"
      : tree.stale(n) ? " · 参考图有改动" : ""), n === line.board)).join("");
}

// Shot progress of a shot list comes from its video jobs.
export async function readProgress(pid, n) {
  const jobs = await api(`/mv/records/mv2_${pid}/versions/${n}/videos`, {cache: "no-store"});
  const list = Array.isArray(jobs) ? jobs : jobs.jobs || [];
  const done = new Set(), failed = new Set(), running = new Set(), used = new Map();
  for (const job of list) {
    const index = job.request?.clip_index;
    if (job.status === "succeeded") {
      done.add(index);
      const at = job.updated_at || job.created_at || "";
      if (!used.has(index) || used.get(index).at <= at) used.set(index, {at, urls: (job.request?.clip_inputs?.images || []).map(image => image.url)});
    }
    else if (job.status === "failed") failed.add(index);
    else if (["queued", "running"].includes(job.status)) running.add(index);
  }
  for (const index of done) { failed.delete(index); running.delete(index); }
  return {done: done.size, failed: failed.size, shots: {done, failed, running}, used};
}
