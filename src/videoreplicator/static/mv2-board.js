import {img, link, options, selectedImageCaption, versionSelect} from "./mv2-forms.js";
import {makeBoardForm, openBoardDrawer} from "./mv2-board-form.js";
import {displayBoard, mvElement} from "./mv-results.js";
import {createMVTasks} from "./mv-tasks.js";
import {openBatch} from "./mv-batch.js";
import {mountMaterials} from "./mv2-materials.js";
import {mountShotTransport} from "./mv2-transport.js";
import {mountDelivery} from "./mv2-delivery.js";

let videoOwner = null;
const videoTasks = createMVTasks(() => videoOwner, async () => {});
const result = mvElement("result");
const originalParent = result.parentElement;
const videoHost = document.getElementById("mv2-video-workspace");

let mounted;
function removeMaterials() {
  mounted?.abort();
  mounted = null;
  result.querySelectorAll(".studio-shotbar").forEach(bar => bar.remove());
  const desk = result.querySelector(".mv-desk");
  desk?.querySelector(":scope > .studio-bin")?.remove();
  desk?.querySelector(":scope > .studio-material")?.remove();
  desk?.querySelector(":scope > .studio-delivery-panel")?.remove();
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
  container.innerHTML=`<h3>分镜 V${v} 共用图</h3><figure><img class="studio-shared-preview" alt="当前共用图"></figure>`;
  container.querySelector("img").src=record.snapshot.images[number-1].url;
}
async function showBoardReference(view, board, v, number, page) {
  const {url} = page;
  const ref = board.refs[number - 1];
  const uses=board.clips.flatMap((clip,i)=>clip.picture===number?[link(url("board/"+v+"/"+(i+1)),"镜头 "+(i+1)+" · "+time(clip.start))]:[]);
  view.innerHTML=`<header class="v2-ref-heading"><h2>${esc(ref.name)}</h2>${link(url("board/"+v),"返回分镜 V"+v)}</header><p>分镜 V${v} · 生成时使用的参考图 · 槽位 ${ref.number}</p><figure>${img(ref.asset)}<figcaption>${selectedImageCaption(ref)}</figcaption></figure><h3>引用镜头</h3><div class="v2-tools">${uses.join("")||"本版没有镜头引用"}</div>`;
  const panel=document.createElement("section");
  view.querySelector("header").after(panel);
  await showSharedImage(v, number, panel, page);
}

function bindBoardHeader(view, p, board, v, step, page, queueShelf, transport) {
  const {url, go} = page;
  view.innerHTML=`<header class="v2-tools v2-board-head">${step==="review"?"<h2>审片</h2>":""}${versionSelect("当前分镜",p.boards,v)}<span class="muted">来源剧本 V${board.script}</span>
    <button type="button" class="secondary" data-board-drawer aria-haspopup="dialog">生成新版分镜</button>
    <span class="v2-tools" data-board-status role="status" hidden></span>
    <button type="button" class="secondary" data-batch disabled>批量生成视频</button>
    <details class="studio-board-options"><summary>分镜设置</summary><div class="v2-tools">
    <span class="muted">${board.strategy==="classic"?`按剧本直出 · 单镜 ≤ ${board.max_shot} 秒`:board.sections?`按剧本规划切镜 · 单镜 ≤ ${board.max_shot} 秒`:"先规划切镜"}</span>
    <details class="v2-source"><summary>本版来源 · 剧本 V${board.script}</summary><p class="v2-prose">${esc(p.scripts[board.script-1].text)}</p>
    ${board.requirements?`<p>补充分镜要求 · ${esc(board.requirements)}</p>`:""}${board.listening?`<details><summary>生成时的听感</summary><p class="v2-prose">${esc(board.listening)}</p></details>`:""}
    <div class="v2-grid">${board.refs.map((r,j)=>`<figure><a href="${url("board/"+v+"/ref/"+(j+1))}">${img(r.asset)}</a><figcaption>参考图 ${j+1} · ${esc(r.name)}</figcaption></figure>`).join("")}</div></details></div></details></header>
    <p role="status">正在读取分镜工作区…</p>`;
  const head=view.querySelector(".v2-board-head");
  if(step==="review"){
    const settings=head.querySelector(".studio-board-options");
    settings.querySelector("summary").textContent="制作设置";
    settings.querySelector(".v2-tools").prepend(head.querySelector("[data-board-drawer]"),head.querySelector("[data-batch]"));
    settings.append(queueShelf);
  }
  const trigger=head.querySelector("[data-board-drawer]");
  const message=head.querySelector("[data-board-status]");
  trigger.onclick = () => openBoardDrawer(view, p, page, board, v, trigger, updated => {
    const number = updated.boards.length;
    p.updated = updated.updated;
    head.querySelector("select").innerHTML = options(updated.boards, v);
    message.innerHTML = `分镜 V${number} 已生成 ${link(url(step + "/" + number), "查看 V" + number)}`;
    message.hidden = false;
  });
  view.querySelector("select").onchange=e=>go(step+"/"+e.target.value);
}

