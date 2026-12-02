import {scriptName} from "./mv2-tree.js";

// The director desk works on one line through the project at a time:
// 歌曲 → 方案 → 剧本 → 参考图 → 分镜 → 拍摄 → 成片. Each step shows the line's
// version; switching a version moves the line, and later steps follow it.
export const STEPS = [["audio", "歌曲"], ["directions", "方案"], ["script", "剧本"], ["refs", "参考图"],
  ["storyboard", "分镜"], ["board", "拍摄"], ["review", "成片"]];
export const stepName = Object.fromEntries(STEPS);

const valid = (list, n) => Number.isInteger(n) && n >= 1 && n <= list.length;
const latestScript = (p, list) => list.findLast(n => !p.scripts[n - 1].draft) || list.at(-1) || null;

// The saved line, moved by what the address names (a script or storyboard version).
export function resolveLine(p, tree, step, arg, params) {
  const saved = p.current || {};
  let direction = saved.direction || null;
  let script = valid(p.scripts, saved.script) ? saved.script : null;
  let board = valid(p.boards, saved.board) ? saved.board : null;
  const urlBoard = ["storyboard", "board", "review"].includes(step) ? parseInt(arg, 10) : NaN;
  const urlScript = ["script", "refs"].includes(step) ? parseInt(params.get("v"), 10) : NaN;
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
    // A direction chosen after the script: follow the direction.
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

// state: done | partial | todo | warn | locked
export function lineStatus(p, tree, line, progress) {
  const script = line.script && p.scripts[line.script - 1];
  const board = line.board && p.boards[line.board - 1];
  const refs = script && !script.draft ? tree.refs(line.script) : null;
  const shots = board?.clips.length || 0;
  const known = line.board && progress.get(line.board);
  const status = {};
  status.audio = !p.song ? {state: "todo", sub: "上传歌曲"}
    : !p.listening || p.lyrics_ready === false ? {state: "partial", sub: "待分析"}
    : {state: "done", sub: time(p.song.duration)};
  const direction = line.direction && tree.direction(line.direction);
  status.directions = direction ? {state: "done", sub: direction.title}
    : script ? {state: "done", sub: "未关联方案"}
    : {state: status.audio.state === "done" ? "todo" : "locked", sub: (p.direction_batches || []).length ? "未采用" : "未生成"};
  status.script = !direction && !script ? {state: "locked", sub: "先选方案"}
    : !script ? {state: "todo", sub: "未写"}
    : script.draft ? {state: "partial", sub: "V" + line.script + " 草稿"} : {state: "done", sub: "V" + line.script};
  status.refs = !refs ? {state: "locked", sub: "先写剧本"}
    : refs.missing ? {state: "partial", sub: refs.needed ? refs.ready + " / " + refs.needed : "还没有图"}
    : {state: "done", sub: refs.ready + " 张"};
  status.storyboard = !refs || !refs.usable ? {state: "locked", sub: "先备参考图"}
    : !board ? {state: "todo", sub: "未生成"}
    : tree.stale(line.board) ? {state: "warn", sub: "V" + line.board + " 参考图有改动"}
    : {state: "done", sub: "V" + line.board + " · " + shots + " 镜"};
  status.board = !board ? {state: "locked", sub: "先生成分镜"}
    : !known ? {state: "todo", sub: shots + " 镜"}
    : known.done >= shots ? {state: "done", sub: "全部有成片"}
    : {state: known.done ? "partial" : "todo", sub: known.done + " / " + shots + " 镜" + (known.failed ? " · " + known.failed + " 失败" : "")};
  status.review = !board ? {state: "locked", sub: "先拍摄"}
    : known && !known.done ? {state: "locked", sub: "还没有成片"} : {state: "todo", sub: "审片导出"};
  return status;
}

// Where each step opens for the current line.
export function stepRoute(step, line) {
  if (step === "script" || step === "refs") return line.script ? step + "?v=" + line.script : step;
  if (["storyboard", "board", "review"].includes(step)) return line.board ? step + "/" + line.board : step;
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

// The version menus beside a step title: siblings under the line's upstream version.
export function pickerItems(kind, p, tree, line, url, step) {
  const item = (label, href, meta = "", here = false, extra = "") => `<a href="${esc(href)}" ${here ? 'aria-current="true"' : ""} ${extra}>
    ${here || extra.includes("data-add") ? `<svg aria-hidden="true"><use href="#i-${here ? "check" : "plus"}"/></svg>` : "<i></i>"}<span>${esc(label)}</span>${meta ? `<small>${esc(meta)}</small>` : ""}</a>`;
  if (kind === "script") {
    const list = line.direction ? tree.scriptsOf(line.direction) : p.scripts.flatMap((_, i) => tree.directionId(i + 1) ? [] : [i + 1]);
    const head = line.direction ? "「" + tree.direction(line.direction).title + "」的剧本" : "未关联方案的剧本";
    return `<p>${esc(head)}</p>` + list.slice().reverse().map(n => item(scriptName(p, n), url(step + "?v=" + n),
      p.scripts[n - 1].source ? "修订自 V" + p.scripts[n - 1].source : tree.boardsOf(n).length ? tree.boardsOf(n).length + " 版分镜" : "", n === line.script)).join("")
      + (line.direction && !tree.direction(line.direction).deleted ? `<hr>${item("按此方案再写一版", url("directions"), "", false, `data-add data-direction="${esc(line.direction)}"`)}` : "");
  }
  const own = tree.boardsOf(line.script);
  return `<p>剧本 V${line.script} 的分镜</p>` + own.slice().reverse().map(n => item("分镜 V" + n, url(step + "/" + n),
    p.boards[n - 1].clips.length + " 镜" + (tree.stale(n) ? " · 参考图有改动" : ""), n === line.board)).join("")
    + `<hr>${item("生成新版分镜", url("refs?v=" + line.script), "在参考图步骤", false, "data-add")}`;
}

// Shot progress of a storyboard comes from its video jobs.
export async function readProgress(pid, n) {
  const jobs = await (await fetch(`/api/mv/records/mv2_${pid}/versions/${n}/videos`, {cache: "no-store"})).json();
  const list = Array.isArray(jobs) ? jobs : jobs.jobs || [];
  const done = new Set(), failed = new Set(), running = new Set();
  for (const job of list) {
    const index = job.request?.clip_index;
    if (job.status === "succeeded") done.add(index);
    else if (job.status === "failed") failed.add(index);
    else if (["queued", "running"].includes(job.status)) running.add(index);
  }
  for (const index of done) { failed.delete(index); running.delete(index); }
  return {done: done.size, failed: failed.size, shots: {done, failed, running}};
}
