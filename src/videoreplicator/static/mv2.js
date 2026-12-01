import {renderLyrics} from "./mv2-lyrics.js";
import {bind, link, submit} from "./mv2-forms.js";
import {missingReferenceIndices, renderScript, scriptSlots} from "./mv2-script.js";
import {mountWave} from "./mv2-wave.js";
import {leaveBoard, renderBoard, showSharedImage} from "./mv2-board.js";
import {renderReferences} from "./mv2-refs.js";
import {mountQueues} from "./mv2-queues.js";

const root = document.querySelector("#mv2-content");
const transport = document.querySelector("#studio-track");
const track = transport.querySelector("audio");
const playButton = transport.querySelector("[data-track-play]");
const seekBar = transport.querySelector("[data-track-seek]");
const clock = seconds => {
  const s = Math.max(0, seconds || 0);
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(Math.floor(s % 60)).padStart(2, "0");
};
// The project transport drives every time-linked view (waveform, lyrics, cues).
function syncTransport() {
  const duration = Number.isFinite(track.duration) ? track.duration : 0;
  seekBar.max = String(duration);
  if (!seekBar.matches(":active")) seekBar.value = String(track.currentTime || 0);
  transport.querySelector("[data-track-now]").textContent = clock(track.currentTime);
  transport.querySelector("[data-track-total]").textContent = clock(duration);
  const playing = !track.paused;
  playButton.querySelector("use").setAttribute("href", playing ? "#i-pause" : "#i-play");
  playButton.setAttribute("aria-label", playing ? "暂停原曲" : "播放原曲");
  document.dispatchEvent(new CustomEvent("studio-track-time", {detail: {time: track.currentTime || 0, duration}}));
}
for (const name of ["timeupdate", "durationchange", "play", "pause", "seeked", "emptied"]) track.addEventListener(name, syncTransport);
playButton.onclick = () => { if (track.paused) track.play().catch(() => {}); else track.pause(); };
seekBar.oninput = () => { track.currentTime = Number(seekBar.value); };
// The shooting timeline asks the project transport to move; it never owns audio itself.
document.addEventListener("studio-seek", event => {
  if (transport.hidden) return;
  track.currentTime = event.detail.time;
  if (event.detail.play) track.play().catch(() => {});
});
let generation = 0;
let queues;

// A reference request outlives the script tab that started it.
const referenceStates = new Map();
let receiveReferences;
function referenceProgress(id, version, number, name, message, project) {
  const key = [id, version, number].join("/");
  if (message) referenceStates.set(key, {name, message});
  else referenceStates.delete(key);
  receiveReferences?.(id, version, project);
}

function leaveProjectPage() {
  generation++;
  receiveReferences = undefined;
  queues?.stop();
  queues = null;
  leaveBoard();
}

