import {renderLyrics} from "./mv2-lyrics.js";
import {bind, link, submit} from "./mv2-forms.js";
import {renderScript} from "./mv2-script.js";
import {leaveBoard, renderBoard, showSharedImage} from "./mv2-board.js";
import {renderReferences} from "./mv2-refs.js";
import {mountQueues} from "./mv2-queues.js";

const root = document.querySelector("#mv2-content");
const transport = document.querySelector("#studio-track");
const track = transport.querySelector("audio");
let generation = 0;
let queues;

function leaveProjectPage() {
  generation++;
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
async function showProjectList(current) {
  const rows=await api("projects");
  if (!current()) return;
  const createForm = `<form id="create"><label>项目名称<input required name="name" maxlength="255"></label>${submit("创建项目")}</form>`;
  root.innerHTML=`<header class="v2-ref-heading"><h1>导演工作台</h1>${rows.length?'<button class="secondary" id="new-project" aria-expanded="false">新建项目</button>':""}</header><div id="project-form" ${rows.length?"hidden":""}>${createForm}</div><div class="v2-list">${rows.map(p=>{
    const resume=localStorage.getItem("mv2-step-"+p.id)||(p.stage.includes("分镜")?"board":p.stage.includes("剧本")?"script":"audio");
    const [last,version,shot]=resume.split("?")[0].split("/");
    const position=[steps[last],["board","review"].includes(last) && Number(version) && "分镜 V"+version,Number(shot) && "镜 "+shot].filter(Boolean).join(" · ");
    return `<article><a href="#mv-studio/${esc(p.id)}/${esc(resume)}"><strong>${esc(p.name)}</strong><span>${esc(p.stage)}</span><time>${esc(new Date(p.updated).toLocaleString("zh-CN",{hour12:false}))}</time><span class="studio-resume">继续${esc(position)} ›</span></a></article>`;
  }).join("")||"<p>暂无 MV 项目。</p>"}</div>`;
  const toggle=root.querySelector("#new-project");
  if(toggle)toggle.onclick=()=>{const panel=root.querySelector("#project-form");panel.hidden=!panel.hidden;toggle.setAttribute("aria-expanded",String(!panel.hidden));if(!panel.hidden)panel.querySelector("input").focus();};
  bind("create",async f=>{const p=await api("projects",{name:f.get("name")});if(current())location.hash="mv-studio/"+p.id+"/audio";});
}

function showAudio(view, p, {post, go, readProject, current}) {
  const timeLinks = text => esc(text).replace(/\b(\d{1,2}):(\d{2})\b(?:\s*[–—−-]\s*\d{1,2}:\d{2}\b)?/g,(label,m,s)=>`<button type="button" class="text-button" data-time="${+m*60 + +s}" aria-label="从 ${m} 分 ${s} 秒播放">${label}</button>`);
  function renderListening(listening){
    const paragraphs=listening.trim().split(/\n\s*\n/).map(block=>{
      const rows=block.split(/\r?\n/).map(line=>{
        const parts=line.match(/^\s*((?:约\s*)?\d{1,2}:\d{2}(?:\s*[–—−-]\s*\d{1,2}:\d{2})?)\s*[｜|]\s*(.*)$/);
        return parts?`<div class="v2-cue"><span class="v2-cue-time">${timeLinks(parts[1])}</span><p>${timeLinks(parts[2])}</p></div>`:`<p>${timeLinks(line)}</p>`;
      });
      return `<div class="v2-listening-block">${rows.join("")}</div>`;
    });
    return `<section class="v2-listening"><h3>全曲听感</h3>${paragraphs.join("")}</section>`;
  }
  function renderResults(project){
    const results=view.querySelector(".v2-audio-results");
    if(project.listening && !results.querySelector(".v2-listening"))
      results.insertAdjacentHTML("beforeend",renderListening(project.listening));
    if(!Object.hasOwn(project,"lyrics") || results.querySelector(".v2-lyrics"))return;
    renderLyrics(results, project, post);
  }
  if(p.song){
    const needsLyrics=p.lyrics_ready===false;
    const label=p.listening?"识别歌词":needsLyrics?"生成听感与歌词":"生成听感分析";
    view.innerHTML=(!p.listening || needsLyrics)?'<form id="listen">'+submit(label)+'</form>':"";
    view.insertAdjacentHTML("beforeend",'<div class="v2-audio-results"></div>');
    renderResults(p);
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
    view.innerHTML=`<h2>项目音频</h2><div><button type="button" class="primary" data-pick-song aria-describedby="audio-upload-status">选择歌曲</button><input type="file" name="file" accept=".mp3,.wav,.flac" hidden><span id="audio-upload-status" role="status"></span></div>`;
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
  const p=loadedProject ?? await api(path);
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
  root.innerHTML=`<div class="v2-tools studio-links">${link("#mv-studio","‹ 项目列表")}</div><header class="v2-project-title"><h1>${esc(p.name)}</h1><button type="button" class="icon-button" data-rename title="修改项目名称" aria-label="修改项目名称"><svg aria-hidden="true"><use href="#i-edit"/></svg></button></header>
    <form id="rename-project" hidden><input name="name" aria-label="项目名称" required maxlength="255">${submit("保存")}<button type="button" class="secondary" data-cancel>取消</button><span role="status"></span></form>
    <nav class="tab-strip v2-steps" aria-label="项目导航">${Object.entries(steps).map(([k,label])=>`<a href="${url(navPath(k))}" data-step="${k}" ${k===step?'aria-current="page"':""}>${label}</a>`).join("")}</nav><section class="panel v2-body"></section>`;
  transport.classList.toggle("compact-track",step==="board");
  const toggle=transport.querySelector("[data-track-toggle]");
  toggle.setAttribute("aria-expanded","false");
  toggle.onclick=()=>toggle.setAttribute("aria-expanded",String(toggle.getAttribute("aria-expanded")!=="true"));
  transport.hidden=!p.song;
  if(!transport.hidden){
    const src="/api/mv2/"+path+"/audio";
    if(track.getAttribute("src")!==src)track.src=src;
    transport.dataset.project=id;
    transport.querySelector("span").textContent=p.song.name+" · "+time(p.song.duration);
  }
  const view=root.querySelector(".v2-body");
  const post=(suffix,body,method)=>api(path+"/"+suffix,body,method);
  const page = {url, go, current, post, revision, reload: project => open(hash, project)};
  queues = mountQueues(root.querySelector(".v2-steps"), p, viewingBoard ? boardNumber : null, page);
  bindProjectName(p, page);
  if (step === "audio") {
    showAudio(view, p, {post, go, current, readProject:()=>api(path)});
    return;
  }
  const needs = step === "refs" && arg === "needs";
  if (step === "script" || needs) {
    return renderScript(view, p, ver, {key, needs, params, post, go, url, slotRevision});
  }
  if (step === "refs") {
    return renderReferences(view, p, {
      ...page, ver, n: Number(arg), detail, boardNumber, slotRevision,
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
