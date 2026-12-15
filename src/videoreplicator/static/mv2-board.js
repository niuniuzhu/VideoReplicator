import {$, esc, shotNumber, time} from "./ui.js";
import {api, post} from "./http.js";
import {action, icon, names, source} from "./app.js";
import {cutName, img, link, selectedImageCaption} from "./mv2-forms.js";

const maxShot = board => board.max_shot ? " · 单镜 ≤ " + board.max_shot + " 秒" : "";
import {displayBoard, mvElement} from "./mv-results.js";
import {createMVTasks} from "./mv-tasks.js";
import {openBatch} from "./mv-batch.js";
import {exportRange} from "./mv2-range-export.js";
import {mountMaterials} from "./mv2-materials.js";
import {mountShotTransport} from "./mv2-transport.js";
import {mountShotMarks} from "./mv2-shoot-marks.js";
import {mountCompare} from "./mv2-compare.js";
import {mountMusic} from "./mv2-music.js";
import {mountVersionMenu} from "./mv2-version-menu.js";
import {mountDelivery} from "./mv2-delivery.js";
import {mountProgram} from "./mv2-program.js";
import {mountTakeStrips} from "./mv2-takes.js";

let videoOwner = null;
const videoTasks = createMVTasks(() => videoOwner, async () => {});
const result = mvElement("result");
const originalParent = result.parentElement;
const videoHost = document.getElementById("mv2-video-workspace");

let mounted;
function removeMaterials() {
  mounted?.abort();
  mounted = null;
  const desk = result.querySelector(".mv-desk");
  desk?.querySelector(":scope > .studio-bin")?.remove();
  desk?.querySelector(":scope > .studio-material")?.remove();
  desk?.querySelector(":scope > .studio-delivery-panel")?.remove();
  desk?.querySelector(":scope > .studio-program")?.remove();
  if (desk) delete desk.dataset.material;
}

export function leaveBoard() {
  videoHost.removeAttribute("data-review");
  removeMaterials();
  if (!videoOwner) return;
  videoTasks.reset();
  videoOwner = null;
  result.querySelectorAll("video,audio").forEach(media => media.pause());
  result.hidden = videoHost.hidden = true;
  originalParent.append(result);
}

export async function showSharedImage(v, number, container, {post, current}){
  const record=await post("boards/"+v+"/workspace",{});
  if(!current())return;
  container.innerHTML=`<h3>本分镜共用图</h3><figure><img class="studio-shared-preview" alt="当前共用图"></figure>`;
  container.querySelector("img").src=record.snapshot.images[number-1].url;
}
async function showBoardReference(view, board, v, number, page) {
  const {url, go, current} = page;
  const ref = board.refs[number - 1];
  const prev = number > 1 ? number - 1 : 0;
  const next = number < board.refs.length ? number + 1 : 0;
  const pager = board.refs.length > 1 ? `<nav class="v2-ref-pager" aria-label="切换参考图">
    <button type="button" class="icon-button" data-ref-prev ${prev ? 'title="上一张（←）" aria-label="上一张"' : 'title="已是第一张" aria-label="上一张" disabled'}><svg aria-hidden="true"><use href="#i-prev"/></svg></button>
    <span class="v2-ref-counter">${number} / ${board.refs.length}</span>
    <button type="button" class="icon-button" data-ref-next ${next ? 'title="下一张（→）" aria-label="下一张"' : 'title="已是最后一张" aria-label="下一张" disabled'}><svg aria-hidden="true"><use href="#i-next"/></svg></button>
  </nav>` : "";
  const uses=board.clips.flatMap((clip,i)=>clip.picture===number?[link(url("board/"+v+"/"+(i+1)),"镜 "+shotNumber(i)+" · "+time(clip.start))]:[]);
  view.innerHTML=`<div class="v2-ref-nav">${link(url("board/"+v),"‹ 返回拍摄")}${pager}</div><header class="v2-ref-heading"><h2>${esc(ref.name)}</h2></header><p>本分镜生成时使用的参考图 · 槽位 ${ref.number}</p><figure>${img(ref.asset)}<figcaption>${selectedImageCaption(ref)}</figcaption></figure><h3>引用镜头</h3><div class="v2-tools">${uses.join("")||"没有镜头用到这张图"}</div>`;
  if (board.refs.length > 1) {
    if (prev) view.querySelectorAll("[data-ref-prev]").forEach(btn => btn.onclick = () => go("board/"+v+"/ref/"+prev));
    if (next) view.querySelectorAll("[data-ref-next]").forEach(btn => btn.onclick = () => go("board/"+v+"/ref/"+next));
    const onKey = event => {
      if (!view.isConnected || !current()) { document.removeEventListener("keydown", onKey); return; }
      if (event.ctrlKey || event.metaKey || event.altKey || document.querySelector("dialog[open]")) return;
      if (event.target.closest?.("input, textarea, select, [contenteditable]")) return;
      if (event.key === "ArrowLeft" && prev) { event.preventDefault(); go("board/"+v+"/ref/"+prev); }
      else if (event.key === "ArrowRight" && next) { event.preventDefault(); go("board/"+v+"/ref/"+next); }
    };
    document.addEventListener("keydown", onKey);
  }
  const panel=document.createElement("section");
  view.querySelector("header").after(panel);
  await showSharedImage(v, number, panel, page);
}