document.addEventListener("play", event => {
  if (transport.hidden) return;
  if (event.target !== track && event.target instanceof HTMLMediaElement) track.pause();
  if (event.target === track) document.querySelectorAll("#mv2-video-workspace video").forEach(video=>video.pause());
}, true);
document.addEventListener("mv2-leave-workspace", () => {
  if (!location.hash.startsWith("#mv-studio/"+transport.dataset.project+"/")) {
    track.pause();
    transport.hidden = true;
  }
  leaveProjectPage();
});
const steps = {audio:"听歌", script:"剧本", refs:"用图", board:"拍摄", review:"审片"};
async function api(path,body,method = body === undefined ? "GET" : "POST") {
  const response = await fetch("/api/mv2/" + path, method === "GET" ? {} : {
    method, headers:{"Content-Type":"application/json","X-VideoReplicator":"1"}, body:JSON.stringify(body)
  });
  if (!response.ok) {
    const error = await response.json().catch(()=>({}));
    throw Error(typeof error.detail === "string" ? error.detail : "请求失败，请检查输入并重试");
  }
  return response.json();
}
function stageProgress(stage) {
  if (stage.includes("分镜")) return 3;
  if (stage.includes("剧本") && !stage.includes("待写")) return 2;
  if (stage.includes("待写")) return 1;
  return 0;
}
async function showProjectList(current) {
  const rows=await api("projects");
  if (!current()) return;
  const createForm = `<form id="create"><label>项目名称<input required name="name" maxlength="255"></label>${submit("创建项目")}</form>`;
  const labels = Object.values(steps);
  root.innerHTML=`<header class="studio-page-head"><h1>MV 导演台</h1><span class="muted">${rows.length} 个项目</span>${rows.length?`<button class="primary" id="new-project" aria-expanded="false"><svg aria-hidden="true"><use href="#i-plus"/></svg>新建项目</button>`:""}</header><div id="project-form" class="studio-create" ${rows.length?"hidden":""}>${createForm}</div>
  ${rows.length?`<div class="studio-list-head" aria-hidden="true"><span>项目</span><span>进度</span><span>更新</span><span></span><span></span></div>`:""}<div class="v2-list">${rows.map(p=>{
    const resume=localStorage.getItem("mv2-step-"+p.id)||(p.stage.includes("分镜")?"board":p.stage.includes("剧本")?"script":"audio");
    const [last,version,shot]=resume.split("?")[0].split("/");
    const position=[steps[last],["board","review"].includes(last) && Number(version) && "分镜 V"+version,Number(shot) && "镜 "+shot].filter(Boolean).join(" · ");
    const progress=stageProgress(p.stage);
    return `<article><a href="#mv-studio/${esc(p.id)}/${esc(resume)}"><span class="studio-list-name"><strong>${esc(p.name)}</strong><span>${esc(p.stage)}</span></span><span class="studio-progress" title="${esc(labels.slice(0,progress).join(" · ")||"尚未开始")}">${labels.map((label,i)=>`<i class="${i<progress?"done":i===progress?"current":""}"></i>`).join("")}</span><time>${esc(new Date(p.updated).toLocaleString("zh-CN",{hour12:false}))}</time><span class="studio-resume">继续${esc(position)} ›</span></a><button type="button" class="icon-button danger" data-delete-project="${esc(p.id)}" aria-label="删除项目 ${esc(p.name)}" title="删除项目"><svg aria-hidden="true"><use href="#i-trash"/></svg></button></article>`;
  }).join("")||'<p class="muted studio-empty">还没有 MV 项目。先创建一个项目，再上传歌曲开始。</p>'}</div>`;
  const toggle=root.querySelector("#new-project");
  if(toggle)toggle.onclick=()=>{const panel=root.querySelector("#project-form");panel.hidden=!panel.hidden;toggle.setAttribute("aria-expanded",String(!panel.hidden));if(!panel.hidden)panel.querySelector("input").focus();};
  bind("create",async f=>{const p=await api("projects",{name:f.get("name")});if(current())location.hash="mv-studio/"+p.id+"/audio";});
  root.querySelector(".v2-list").onclick=event=>{
    const button=event.target.closest("[data-delete-project]");
    const p=button && rows.find(row=>row.id===button.dataset.deleteProject);
    if(!p)return;
    confirmDelete("删除 MV 项目",`删除「${p.name}」及其歌曲、听感、剧本、参考图槽位、分镜版本、批量计划和已生成的成片？资产库里的图片会保留。此操作不可撤销。`,async()=>{
      const result=await api("projects/"+p.id,undefined,"DELETE");
      try{localStorage.removeItem("mv2-step-"+p.id);}catch{}
      if(current())await showProjectList(current);
      return {...result,message:"已删除项目「"+p.name+"」。"};
    });
  };
}
// Top-level listening cues ("00:00–00:14｜…") become waveform sections.
function listeningSections(listening, duration) {
  const sections=[];
  for (const line of (listening || "").split(/\r?\n/)) {
    const m=line.match(/^(\d{1,2}):(\d{2})\s*[–—−-]\s*(\d{1,2}):(\d{2})\s*[｜|]/);
    if (m) sections.push({start:+m[1]*60 + +m[2], end:Math.min(duration || Infinity, +m[3]*60 + +m[4])});
  }
  return sections;
}
function followTrack(view, update) {
  const listener = event => {
    if (!view.isConnected) { document.removeEventListener("studio-track-time", listener); return; }
    update(event.detail.time);
  };
  document.addEventListener("studio-track-time", listener);
  update(track.currentTime || 0);
}
function showAudio(view, p, {post, go, readProject, current}) {
  const timeLinks = text => esc(text).replace(/\b(\d{1,2}):(\d{2})\b(?:\s*[–—−-]\s*\d{1,2}:\d{2}\b)?/g,(label,m,s)=>`<button type="button" class="text-button" data-time="${+m*60 + +s}" aria-label="从 ${m} 分 ${s} 秒播放">${label}</button>`);
  function renderListening(listening){
    const paragraphs=listening.trim().split(/\n\s*\n/).map(block=>{
      const rows=block.split(/\r?\n/).map(line=>{
        const parts=line.match(/^\s*((?:约\s*)?\d{1,2}:\d{2}(?:\s*[–—−-]\s*\d{1,2}:\d{2})?)\s*[｜|]\s*(.*)$/);
        return parts?`<div class="v2-cue${/^\s/.test(line)?" is-sub":""}"><span class="v2-cue-time">${timeLinks(parts[1])}</span><p>${timeLinks(parts[2])}</p></div>`:`<p>${timeLinks(line)}</p>`;
      });
      return `<div class="v2-listening-block">${rows.join("")}</div>`;
    });
    return `<section class="v2-listening"><h3>全曲听感</h3>${paragraphs.join("")}</section>`;
  }
  function highlightLyrics(time){
    const stamps=[...view.querySelectorAll(".v2-lyrics [data-time]")];
    stamps.forEach((stamp,i)=>{
      const next=stamps[i+1] ? Number(stamps[i+1].dataset.time) : Infinity;
      stamp.closest(".v2-cue").classList.toggle("is-current", time>=Number(stamp.dataset.time) && time<next);
    });
  }
  function renderResults(project){
    const results=view.querySelector(".v2-audio-results");
    const aside=view.querySelector(".studio-audio-aside");
    if(project.listening && !aside.querySelector(".v2-listening")){
      aside.insertAdjacentHTML("beforeend",renderListening(project.listening));
      aside.hidden=false;
      wave?.setSections(listeningSections(project.listening, p.song.duration));
    }
    if(!Object.hasOwn(project,"lyrics") || results.querySelector(".v2-lyrics"))return;
    renderLyrics(results, project, post);
    highlightLyrics(track.currentTime || 0);
  }
  let wave;
  if(p.song){
    const needsLyrics=p.lyrics_ready===false;
    const label=p.listening?"识别歌词":needsLyrics?"生成听感与歌词":"生成听感分析";
    const pending=!p.listening || needsLyrics;
    view.innerHTML=`<div class="studio-audio"><section class="studio-audio-main" aria-label="歌曲">
      <div class="studio-audio-hero"><div class="studio-song-row"><div><h2>${esc(p.song.name)}</h2><span class="muted">${time(p.song.duration)}${p.listening?" · 听感已分析":""}${Object.hasOwn(p,"lyrics")?" · 歌词已识别":""}</span></div>
      ${pending?`<form id="listen">${submit(label)}</form>`:""}</div><div class="studio-wave" data-wave></div></div>
      <div class="v2-audio-results"></div></section>
      <aside class="studio-audio-aside" aria-label="全曲听感" hidden></aside></div>`;
    wave=mountWave(view.querySelector("[data-wave]"), "/api/mv2/projects/"+p.id+"/audio", p.song.duration,
      seconds => { track.currentTime = seconds; });
    renderResults(p);
    followTrack(view, time => { wave.setTime(time); highlightLyrics(time); });
    bind("listen",async()=>{
      let pending=true;
      async function refresh(){
        if(!pending || !current())return;
        try {
          const latest=await readProject();
          if(pending && current())renderResults(latest);
        }catch { /* The submission reports any persistent failure. */ }
        if(pending && current())timer=setTimeout(refresh,2500);
      }
      let timer=setTimeout(refresh,2500);
      try {
        await post("listen",{});
        await go("audio");
      }catch(error){
        if(current()){
          const latest=await readProject();
          if(current()){
            renderResults(latest);
            view.querySelector("#listen button").textContent=latest.listening?"识别歌词":Object.hasOwn(latest,"lyrics")?"生成听感分析":label;
          }
        }
        throw error;
      }finally{pending=false;clearTimeout(timer);}
    });
  }else{
    view.innerHTML=`<div class="studio-empty-step"><svg aria-hidden="true"><use href="#i-music"/></svg><h2>项目音频</h2><p class="muted">选择一首歌曲。上传后可以生成全曲听感并识别歌词。</p><div class="v2-tools"><button type="button" class="primary" data-pick-song aria-describedby="audio-upload-status">选择歌曲</button><input type="file" name="file" accept=".mp3,.wav,.flac" hidden><span id="audio-upload-status" role="status"></span></div></div>`;
    const input=view.querySelector('input[type="file"]');
    const picker=view.querySelector("[data-pick-song]");
    picker.onclick=()=>input.click();
    const status=view.querySelector("#audio-upload-status");
    input.onchange=async()=>{
      const file=input.files[0];
      if(!file || input.disabled)return;
      picker.disabled=input.disabled=true;
      status.textContent="正在上传 "+file.name+"…";
      try {
        await post("audio",{name:file.name,data:(await readFileDataURL(file)).split(",")[1]});
        await go("audio");
      } catch(error) {
        status.textContent=error.message+"。请重新选择音频重试。";
        input.value="";
        picker.disabled=input.disabled=false;
      }
    };
  }
  delegateClicks(view, {
    "[data-time]": button => {
      track.currentTime = Number(button.dataset.time);
      track.play().catch(() => {});
    },
  });
}
function bindProjectName(p, {post, revision}) {
  const title=root.querySelector(".v2-project-title");
  const rename=title.querySelector("[data-rename]");
  const form=root.querySelector("#rename-project");
  const nameField=form.elements.namedItem("name");
  const cancel=form.querySelector("[data-cancel]");
  const closeRename=()=>{
    form.hidden=true;
    title.hidden=false;
    rename.focus();
  };
  rename.onclick=()=>{
    nameField.value=p.name;
    form.querySelector("[role=status]").textContent="";
    title.hidden=true;
    form.hidden=false;
    nameField.focus();
    nameField.select();
  };
  cancel.onclick=closeRename;
  form.onkeydown=e=>{
    if(e.key==="Escape" && !cancel.disabled){e.preventDefault();closeRename();}
  };
  bind("rename-project",async fields=>{
    const name=fields.get("name").trim();
    if(!name){nameField.focus();throw Error("请输入项目名称");}
    if(name!==p.name){
      cancel.disabled=true;
      nameField.readOnly=true;
      try {
        const updated=await post("name"+revision(),{name});
        p.name=updated.name;
        p.updated = updated.updated;
        title.querySelector("h1").textContent=p.name;
      } finally {cancel.disabled=false;nameField.readOnly=false;}
    }
    closeRename();
  });
}