export async function renderBoard(view, p, page, {step, v, ver, referenceNumber, initialShot,
  queueRequested, queueShelf, showQueue, transport, onSelect}) {
  const {url, current, go, post, reload} = page;
  videoHost.toggleAttribute("data-review", step === "review");
  const board = p.boards[v - 1];
  if (!board) {
    view.innerHTML="<h2>准备分镜</h2>";
    if(step==="review"){view.innerHTML="<h2>审片</h2><p>建立分镜并生成视频后，即可选版、连看和下载。</p>"+link(url("board"),"前往拍摄");return;}
    if(!ver){view.innerHTML+='<p class="muted">生成分镜需要剧本。</p>'+link(url("script"),"前往剧本");return;}
    view.querySelector("h2").insertAdjacentHTML("afterend",`<p class="board-audio-summary">${esc(p.song.name)} · ${time(p.song.duration)}${p.listening?" · 已带入听感":""}</p>`);
    view.append(makeBoardForm(p, page, {sourceScript:ver, onSaved:updated => go("board/" + updated.boards.length)}));
    return;
  }
  if (board.refs[referenceNumber - 1]) {
    return showBoardReference(view, board, v, referenceNumber, page);
  }
  bindBoardHeader(view, p, board, v, step, page, queueShelf, transport);
  const status=view.querySelector(":scope > p[role=status]");
  try {
    const record=await post("boards/"+v+"/workspace",{});
    if(!current())return;
    videoOwner=record.id;
    videoHost.append(result);
    videoHost.hidden=result.hidden=false;
    videoTasks.reset();
    removeMaterials();
    let materials, materialApi, shotBar, delivery, shot = initialShot ?? 0;
    displayBoard({...record.snapshot,script_version:board.script,record_id:record.id,number:v}, {
      tasks:videoTasks,currentOwner:()=>videoOwner,nameBusy:()=>false,
      refreshRecords:async()=>{},syncImages:()=>{}, projectTitle:p.name,
      onVersionMissing:()=>go("board/new"),
      initialShot,
      studio:{
        isCurrent: current, review:step==="review", refs:board.refs,
        shotUrl:i=>url("board/"+v+"/"+(i+1)),
        refUrl:n=>url("board/"+v+"/ref/"+n),
        scriptUrl:url("script?v="+board.script),
        lyrics:p.lyric_ranges || [],
        songUrl:p.song ? "/api/mv2/projects/"+p.id+"/audio" : "",
        duration:p.song?.duration || 0,
        onSelect: i => { shot = i; materials?.shot(i); shotBar?.shot(i); onSelect(v, i); },
        connect: api => { materialApi = api; materials?.connect(api); },
        onSnapshot: snapshot => { materials?.snapshot(snapshot); delivery?.snapshot(snapshot); }
      }
    });
    mounted=new AbortController();
    if(step==="review")delivery=mountDelivery(result.querySelector(".mv-desk"), p, v, record.snapshot, page, mounted.signal);
    else{
      materials=mountMaterials(result.querySelector(".mv-desk"), p, board, v, record.snapshot, page, mounted.signal);
      materials.shot(shot);
      if(materialApi)materials.connect(materialApi);
      shotBar=mountShotTransport(result.querySelector(".mv-desk"), record.snapshot.clips, mounted.signal);
      shotBar.shot(shot);
    }
    const batch=view.querySelector("[data-batch]");
    batch.disabled=false;
    batch.onclick=()=>openBatch(record.id,v,batch,data=>showQueue(v,data));
    if(queueRequested)batch.click();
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
