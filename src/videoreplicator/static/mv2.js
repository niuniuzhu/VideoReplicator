import {renderDirections} from "./mv2-directions.js";
import {renderLyrics} from "./mv2-lyrics.js";
import {bind, emptyStep, link, nextStepAction, submit} from "./mv2-forms.js";
import {missingReferenceIndices, renderScript, scriptSlots} from "./mv2-script.js";
import {mountWave} from "./mv2-wave.js";
import {leaveBoard, renderBoard, showSharedImage} from "./mv2-board.js";
import {renderReferences} from "./mv2-refs.js";
import {makeBoardForm} from "./mv2-board-form.js";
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
// Reference materials (refs/…) live inside 拍摄: the bin beside the timeline,
// or the preparation board before the first storyboard exists.
const steps = {audio:"听歌", directions:"导演方案", script:"剧本", board:"拍摄", review:"审片"};
const stepLabels = {...steps, refs:"拍摄"};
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
  if (stage.includes("剧本") && !stage.includes("待写")) return 3;
  if (stage.includes("待选")) return 1;
  if (stage.includes("导演方案")) return 2;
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
    const resume=localStorage.getItem("mv2-step-"+p.id)||(p.stage.includes("分镜")?"board":p.stage.includes("导演方案") || p.stage.includes("待写")?"directions":p.stage.includes("剧本")?"script":"audio");
    const [last,version,shot]=resume.split("?")[0].split("/");
    const position=[stepLabels[last],["board","review"].includes(last) && Number(version) && "分镜 V"+version,Number(shot) && "镜 "+shot].filter(Boolean).join(" · ");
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
// The listening report: an optional summary paragraph, then top-level sections
// ("00:00–00:14｜…") each followed by indented cues ("  约 00:08｜…").
function parseListening(listening, duration) {
  const summary=[], sections=[];
  for (const line of (listening || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const top=line.match(/^(\d{1,2}):(\d{2})\s*[–—−-]\s*(\d{1,2}):(\d{2})\s*[｜|]\s*(.*)$/);
    const cue=line.match(/^\s*((?:约\s*)?\d{1,2}:\d{2}(?:\s*[–—−-]\s*\d{1,2}:\d{2})?)\s*[｜|]\s*(.*)$/);
    if (top) sections.push({start:+top[1]*60 + +top[2], end:Math.min(duration || Infinity, +top[3]*60 + +top[4]), text:top[5], cues:[]});
    else if (cue && sections.length) sections.at(-1).cues.push({label:cue[1].replace(/\s+/g," ").trim(), text:cue[2]});
    else if (sections.length) sections.at(-1).text += "\n" + line.trim();
    else summary.push(line.trim());
  }
  return {summary:summary.join("\n"), sections};
}
function followTrack(view, update) {
  const listener = event => {
    if (!view.isConnected) { document.removeEventListener("studio-track-time", listener); return; }
    update(event.detail.time);
  };
  document.addEventListener("studio-track-time", listener);
  update(track.currentTime || 0);
}
// 听歌: one row per listening section, pairing what the music does with the
// lyrics sung in that span. Playback highlights the section and the line.
function showAudio(view, p, {post, go, url, readProject, current}) {
  const timeLinks = text => esc(text).replace(/\b(\d{1,2}):(\d{2})\b(?:\s*[–—−-]\s*\d{1,2}:\d{2}\b)?/g,(label,m,s)=>`<button type="button" class="text-button" data-time="${+m*60 + +s}" aria-label="从 ${m} 分 ${s} 秒播放">${label}</button>`);
  if(!p.song){
    view.innerHTML=emptyStep("music","项目音频","选择一首歌曲。上传后可以生成全曲听感并识别歌词。",
      `<button type="button" class="primary" data-pick-song aria-describedby="audio-upload-status">选择歌曲</button><input type="file" name="file" accept=".mp3,.wav,.flac" hidden><span id="audio-upload-status" role="status"></span>`);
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
    return;
  }
  const duration=p.song.duration;
  const needsLyrics=p.lyrics_ready===false;
  const label=p.listening?"识别歌词":needsLyrics?"生成听感与歌词":"生成听感分析";
  const pending=!p.listening || needsLyrics;
  view.innerHTML=`<div class="studio-audio">
    <header class="studio-audio-hero">
      <div class="studio-song-title"><h2>${esc(p.song.name)}</h2><div class="studio-song-facts" data-facts></div><p class="studio-song-summary" data-summary hidden></p></div>
      <div class="studio-song-actions">${pending?`<form id="listen">${submit(label)}</form>`:nextStepAction(p,url)}</div>
      <div class="studio-wave" data-wave></div>
    </header>
    <section class="studio-structure" aria-label="段落、听感与歌词"></section></div>`;
  const wave=mountWave(view.querySelector("[data-wave]"), "/api/mv2/projects/"+p.id+"/audio", duration, seconds => { track.currentTime = seconds; });
  let board=view.querySelector(".studio-structure");
  let shown="";
  function renderBoard(project){
    const hasLyrics=Object.hasOwn(project,"lyrics");
    const signature=[!!project.listening, hasLyrics].join();
    if(signature===shown)return;
    shown=signature;
    const {summary, sections}=parseListening(project.listening, duration);
    const lines=project.lyric_ranges?.filter(row=>row.text).length;
    view.querySelector("[data-facts]").innerHTML=[`<span>${time(duration)}</span>`,
      `<span class="badge ${project.listening?"succeeded":""}">${project.listening?"听感已分析 · "+sections.length+" 段":"尚未分析听感"}</span>`,
      `<span class="badge ${hasLyrics?"succeeded":""}">${hasLyrics?(lines?"歌词 "+lines+" 句":"未识别到歌词"):"尚未识别歌词"}</span>`].join("");
    const summaryEl=view.querySelector("[data-summary]");
    summaryEl.hidden=!summary;
    summaryEl.innerHTML=timeLinks(summary);
    for(const s of sections){
      const [first,...rest]=s.text.split("\n");
      if(rest.length && first.length<=24){ s.title=first; s.text=rest.join("\n"); }
    }
    wave.setSections(sections);
    const rows=sections.length ? sections : [{start:0, end:duration, text:"", cues:[], whole:true}];
    // A fresh node drops the lyric editor handlers bound by the previous render,
    // which would otherwise save with an outdated project revision.
    const fresh=board.cloneNode(false);
    board.replaceWith(fresh);
    board=fresh;
    board.innerHTML=`<div class="structure-head" aria-hidden="true"><span>段落</span><span>听感</span><span>歌词${hasLyrics?"":" · 尚未识别"}</span></div>`+rows.map((s,i)=>`
      <article class="structure-row" data-start="${s.start}" data-end="${s.end}">
        <div class="structure-time"><b>${s.whole?"全曲":String(i+1).padStart(2,"0")}</b>
          <button type="button" class="text-button" data-time="${s.start}" aria-label="从 ${clock(s.start)} 播放这一段">${clock(s.start)}–${clock(s.end)}</button>
          <small>${Math.round(s.end-s.start)} 秒</small></div>
        <div class="structure-listening">${s.whole?`<p class="muted">${project.listening?"":"生成听感后，这里按段落说明音乐的走向。"}</p>`:`${s.title?`<h3>${esc(s.title)}</h3>`:""}<p>${timeLinks(s.text).replace(/\n/g,"<br>")}</p>`}
          ${s.cues.length?`<ul>${s.cues.map(c=>`<li><span class="v2-cue-time">${timeLinks(c.label)}</span><span>${timeLinks(c.text)}</span></li>`).join("")}</ul>`:""}</div>
        <div class="structure-lyrics" data-lyrics>${!hasLyrics && project.listening && i===0?`<p class="muted">识别歌词后，每句会排进它所在的段落。</p>`:""}</div>
      </article>`).join("");
    if(hasLyrics){
      const cells=[...board.querySelectorAll("[data-lyrics]")];
      // A line belongs to the section it starts in; untimed lyrics go to the first row.
      const place=row=>{
        const start=Number.isFinite(row.start) && row.timing!=="whole_audio" ? row.start : null;
        const index=start===null ? 0 : rows.findIndex((s,i)=>start < s.end || i===rows.length-1);
        return cells[Math.max(0,index)];
      };
      renderLyrics(board, project, post, {place});
      for(const cell of cells)if(!cell.children.length)cell.innerHTML="<p class=\"muted\">器乐段，无歌词</p>";
    }
    highlight(track.currentTime || 0);
  }
  function highlight(seconds){
    for(const row of board.querySelectorAll(".structure-row"))
      row.classList.toggle("is-current", seconds>=Number(row.dataset.start) && seconds<Number(row.dataset.end));
    for(const button of view.querySelectorAll(".studio-wave-sections button")){
      const next=button.nextElementSibling ? Number(button.nextElementSibling.dataset.time) : Infinity;
      button.classList.toggle("is-current", seconds>=Number(button.dataset.time) && seconds<next);
    }
    const stamps=[...board.querySelectorAll("[data-lyrics] .v2-cue [data-time]")];
    stamps.forEach((stamp,i)=>{
      const next=stamps[i+1] ? Number(stamps[i+1].dataset.time) : Infinity;
      stamp.closest(".v2-cue").classList.toggle("is-current", seconds>=Number(stamp.dataset.time) && seconds<next);
    });
  }
  renderBoard(p);
  followTrack(view, seconds => { wave.setTime(seconds); highlight(seconds); });
  bind("listen",async()=>{
    let waiting=true;
    async function refresh(){
      if(!waiting || !current())return;
      try {
        const latest=await readProject();
        if(waiting && current())renderBoard(latest);
      }catch { /* The submission reports any persistent failure. */ }
      if(waiting && current())timer=setTimeout(refresh,2500);
    }
    let timer=setTimeout(refresh,2500);
    try {
      await post("listen",{});
      await go("audio");
    }catch(error){
      if(current()){
        const latest=await readProject();
        if(current()){
          renderBoard(latest);
          view.querySelector("#listen button").textContent=latest.listening?"识别歌词":Object.hasOwn(latest,"lyrics")?"生成听感分析":label;
        }
      }
      throw error;
    }finally{waiting=false;clearTimeout(timer);}
  });
  delegateClicks(view, {
    "[data-time]": button => {
      track.currentTime = Number(button.dataset.time);
      track.play().catch(() => {});
    },
  });
}
// 拍摄 before the first storyboard: the script's reference materials on the
// left, the storyboard form (which materials to use, shot length) on the right.
function showBoardPreparation(view, p, page, ver) {
  const {url, go} = page;
  view.innerHTML=`<div class="studio-prep"><section class="studio-prep-refs" aria-label="准备素材"></section>
    <aside class="studio-prep-side" aria-labelledby="prep-board-title"><header><h2 id="prep-board-title">生成分镜</h2>
    <p class="muted">素材备齐后，按剧本把整首歌切成镜头。生成以后，素材会放在拍摄页左侧的素材栏里。</p></header>
    <ul class="studio-checks" aria-label="生成前检查"></ul></aside></div>`;
  const side=view.querySelector(".studio-prep-side");
  const check=(ok,title,detail,action="")=>`<li class="${ok?"is-ok":"is-missing"}"><svg aria-hidden="true"><use href="#i-${ok?"check":"close"}"/></svg>
    <div><b>${esc(title)}</b><small>${esc(detail)}</small>${action}</div></li>`;
  function paintChecks(project){
    const script=project.scripts[ver-1], doc=script?.document, slots=scriptSlots(project,ver);
    const lines=project.lyric_ranges?.filter(row=>row.text).length || 0;
    const references=doc?.references || [];
    const missing=references.length ? missingReferenceIndices(slots,references).length : 0;
    const ready=slots.filter(s=>s.asset && !s.asset.missing).length;
    side.querySelector(".studio-checks").innerHTML=[
      check(!!project.listening && project.lyrics_ready!==false,"歌曲听感与歌词",project.listening?(lines?lines+" 句歌词":"未识别到歌词"):"尚未分析",
        project.listening && project.lyrics_ready!==false?"":`<a href="${esc(url("audio"))}">去听歌页</a>`),
      check(!!script && !script.draft,"剧本 V"+ver,doc?doc.sections.length+" 段 · 需要 "+references.length+" 张素材":"按文本剧本生成"),
      check(references.length?!missing:ready>0,"素材",references.length?(missing?"还缺 "+missing+" 张":"都已就绪 · "+ready+" 张可用"):(ready?ready+" 张可用":"还没有可用的图"),
        missing?`<a href="${esc(url("refs/needs?v="+ver))}">按剧本补图</a>`:"")
    ].join("");
  }
  let form;
  const mountForm=project=>{
    paintChecks(project);
    if(form?.hasAttribute("aria-busy"))return;
    const next=makeBoardForm(project, page, {sourceScript:ver, onSaved:updated=>go("board/"+updated.boards.length)});
    if(form)form.replaceWith(next); else side.append(next);
    form=next;
  };
  mountForm(p);
  return renderReferences(view.querySelector(".studio-prep-refs"), p, {
    ...page, title:"准备素材", n:0,
    // Slot changes come back to this page instead of the standalone slot list.
    go: s => go(s==="refs" ? "board" : s),
    url: s => url(s==="refs" ? "board" : s),
    onReferenceUpdate: fn => page.onReferenceUpdate((version, project) => {
      fn(version, project);
      if(project && version===ver)mountForm(project);
    })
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
  if((rawStep==="refs" && arg!=="needs") || rawStep==="board"){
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
  const step=rawStep==="refs" || Object.hasOwn(steps,rawStep)?rawStep:"audio";
  const url=s=>"#mv-studio/"+p.id+"/"+s+(s.startsWith("refs/") && ver && !s.includes("?")?"?v="+ver:"");
  const go=async s=>{if(!current())return;if(location.hash===url(s))await open(hash);else location.hash=url(s);};
  const key="mv2-script-"+p.id;
  const params=new URLSearchParams(query);
  let ver = Math.min(p.scripts.length,Math.max(1,parseInt(params.get("v"),10)||Number(sessionStorage.getItem(key))||p.scripts.length));
  const lastComplete=p.scripts.findLastIndex(script=>!script.draft)+1;
  if(step!=="script" && p.scripts[ver-1]?.draft && lastComplete)ver=lastComplete;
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
  const done={
    audio:!!p.listening,
    directions:p.direction_batches?.some(b=>b.directions.some(d=>!d.deleted)),
    script:lastComplete>0,
    board:p.boards.length>0,
    review:false,
  };
  root.innerHTML=`<header class="studio-head">
    <nav class="studio-links" aria-label="位置"><a href="#mv-studio">MV 导演台</a><span aria-hidden="true">/</span></nav>
    <div class="v2-project-title"><h1>${esc(p.name)}</h1><button type="button" class="icon-button" data-rename title="修改项目名称" aria-label="修改项目名称"><svg aria-hidden="true"><use href="#i-edit"/></svg></button></div>
    <form id="rename-project" hidden><input name="name" aria-label="项目名称" required maxlength="255">${submit("保存")}<button type="button" class="secondary" data-cancel>取消</button><span role="status"></span></form>
    <nav class="tab-strip v2-steps" aria-label="项目导航">${Object.entries(steps).map(([k,label],i)=>{
      const here=k===step || (k==="board" && step==="refs");
      const finished=done[k] && !here;
      return `<a href="${url(navPath(k))}" data-step="${k}" class="${finished?"done":""}" ${here?'aria-current="page"':""}><span class="studio-step-n" aria-hidden="true">${finished?'<svg><use href="#i-check"/></svg>':i+1}</span><span class="studio-step-label">${label}</span>${finished?'<span class="sr-only">（已完成）</span>':""}</a>`;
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
    showAudio(view, p, {post, go, url, current, readProject:()=>api(path)});
    return;
  }
  const needs = step === "refs" && arg === "needs";
  const directionsPage=step==="directions" || (step==="script" && arg==="new");
  const noDirections=!p.direction_batches?.some(batch=>batch.directions.some(d=>!d.deleted));
  const beforeAnalysis=!p.song || !p.listening || p.lyrics_ready===false;
  if(directionsPage){
    if(noDirections && beforeAnalysis){
      view.innerHTML=emptyStep("wand","暂无导演方案","根据歌曲的听感和歌词生成不同的视觉构想，再选一个写成剧本。",nextStepAction(p,url));
      return;
    }
    return renderDirections(view,p,page,Number(params.get("draft")));
  }
  if((step==="script" || needs) && !ver){
    view.innerHTML=emptyStep("edit","暂无剧本","选定导演方案后，可以把它写成完整剧本，并查看分段内容和参考图清单。",nextStepAction(p,url));
    return;
  }
  if((step==="board" || step==="review") && !p.boards.length && (!lastComplete || step==="review")){
    let action=nextStepAction(p,url);
    if(lastComplete)action=`<a class="primary" href="${esc(url("board"))}">去拍摄</a>`;
    view.innerHTML=step==="review"
      ?emptyStep("play","暂无视频可审","分镜生成视频后，可以在这里比较版本、连续播放并下载。",action)
      :emptyStep("film","暂无分镜","拍摄时会根据选定的剧本和参考图安排镜头，再逐镜生成视频。",action);
    return;
  }
  if (step === "script" || needs) {
    return renderScript(view, p, ver, {key, needs, params, post, go, url, slotRevision, referenceProgress});
  }
  const referencePage = {
    ...page, ver, onReferenceUpdate: fn => { syncReferences=fn; },
    referenceState: number => referenceStates.get([id,ver,number].join("/")),
    boardNumber, slotRevision,
    showSharedImage: (version, number, panel) => showSharedImage(version, number, panel, page),
    readPrompt: id => api("assets/" + id + "/prompt"), readProject: () => api(path)
  };
  if (step === "board" && !p.boards.length) return showBoardPreparation(view, p, referencePage, ver);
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