export async function open(hash, loadedProject) {
  if (location.hash.slice(1) !== hash) return;
  leaveProjectPage();
  const render = generation;
  if(transport.parentElement!==root.parentElement)root.parentElement.append(transport);
  const current = () => generation === render && location.hash.slice(1) === hash;
  const [route, query] = hash.split("?");
  const [,id,rawStep,arg,detail] = route.split("/");
  root.parentElement.classList.toggle("studio-project",!!id);
  const path="projects/"+id;
  root.innerHTML='<p role="status">正在读取…</p>';
  if (!id) return showProjectList(current);
  let syncReferences, arrivingProject;
  if(rawStep==="refs" && arg!=="needs"){
    receiveReferences=(owner,version,project)=>{
      if(owner!==id || !current())return;
      if(syncReferences)syncReferences(version,project);
      else if(project && (!arrivingProject || project.updated>arrivingProject.updated))arrivingProject=project;
    };
  }
  let p=loadedProject ?? await api(path);
  if(arrivingProject && arrivingProject.updated>p.updated)p=arrivingProject;
  if (!current()) return;
  const revision = () => "?expected=" + encodeURIComponent(p.updated);
  const step=Object.hasOwn(steps,rawStep)?rawStep:"audio";
  const url=s=>"#mv-studio/"+p.id+"/"+s+(s.startsWith("refs/") && ver && !s.includes("?")?"?v="+ver:"");
  const go=async s=>{if(!current())return;if(location.hash===url(s))await open(hash);else location.hash=url(s);};
  const key="mv2-script-"+p.id;
  const params=new URLSearchParams(query);
  const ver = Math.min(p.scripts.length,Math.max(1,parseInt(params.get("v"),10)||Number(sessionStorage.getItem(key))||p.scripts.length));
  const owner=ver || 1;
  if(params.has("v") && ver)sessionStorage.setItem(key,ver);
  const boardKey="mv2-board-"+id;
  const viewingBoard=step==="board" || step==="review";
  const boardNumber=Math.max(1,Math.min(p.boards.length,
    (viewingBoard && parseInt(arg,10)) || Number(sessionStorage.getItem(boardKey)) || p.boards.length));
  if(viewingBoard && p.boards.length)sessionStorage.setItem(boardKey,boardNumber);
  const navPath=k=>(p.boards.length && (k==="board" || k==="review"))?k+"/"+boardNumber:k;
  const slotRevision=()=>revision()+"&version="+owner;
  localStorage.setItem("mv2-step-"+id,hash.split("/").slice(2).join("/")||"audio");
  const references=p.scripts[ver-1]?.document?.references;
  const versionSlots=scriptSlots(p,ver);
  const done={
    audio:!!p.listening,
    script:p.scripts.length>0,
    refs:references?.length ? !missingReferenceIndices(versionSlots,references).length : versionSlots.some(s=>s.asset && !s.asset.missing),
    board:p.boards.length>0,
    review:false,
  };
  root.innerHTML=`<header class="studio-head">
    <nav class="studio-links" aria-label="位置"><a href="#mv-studio">MV 导演台</a><span aria-hidden="true">/</span></nav>
    <div class="v2-project-title"><h1>${esc(p.name)}</h1><button type="button" class="icon-button" data-rename title="修改项目名称" aria-label="修改项目名称"><svg aria-hidden="true"><use href="#i-edit"/></svg></button></div>
    <form id="rename-project" hidden><input name="name" aria-label="项目名称" required maxlength="255">${submit("保存")}<button type="button" class="secondary" data-cancel>取消</button><span role="status"></span></form>
    <nav class="tab-strip v2-steps" aria-label="项目导航">${Object.entries(steps).map(([k,label],i)=>{
      const finished=done[k] && k!==step;
      return `<a href="${url(navPath(k))}" data-step="${k}" class="${finished?"done":""}" ${k===step?'aria-current="page"':""}><span class="studio-step-n" aria-hidden="true">${finished?'<svg><use href="#i-check"/></svg>':i+1}</span><span class="studio-step-label">${label}</span>${finished?'<span class="sr-only">（已完成）</span>':""}</a>`;
    }).join("")}</nav>
    <div class="studio-head-tools"></div>
  </header><section class="v2-body" data-step="${step}"></section>`;
  const head=root.querySelector(".studio-head");
  head.querySelector(".studio-head-tools").append(transport);
  transport.hidden=!p.song;
  if(!transport.hidden){
    const src="/api/mv2/"+path+"/audio";
    if(track.getAttribute("src")!==src)track.src=src;
    transport.dataset.project=id;
    transport.querySelector("[data-track-name]").textContent=p.song.name;
    transport.title=p.song.name+" · "+time(p.song.duration);
    syncTransport();
  }
  const view=root.querySelector(".v2-body");
  const post=(suffix,body,method)=>api(path+"/"+suffix,body,method);
  const page = {url, go, current, post, revision, reload: project => open(hash, project)};
  queues = mountQueues(head, p, viewingBoard ? boardNumber : null, page);
  bindProjectName(p, page);
  if (step === "audio") {
    showAudio(view, p, {post, go, current, readProject:()=>api(path)});
    return;
  }
  const needs = step === "refs" && arg === "needs";
  if (step === "script" || needs) {
    return renderScript(view, p, ver, {key, needs, creating:step==="script" && arg==="new", params, post, go, url, slotRevision, referenceProgress});
  }
  if (step === "refs") {
    return renderReferences(view, p, {
      ...page, ver, onReferenceUpdate: fn => { syncReferences=fn; },
      referenceState: number => referenceStates.get([id,ver,number].join("/")),
      n: Number(arg), detail, boardNumber, slotRevision,
      showSharedImage: (version, number, panel) => showSharedImage(version, number, panel, page),
      readPrompt: id => api("assets/" + id + "/prompt"), readProject: () => api(path)
    });
  }

  function selectShot(v, i) {
    if(i<0 || !current())return;
    const next=step+"/"+v+"/"+(i+1);
    hash=url(next).slice(1)+(query?"?"+query:"");
    history.replaceState(history.state,"","#"+hash);
    for(const k of ["board","review"])root.querySelector(`[data-step="${k}"]`).href=url(k+"/"+v+"/"+(i+1));
    localStorage.setItem("mv2-step-"+id,next);
  }
  return renderBoard(view, p, page, {
    step, v: arg ? Number(arg) : boardNumber, ver,
    referenceNumber: detail === "ref" ? Number(route.split("/")[5]) : undefined,
    initialShot: detail ? Number(detail) - 1 : undefined, queueRequested: params.get("queue") === "1",
    queueShelf: queues.element, showQueue: queues.show, transport, onSelect: selectShot
  });
}