function bindBoardHeader(view, p, board, v, step, page) {
  const {url, go} = page;
  view.innerHTML=`<header class="v2-tools v2-board-head">
    <button type="button" class="secondary" data-batch disabled>批量生成视频</button>
    <details class="studio-board-options"><summary>分镜设置</summary><div class="v2-tools">
    <span class="muted">${board.strategy==="classic"?"按剧本直出"+maxShot(board):board.sections?"按剧本规划切镜"+maxShot(board):"先规划切镜"}</span>
    <details class="v2-source"><summary>本版来源 · 剧本第 ${board.script} 稿</summary><p class="v2-prose">${esc(p.scripts[board.script-1].text)}</p>
    ${board.requirements?`<p>补充分镜要求 · ${esc(board.requirements)}</p>`:""}${board.listening?`<details><summary>生成时的听感</summary><p class="v2-prose">${esc(board.listening)}</p></details>`:""}
    <div class="v2-grid">${board.refs.map((r,j)=>`<figure><a href="${url("board/"+v+"/ref/"+(j+1))}">${img(r.asset)}</a><figcaption>参考图 ${j+1} · ${esc(r.name)}</figcaption></figure>`).join("")}</div></details></div></details></header>
    <p role="status">正在读取分镜工作区…</p>`;
  const head=view.querySelector(".v2-board-head");
  // 成片 changes no shot: generation, batch and its queue belong to 拍摄.
  if(step==="review")head.replaceChildren();
  else head.querySelector(".studio-board-options").remove();
  // The shooting tools sit in the step head, before its next step.
  if(page.stepActions){
    page.stepActions.prepend(...head.children);
    head.remove();
  }
  return page.stepActions || view;

}

// While shots are missing, generating stays the primary action; 下一步：成片 turns
// primary once every shot has footage.
function emphasizeNext(desk, actions, signal) {
  const next = actions?.querySelector(".studio-step-next");
  const output = desk.querySelector("#mv-output");
  if (!next || !output) return;
  const paint = () => {
    const cards = output.querySelectorAll(":scope > article");
    const done = cards.length && [...cards].every(card => card.dataset.hasVideo === "true");
    next.classList.toggle("primary", !!done);
    next.classList.toggle("secondary", !done);
  };
  const observer = new MutationObserver(paint);
  observer.observe(output, {subtree: true, attributes: true, attributeFilter: ["data-has-video"]});
  signal.addEventListener("abort", () => observer.disconnect());
  paint();
}

