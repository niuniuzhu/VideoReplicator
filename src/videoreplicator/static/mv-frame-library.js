import {shotNumber} from "./ui.js";
import {api} from "./http.js";
import {choose} from "./app.js";
export const frameLabels = {first_frame:"首帧", last_frame:"尾帧"};

export function frameThumbnail(base, jobId, edge) {
  const img = new Image();
  img.alt = "";
  img.loading = "lazy";
  img.src = "/api" + base + "/" + encodeURIComponent(jobId) + "/" + edge;
  return img;
}

function frameButton(base, job, edge, take, choose, board) {
  const img = frameThumbnail(base, job.id, edge);
  const pick = document.createElement("button");
  pick.type = "button"; pick.className = "secondary";
  const caption = document.createElement("span");
  caption.textContent = "读取"+frameLabels[edge]+"…";
  pick.disabled = true;
  img.onload = () => { pick.disabled = false; caption.textContent = "取"+frameLabels[edge]; };
  img.onerror = () => { pick.disabled = false; caption.textContent = "重试读取"+frameLabels[edge]; };
  pick.append(img,caption);
  pick.onclick = () => {
    if (!img.naturalWidth) {
      pick.disabled = true; caption.textContent = "读取"+frameLabels[edge]+"…"; img.src = img.src; return;
    }
    choose({job_id:job.id,edge}, img,`镜 ${shotNumber(job.clip_index)} · ${take} · ${frameLabels[edge]}（${board.cut_names?.[job.version] || "分镜 " + job.version}）`);
  };
  return pick;
}

function takeRow(base, board, job, number, choose) {
  const row = document.createElement("div");
  row.className = "mv-frame-pair";
  const take = "成片 V" + number;
  const adopted = job.version===board.number && board.clips[job.clip_index]?.selected_video===job.id;
  const title = document.createElement("strong");
  title.textContent = take + (adopted ? " · 已选用" : "");
  row.append(title);
  for (const edge of Object.keys(frameLabels)) row.append(frameButton(base, job, edge, take, choose, board));
  return row;
}

function plannedFrameButton(shot, frame, tag, choose) {
  const pick = document.createElement("button");
  pick.type = "button";
  pick.className = "secondary";
  const img = new Image();
  img.alt = "";
  img.loading = "lazy";
  img.src = frame.url;
  const caption = document.createElement("span");
  caption.textContent = `镜 ${shotNumber(shot)}${tag}`;
  pick.append(img, caption);
  pick.onclick = () => {
    const name = `镜 ${shotNumber(shot)} · 分镜首帧`;
    choose({name, url:frame.url, planned:true}, img, name);
  };
  return pick;
}

function renderGroups(groups, feedback, sources, version, {base, board, index, role, neighbor, choose}) {
  groups.replaceChildren();
  const byShot = new Map();
  for (const job of sources.filter(j => j.version === version)) {
    if (!byShot.has(job.clip_index)) byShot.set(job.clip_index,[]);
    byShot.get(job.clip_index).push(job);
  }
  const adjacent = version === board.number ? neighbor : -1;
  const plannedShots = version === board.number
    ? board.clips
        .map((clip, i) => (clip.first_frame?.planned && clip.first_frame?.url ? [i, clip.first_frame] : null))
        .filter(Boolean)
        .sort(([a], [b]) => Number(b === adjacent) - Number(a === adjacent) || Number(b === index) - Number(a === index) || a - b)
    : [];
  const order = [...byShot.keys()].sort((a,b) => Number(b===adjacent)-Number(a===adjacent) || a-b);
  feedback.textContent = "";
  if (plannedShots.length) {
    const group = document.createElement("details");
    group.className = "mv-planned-group";
    group.open = true;
    const summary = document.createElement("summary");
    summary.textContent = `分镜首帧（${plannedShots.length} 张）`;
    const grid = document.createElement("div");
    grid.className = "mv-planned-grid";
    for (const [shot, frame] of plannedShots) {
      const tag = shot === adjacent ? (role === "first_frame" ? " · 上一镜" : " · 下一镜")
        : shot === index ? " · 本镜" : "";
      grid.append(plannedFrameButton(shot, frame, tag, choose));
    }
    group.append(summary, grid);
    groups.append(group);
  }
  if (!order.length) {
    const emptyNote = document.createElement("p");
    emptyNote.className = "mv-picker-empty";
    emptyNote.textContent = plannedShots.length ? "此版本暂无成片，可先选用上方分镜首帧" : "此版本暂无成片";
    groups.append(emptyNote);
    return;
  }
  for (const shot of order) {
    const group = document.createElement("details");
    const summary = document.createElement("summary");
    const takes = byShot.get(shot);
    summary.textContent = "镜 " + shotNumber(shot) + (shot===adjacent ? (role === "first_frame" ? " · 上一镜" : " · 下一镜") : "");
    group.append(summary);
    group.open = !plannedShots.length && shot === order[0];
    takes.forEach((job,i) => group.append(takeRow(base, board, job, takes.length-i, choose)));
    groups.append(group);
  }
}

export async function openFrameLibrary(library, {board, base, index, role, neighbor, select}) {
  const dialog = library.closest("dialog");
  const scroll = window.scrollY;
  const body = dialog.querySelector(".mv-regenerate-body");
  const bodyScroll = body.scrollTop;
  const page = document.createElement("section");
  page.className = "mv-frame-picker";
  page.innerHTML = `<header><button type="button" class="secondary" data-back>返回</button>
    <strong>为镜 ${shotNumber(index)} 选择${frameLabels[role]}</strong></header>
    <div class="mv-picker-list"><label>取自<select></select></label>
    <p role="status">读取成片中…</p><div data-groups></div></div>`;
  dialog.append(page);
  dialog.classList.add("picking-frame");
  const back = page.querySelector("[data-back]");
  const leave = () => {
    dialog.classList.remove("picking-frame");
    dialog.removeEventListener("close",leave);
    dialog.removeEventListener("keydown",escape);
    page.remove();
    if (dialog.open) {
      body.scrollTop = bodyScroll;
      library.focus({preventScroll:true});
      window.scrollTo({top:scroll,behavior:"instant"});
    }
  };
  const escape = event => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); leave(); }
  };
  back.onclick = leave;
  dialog.addEventListener("keydown",escape);
  dialog.addEventListener("close",leave);
  back.focus();
  const versions = page.querySelector("select");
  const feedback = page.querySelector("[role=status]");
  const groups = page.querySelector("[data-groups]");
  let sources = [];
  function choose(frame, img, caption) {
    select(frame, img, caption);
    leave();
  }
  function render() {
    renderGroups(groups, feedback, sources, Number(versions.value), {base, board, index, role, neighbor, choose});
  }
  versions.onchange = render;
  async function load() {
    feedback.textContent = "读取成片中…";
    try {
      sources = await api(base);
      if (!page.isConnected) return;
      const numbers = [...new Set([board.number,...sources.map(job => job.version)])].sort((a,b) => b-a);
      versions.replaceChildren(...numbers.map(n => new Option(board.cut_names?.[n] || "分镜 " + n, n)));
      versions.value = sources.find(job => job.version === board.number)?.version ?? sources[0]?.version ?? board.number;
      versions.parentElement.hidden = numbers.length === 1;
      render();
    } catch (error) {
      if (!page.isConnected) return;
      feedback.textContent = error.message;
      const retry = document.createElement("button");
      retry.type = "button"; retry.className = "secondary"; retry.textContent = "重试"; retry.onclick = load; feedback.append(retry);
    }
  }
  await load();
}