export async function renderBoard(view, p, page, {step, v, ver, referenceNumber, initialShot,
  queueRequested, showQueue, onSelect}) {
  const {url, current, go, post, reload} = page;
  videoHost.toggleAttribute("data-review", step === "review");
  const board = p.boards[v - 1];
  // A storyboard number that no longer exists falls back to the shooting entry.
  if (!board) return go(step);
  if (board.refs[referenceNumber - 1]) {
    return showBoardReference(view, board, v, referenceNumber, page);
  }
  const tools=bindBoardHeader(view, p, board, v, step, page);
  const status=view.querySelector(":scope > p[role=status]");
  try {
    const record=await post("boards/"+v+"/workspace",{});
    if(!current())return;
    videoOwner=record.id;
    videoHost.append(result);
    videoHost.hidden=result.hidden=false;
    videoTasks.reset();
    removeMaterials();
    let materials, materialApi, shotBar, delivery, program, music, shot = initialShot ?? 0;
    // The shot desk names other shot lists (frame sources) the way the director desk does.
    const cutNames=Object.fromEntries(p.boards.map((_,i)=>[i+1,cutName(p,i+1,v)]));
    displayBoard({...record.snapshot,script_version:board.script,record_id:record.id,number:v,cut_names:cutNames}, {
      tasks:videoTasks,syncImages:()=>{}, projectTitle:p.name,
      onVersionMissing:()=>go("board"),
      initialShot,
      studio:{
        isCurrent: current, review:step==="review", refs:board.refs,
        shotUrl:i=>url("board/"+v+"/"+(i+1)),
        refUrl:n=>url("board/"+v+"/ref/"+n),
        lyrics:p.lyric_ranges || [],
        songUrl:p.song ? "/api/mv2/projects/"+p.id+"/audio" : "",
        duration:p.song?.duration || 0,
        onSelect: i => { shot = i; materials?.shot(i); shotBar?.shot(i); onSelect(v, i); },
        // 拍摄 owns its playhead; 成片 leaves seeking to the song (see mv2-program.js).
        seek: step==="review" ? null : (t, index) => shotBar?.seek(t, index),
        scrub: step==="review" ? null : (t, phase) => shotBar?.scrub(t, phase),
        markRange: step==="review" ? null : (from, to, kind) => shotBar?.markRange(from, to, kind),
        range: () => shotBar?.range() || null,
        time: () => shotBar?.time() ?? 0,
        // 吸附 on: selection edges snap to every landmark, the playhead to cuts only.
        snap: (t, cutsOnly) => shotBar?.snapping() !== false && music?.snap(t, cutsOnly) || null,
        connect: api => { materialApi = api; materials?.connect(api); },
        onSnapshot: snapshot => { materials?.snapshot(snapshot); delivery?.snapshot(snapshot); program?.snapshot(snapshot); }
      }
    });
    mounted=new AbortController();
    const desk=result.querySelector(".mv-desk");
    const total=Math.max(p.song?.duration || 0, record.snapshot.clips.at(-1)?.end || 0);
    music=mountMusic(desk, {songUrl:p.song ? "/api/mv2/projects/"+p.id+"/audio" : "", total, lyrics:p.lyric_ranges || [],
      cuts:record.snapshot.clips.slice(0, -1).map(clip => clip.end),
      listening:record.snapshot.music_listening?.text || record.snapshot.listening || "", song:p.song_structure}, mounted.signal);
    if(step==="review"){
      delivery=mountDelivery(desk, p, v, record.snapshot, page, mounted.signal, () => program?.refresh());
      program=mountProgram(desk, {clips:record.snapshot.clips, total:Math.max(p.song?.duration || 0, record.snapshot.clips.at(-1)?.end || 0),
        hasSong:!!p.song, initialShot, onShot:i => onSelect(v, i), lyrics:p.lyric_ranges || []}, delivery, mounted.signal);
    }else{
      materials=mountMaterials(desk, p, board, v, record.snapshot, page, mounted.signal);
      materials.shot(shot);
      if(materialApi)materials.connect(materialApi);
      shotBar=mountShotTransport(desk, record.snapshot.clips, mounted.signal,
        {total:Math.max(p.song?.duration || 0, record.snapshot.clips.at(-1)?.end || 0),
          // The selection's actions: export exactly that stretch; reshoot its shots in the batch dialog.
          onExport:(range, progress)=>exportRange(desk, {clips:record.snapshot.clips, images:record.snapshot.images, name:p.name}, range, progress),
          onReshoot:(range, shots)=>openBatch(record.id, v, record.snapshot.clips, tools.querySelector("[data-batch]") || document.body,
            data=>showQueue(v,data), {only:new Set(shots)})});
      shotBar.shot(shot);
      mountTakeStrips(desk, {recordId:record.id, clips:record.snapshot.clips, images:record.snapshot.images}, mounted.signal);
      mountShotMarks(desk, record.snapshot.clips, mounted.signal);
      mountCompare(desk, record.snapshot.clips, mounted.signal);
      mountVersionMenu(desk, {recordId:record.id}, mounted.signal);
      emphasizeNext(desk, page.stepActions, mounted.signal);
    }
    const batch=tools.querySelector("[data-batch]");
    if(batch){
      batch.disabled=false;
      batch.onclick=()=>openBatch(record.id,v,record.snapshot.clips,batch,data=>showQueue(v,data));
      if(queueRequested)batch.click();
    }
    status.remove();
  } catch(error) {
    if(!current())return;
    leaveBoard();
    status.textContent=error.message+" ";
    const retry=document.createElement("button");
    retry.className="secondary";retry.textContent="重试";retry.onclick=()=>reload();
    status.append(retry);
  }
}
