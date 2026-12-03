import {renderDirections} from "./mv2-directions.js";
import {renderLyrics} from "./mv2-lyrics.js";
import {bind, emptyStep, submit} from "./mv2-forms.js";
import {missingReferenceIndices, renderScript, scriptSlots, startScriptWrite} from "./mv2-script.js";
import {mountWave} from "./mv2-wave.js";
import {leaveBoard, renderBoard, showSharedImage} from "./mv2-board.js";
import {renderReferences} from "./mv2-refs.js";
import {makeBoardForm} from "./mv2-board-form.js";
import {projectTree} from "./mv2-tree.js";
import {boardSteps, historyItems, lineStatus, readProgress, resolveLine, sameLine, scriptTitle, stepName, stepOf, stepRoute, stepsHtml, STEPS} from "./mv2-line.js";
import {showStoryboard} from "./mv2-storyboard.js";
import {mountQueues} from "./mv2-queues.js";

const root = document.querySelector("#mv2-content");
const transport = document.querySelector("#studio-track");
const track = transport.querySelector("audio");
const playButton = transport.querySelector("[data-track-play]");
const seekBar = transport.querySelector("[data-track-seek]");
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

// One sound at a time: a take playing pauses the song and the song pauses takes.
// The 成片 monitor's muted takes follow the song, so they are left alone.
document.addEventListener("play", event => {
  if (transport.hidden || event.target.matches?.("[data-follows-track]")) return;
  if (event.target !== track && event.target instanceof HTMLMediaElement) track.pause();
  if (event.target === track) document.querySelectorAll("#mv2-video-workspace video:not([data-follows-track])").forEach(video=>video.pause());
}, true);
document.addEventListener("mv2-leave-workspace", () => {
  if (!location.hash.startsWith("#mv-studio/"+transport.dataset.project+"/")) {
    track.pause();
    transport.hidden = true;
  }
  leaveProjectPage();
});
// Seven fixed steps work on the project's one working copy (see mv2-line.js).
const steps = Object.fromEntries(Object.entries(stepOf).map(([route, step]) => [route, stepName[step]]));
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
// How many of the seven steps (STEPS) the project's saved stage has finished.
// The stage text does not track reference images or shot videos, so a written
// script stops at 参考图 and a cut shot list at 拍摄.
function stageProgress(stage) {
  if (stage.includes("分镜")) return 5;
  if (stage.includes("剧本") && !stage.includes("待写") && !stage.includes("草稿")) return 3;
  if (stage.includes("草稿") || stage.includes("待写")) return 2;
  if (stage.includes("导演方案")) return 1;
  return 0;
}
async function showProjectList(current) {
  const rows=await api("projects");
  if (!current()) return;
  const createForm = `<form id="create"><label>项目名称<input required name="name" maxlength="255"></label>${submit("创建项目")}</form>`;
  const labels = STEPS.map(([,name]) => name);
  root.innerHTML=`<header class="studio-page-head"><h1>MV 导演台</h1><span class="muted">${rows.length} 个项目</span>${rows.length?`<button class="primary" id="new-project" aria-expanded="false"><svg aria-hidden="true"><use href="#i-plus"/></svg>新建项目</button>`:""}</header><div id="project-form" class="studio-create" ${rows.length?"hidden":""}>${createForm}</div>
  ${rows.length?`<div class="studio-list-head" aria-hidden="true"><span>项目</span><span>进度</span><span>更新</span><span></span><span></span></div>`:""}<div class="v2-list">${rows.map(p=>{
    const resume=localStorage.getItem("mv2-step-"+p.id)||"";
    const [last,version,shot]=resume.split("?")[0].split("/");
    const position=[steps[last],Number(shot) && "镜 "+shot].filter(Boolean).join(" · ");
    const progress=stageProgress(p.stage);
    return `<article><a href="#mv-studio/${esc(p.id)}"><span class="studio-list-name"><strong>${esc(p.name)}</strong><span>${esc(p.stage)}</span></span><span class="studio-progress" title="${esc(labels.slice(0,progress).join(" · ")||"尚未开始")}">${labels.map((label,i)=>`<i class="${i<progress?"done":i===progress?"current":""}"></i>`).join("")}</span><time>${esc(new Date(p.updated).toLocaleString("zh-CN",{hour12:false}))}</time><span class="studio-resume">${position?"上次 · "+esc(position):"打开"} ›</span></a><button type="button" class="icon-button danger" data-delete-project="${esc(p.id)}" aria-label="删除项目 ${esc(p.name)}" title="删除项目"><svg aria-hidden="true"><use href="#i-trash"/></svg></button></article>`;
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
      ${pending?`<div class="studio-song-actions"><form id="listen">${submit(label)}</form></div>`:""}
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
        <div class="structure-time"><b>${s.whole?"全曲":shotNumber(i)}</b>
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
// 参考图: the script's materials on the left, the storyboard form
// (which materials to use, shot length) on the right.
function showBoardPreparation(view, p, page, ver, boardsOf) {
  const {url, go} = page;
  const own=boardsOf(ver);
  const history=own.length?`<p>这稿剧本已经切过 ${own.length} 次镜头。再切一次会成为当前分镜，之前的在分镜的「切镜历史」里。</p>`:"";
  view.innerHTML=`<div class="studio-prep"><section class="studio-prep-refs" aria-label="准备素材"></section>
    <aside class="studio-prep-side" aria-labelledby="prep-board-title"><header><h2 id="prep-board-title" tabindex="-1">切分镜头</h2>
    <p class="muted">按剧本和选中的参考图，把整首歌切成镜头，然后在「分镜」里检查每一镜。</p>
    ${history?`<div class="studio-prep-history">${history}</div>`:""}</header>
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
      check(!!script && !script.draft,"剧本",doc?doc.sections.length+" 段 · 需要 "+references.length+" 张素材":"按文本剧本生成"),
      check(references.length?!missing:ready>0,"参考图",references.length?(missing?"还缺 "+missing+" 张":"都已就绪 · "+ready+" 张可用"):(ready?ready+" 张可用":"还没有可用的图"),
        missing && !page.pendingOnly?`<a href="${esc(url("refs?v="+ver+"&filter=needs"))}">补齐参考图</a>`:"")
    ].join("");
  }
  let form;
  const mountForm=project=>{
    paintChecks(project);
    if(form?.hasAttribute("aria-busy"))return;
    const next=makeBoardForm(project, page, {sourceScript:ver, previous:project.boards[own.at(-1)-1],
      onSaved:updated=>go("storyboard/"+updated.boards.length)});
    if(form)form.replaceWith(next); else side.append(next);
    form=next;
  };
  mountForm(p);
  return renderReferences(view.querySelector(".studio-prep-refs"), p, {
    ...page, title:"参考图", n:0,
    go: s => go(s==="refs" ? "refs?v="+ver+(page.pendingOnly?"&filter=needs":"") : s),
    url: s => url(s==="refs" ? "refs?v="+ver+(page.pendingOnly?"&filter=needs":"") : s),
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
        title.querySelector("h1 a").textContent=p.name;
      } finally {cancel.disabled=false;nameField.readOnly=false;}
    }
    closeRename();
  });
}

// Another idea gets a project of its own: the copy starts from the song and its
// ideas, or also carries the current script and its images.
function copyDialog(p, line) {
  const dialog = document.createElement("dialog");
  dialog.className = "studio-copy-dialog";
  dialog.setAttribute("aria-labelledby", "copy-project-title");
  const script = line.script && p.scripts[line.script - 1];
  dialog.innerHTML = `<form method="dialog"><h2 id="copy-project-title">复制为新项目</h2>
    <p class="muted">在新项目里试另一种想法，这个项目保持原样。</p>
    <label>新项目名称<input name="name" required maxlength="255"></label>
    <fieldset><legend>新项目从哪里开始</legend>
      <label><input type="radio" name="upto" value="song" checked><span><b>歌曲和方案</b><small>带上听感、歌词和已生成的方案，从选方案开始</small></span></label>
      <label ${script ? "" : "hidden"}><input type="radio" name="upto" value="script"><span><b>当前剧本和参考图</b><small>${script ? "带上「" + esc(scriptTitle(script)) + "」和它的参考图，从改剧本开始" : ""}</small></span></label>
      <label ${line.board ? "" : "hidden"}><input type="radio" name="upto" value="board"><span><b>剧本、参考图和分镜</b><small>再带上切好的镜头，从分镜开始。已生成的视频留在这个项目里</small></span></label>
    </fieldset>
    <div class="v2-tools"><button type="submit" class="primary" value="copy">复制并打开</button><button type="button" class="secondary" data-cancel>取消</button></div>
    <p role="status"></p></form>`;
  return dialog;
}
async function copyProject(p, name, upto) {
  return api("projects/" + p.id + "/copy", {name, upto});
}

export async function open(hash, loadedProject) {
  if (location.hash.slice(1) !== hash) return;
  leaveProjectPage();
  const render = generation;
  if(transport.parentElement!==root.parentElement)root.parentElement.append(transport);
  const current = () => generation === render && location.hash.slice(1) === hash;
  const [path0, query] = hash.split("?");
  const [,id,rawStep,arg,detail] = path0.split("/");
  root.parentElement.classList.toggle("studio-project",!!id);
  const path="projects/"+id;
  root.innerHTML='<p role="status">正在读取…</p>';
  if (!id) return showProjectList(current);
  let syncReferences, arrivingProject;
  if(rawStep==="refs" || rawStep==="board"){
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
  const params=new URLSearchParams(query);
  const tree=projectTree(p);
  // route: the address segment, which is also the step.
  const route=Object.hasOwn(stepOf,rawStep)?rawStep:rawStep?"audio":"";
  const step=stepOf[route];
  const line=resolveLine(p,tree,route,arg,params);
  let ver=line.script || 0;
  const url=s=>"#mv-studio/"+p.id+(s?"/"+s:"")+(s.startsWith("refs/") && ver && !s.includes("?")?"?v="+ver:"");
  const go=async s=>{if(!current())return;if(location.hash===url(s))await open(hash);else location.hash=url(s);};
  // Opening the project resumes where it was left, or the first unfinished step.
  if(!route){
    const saved=localStorage.getItem("mv2-step-"+id)||"";
    const [last,number]=saved.split("?")[0].split("/");
    const status=lineStatus(p,tree,line,new Map());
    const first=STEPS.find(([key])=>["todo","partial","warn"].includes(status[key].state))?.[0] || "audio";
    location.replace(url(boardSteps.includes(last) && Number(number)===line.board ? saved
      : Object.hasOwn(stepOf,last) && status[stepOf[last]].state!=="locked" ? stepRoute(last,line) : stepRoute(first,line)));
    return;
  }
  if(!sameLine(line,p.current)){
    p.current=line;
    api(path+"/current",line,"PUT").catch(()=>{});
  }
  const key="mv2-script-"+p.id;
  const owner=ver || 1;
  const boardNumber=line.board || 0;
  const board=boardNumber && p.boards[boardNumber-1];
  const slotRevision=()=>revision()+"&version="+owner;
  localStorage.setItem("mv2-step-"+id,hash.split("/").slice(2).join("/"));
  const progress=new Map();
  const status=lineStatus(p,tree,line,progress);
  root.innerHTML=`<header class="studio-head">
    <nav class="studio-links" aria-label="位置"><a href="#mv-studio">MV 导演台</a><span aria-hidden="true">/</span></nav>
    <div class="v2-project-title"><h1><a href="${url("")}" title="回到当前步骤">${esc(p.name)}</a></h1><button type="button" class="icon-button" data-rename title="修改项目名称" aria-label="修改项目名称"><svg aria-hidden="true"><use href="#i-edit"/></svg></button></div>
    <form id="rename-project" hidden><input name="name" aria-label="项目名称" required maxlength="255">${submit("保存")}<button type="button" class="secondary" data-cancel>取消</button><span role="status"></span></form>
    <div class="studio-head-tools"><button type="button" class="secondary" data-copy-project><svg aria-hidden="true"><use href="#i-copy"/></svg>复制为新项目</button></div>
  </header>
  <nav class="studio-steps" aria-label="制作步骤">${stepsHtml(status,step,line,url)}</nav>
  <header class="studio-step-head"><div class="studio-step-title"><h2>${stepName[step]}</h2></div><div class="studio-step-actions"></div></header>
  <section class="v2-body" data-step="${route}"></section>
  <div class="studio-picker" popover></div>`;
  const head=root.querySelector(".studio-head");
  head.querySelector(".studio-head-tools").prepend(transport);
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
  const stepHead=root.querySelector(".studio-step-head");
  const stepTitle=stepHead.querySelector(".studio-step-title");
  const stepActions=stepHead.querySelector(".studio-step-actions");
  // The step head: one line of context beside the title, 历史 when there are
  // earlier versions, secondary actions and the one next step on the right.
  function headline({note, history, also, next, nextLabel, secondary}){
    if(note)stepTitle.insertAdjacentHTML("beforeend",`<span class="studio-step-note">${esc(note)}</span>`);
    if(history)stepActions.insertAdjacentHTML("beforeend",`<button type="button" class="secondary studio-history-button" data-history="${history[0]}" aria-haspopup="true"><svg aria-hidden="true"><use href="#i-clock"/></svg>${esc(history[1])}</button>`);
    if(also)stepActions.insertAdjacentHTML("beforeend",`<a class="secondary" href="${esc(url(also[0]))}">${esc(also[1])}</a>`);
    if(next)stepActions.insertAdjacentHTML("beforeend",`<a class="${secondary?"secondary":"primary"} studio-step-next" href="${esc(url(next))}">${esc(nextLabel)}<svg aria-hidden="true"><use href="#i-next"/></svg></a>`);
  }
  const pickerMenu=root.querySelector(".studio-picker");
  stepHead.addEventListener("click",event=>{
    const button=event.target.closest("[data-history]");
    if(!button)return;
    pickerMenu.innerHTML=historyItems(button.dataset.history,p,tree,line,url,route);
    const rect=button.getBoundingClientRect();
    pickerMenu.style.left=Math.max(8,Math.min(innerWidth-344,rect.right-336))+"px";
    pickerMenu.style.top=rect.bottom+4+"px";
    pickerMenu.showPopover();
  });
  pickerMenu.addEventListener("click",event=>{
    const link=event.target.closest("a");
    if(!link)return;
    if(link.dataset.direction)sessionStorage.setItem("mv2-direction-reader-"+p.id,link.dataset.direction);
    pickerMenu.hidePopover();
  });
  // 复制为新项目
  const dialog=copyDialog(p,line);
  root.append(dialog);
  const copyForm=dialog.querySelector("form");
  head.querySelector("[data-copy-project]").onclick=()=>{
    copyForm.elements.name.value=p.name+" · 副本";
    copyForm.querySelector("[role=status]").textContent="";
    dialog.showModal();
  };
  dialog.querySelector("[data-cancel]").onclick=()=>dialog.close();
  copyForm.onsubmit=async event=>{
    event.preventDefault();
    const button=copyForm.querySelector("[type=submit]");
    if(button.disabled)return;
    button.disabled=true;
    copyForm.querySelector("[role=status]").textContent="正在复制…";
    try{
      const upto=copyForm.elements.upto.value;
      const copy=await copyProject(p,copyForm.elements.name.value.trim(),upto);
      dialog.close();
      location.hash="mv-studio/"+copy.id+"/"+({script:"script",board:"storyboard"}[upto] || "directions");
    }catch(error){copyForm.querySelector("[role=status]").textContent=error.message;}
    finally{button.disabled=false;}
  };
  const post=(suffix,body,method)=>api(path+"/"+suffix,body,method);
  const page = {url, go, current, post, revision, reload: project => open(hash, project)};
  queues = mountQueues(head, p, boardSteps.includes(step) ? boardNumber : null, page);
  bindProjectName(p, page);
  // Shot progress fills in the 拍摄 and 成片 steps once the video jobs are read.
  let onProgress=()=>{};
  if(boardNumber)readProgress(p.id,boardNumber).then(known=>{
    if(!current())return;
    progress.set(boardNumber,known);
    root.querySelector(".studio-steps").innerHTML=stepsHtml(lineStatus(p,tree,line,progress),step,line,url);
    onProgress(known);
  }).catch(()=>{});

  const script=ver && p.scripts[ver-1];
  const blocked=(icon,title,text,target,label)=>{view.innerHTML=emptyStep(icon,title,text,target?`<a class="primary" href="${esc(url(target))}">${esc(label)}</a>`:"");};
  const scriptHistory=p.scripts.length>1 && ["script","历史稿 · "+p.scripts.length];

  if (step === "audio") {
    if(status.audio.state==="done")headline({note:"听感和歌词是方案与剧本的依据", next:"directions", nextLabel:"下一步：方案"});
    else headline({note:p.song?"生成听感和歌词后，才能出方案":"上传歌曲开始"});
    showAudio(view, p, {post, go, url, current, readProject:()=>api(path)});
    return;
  }
  const beforeAnalysis=!p.song || !p.listening || p.lyrics_ready===false;
  if(step==="directions"){
    const d=line.direction && tree.direction(line.direction);
    headline({note:d?"当前剧本按「"+d.title+"」来写":"选一个方案写成剧本",
      next:line.script && stepRoute("script",line), nextLabel:"下一步：剧本"});
    const noDirections=!p.direction_batches?.some(batch=>batch.directions.some(d=>!d.deleted));
    if(noDirections && beforeAnalysis)return blocked("wand","先分析歌曲","方案根据歌曲的听感和歌词来构思。","audio","去歌曲");
    // One project, one idea: once a script is written, another idea goes to a new project.
    const writeElsewhere=script && !script.draft ? async direction=>{
      const copy=await copyProject(p,p.name+" · "+direction.title,"song");
      await api("projects/"+copy.id+"/script-drafts?expected="+encodeURIComponent(copy.updated),{direction_id:direction.id});
      startScriptWrite.add(copy.id+"/1");
      location.hash="mv-studio/"+copy.id+"/script?v=1";
    } : null;
    return renderDirections(view,p,{...page,line,writeElsewhere});
  }
  if(step==="script"){
    if(!script){
      const d=line.direction && tree.direction(line.direction);
      if(d){
        headline({note:"方案「"+d.title+"」", history:scriptHistory});
        sessionStorage.setItem("mv2-direction-reader-"+p.id,d.id);
        return blocked("doc","这个方案还没有剧本",d.concept || "","directions","去方案页写成剧本");
      }
      return blocked("wand","还没有选方案","剧本按选定的方案来写。","directions","去选方案");
    }
    const d=line.direction && tree.direction(line.direction);
    headline({note:script.draft?"草稿 · 写成剧本后才能准备参考图":d?"按方案「"+d.title+"」":"", history:scriptHistory,
      next:!script.draft && "refs?v="+ver, nextLabel:"下一步：参考图"});
    return renderScript(view, p, ver, {key, needs:false, params, post, go, url, slotRevision, referenceProgress});
  }
  const refsInfo=script && !script.draft ? tree.refs(ver) : null;
  const referencePage = {
    ...page, ver, key, params, referenceProgress, pendingOnly:arg==="needs" || params.get("filter")==="needs",
    onReferenceUpdate: fn => {
      syncReferences=(version,project)=>{
        fn(version,project);
        if(project && version===ver){
          const latest=lineStatus(project,projectTree(project),line,progress);
          root.querySelector(".studio-steps").innerHTML=stepsHtml(latest,step,line,url);
        }
      };
    },
    referenceState: number => referenceStates.get([id,ver,number].join("/")),
    boardNumber, slotRevision,
    showSharedImage: (version, number, panel) => showSharedImage(version, number, panel, page),
    readPrompt: id => api("assets/" + id + "/prompt"), readProject: () => api(path)
  };
  if(step==="refs"){
    if(!refsInfo)return blocked("doc","先完成剧本","参考图的清单来自剧本。剧本写成后，这里会列出需要的人物、场景和道具。",stepRoute("script",line),"去剧本");
    if(arg && arg!=="needs"){
      // Slot pages return to the list they were opened from.
      const fromNeeds=params.get("from")==="script";
      const home=fromNeeds?"refs?v="+ver+"&filter=needs":"refs?v="+ver;
      return renderReferences(view, p, {
        ...referencePage, n: Number(arg), detail,
        go: s => go(s==="refs" ? home : s),
        url: s => url(s==="refs" ? home : s),
        backLabel: fromNeeds ? "‹ 返回按剧本补图" : "‹ 返回参考图"
      });
    }
    headline({next:boardNumber && "storyboard/"+boardNumber, nextLabel:"去分镜", secondary:true});
    // On narrow screens the 切分镜头 form sits below every image; the head offers a jump to it.
    stepActions.insertAdjacentHTML("afterbegin",`<button type="button" class="${boardNumber?"secondary":"primary"} studio-prep-jump" data-prep-jump>
      <svg aria-hidden="true"><use href="#i-down"/></svg>去切镜</button>`);
    stepActions.querySelector("[data-prep-jump]").onclick=()=>{
      view.querySelector(".studio-prep-side").scrollIntoView({block:"start"});
      view.querySelector("#prep-board-title").focus({preventScroll:true});
    };
    if(script.source && !refsInfo.usable)view.insertAdjacentHTML("beforebegin",`<p class="studio-line-note"><svg aria-hidden="true"><use href="#i-doc"/></svg>这是重写的新一稿，参考图按这一稿的清单重新准备。之前的稿子和它的图在剧本的「历史稿」里。</p>`);
    return showBoardPreparation(view, p, referencePage, ver, tree.boardsOf);
  }
  // 分镜, 拍摄 and 成片 all work on the current shot list.
  if(!board){
    if(!refsInfo)return blocked("doc","先完成剧本","分镜按剧本和参考图来切。",stepRoute(line.script?"script":"directions",line),line.script?"去剧本":"去选方案");
    if(!refsInfo.usable)return blocked("image","先准备参考图","至少有一张参考图，才能切分镜头。","refs?v="+ver,"去参考图");
    if(route!=="storyboard")return blocked("film","还没有切分镜头",stepName[step]+"要先有分镜。先在「分镜」里按剧本把整首歌切成镜头。","storyboard","去切分镜头");
    // The first cut happens right here, so 分镜 is never a page that only points back.
    headline({note:"剧本「"+scriptTitle(script)+"」 · "+refsInfo.ready+" 张参考图可用"});
    view.innerHTML=`<section class="studio-cut" aria-labelledby="cut-title"><header><h2 id="cut-title">切分镜头</h2>
      <p class="muted">按剧本和选中的参考图，把整首歌切成镜头。切好后在这一页逐镜检查。</p></header></section>`;
    view.querySelector(".studio-cut").append(makeBoardForm(p, page, {sourceScript:ver,
      onSaved:updated=>go("storyboard/"+updated.boards.length)}));
    return;
  }
  const own=tree.boardsOf(board.script);
  if(route!=="review" && Object.hasOwn(board,"script_changes")){
    const changes=board.script_changes;
    const shots=changes ? board.clips.flatMap((clip,i)=>(clip.section_numbers || [clip.section]).some(n=>changes.includes(n))?[i+1]:[]) : [];
    const note=document.createElement("p");
    note.className="studio-line-note is-warn";
    note.innerHTML=changes
      ? `<svg aria-hidden="true"><use href="#i-alert"/></svg><span>切镜之后剧本改过第 ${changes.join("、")} 段，影响镜头 ${shots.map(n=>pad2(n)).join("、") || "（无）"}。可以只按新剧本重写这几镜的描述，已生成的视频不会删除。</span>
        ${shots.length?'<button type="button" class="primary" data-rewrite-shots>重写这几镜</button>':""}<button type="button" class="secondary" data-keep-shots>保持不变</button>`
      : `<svg aria-hidden="true"><use href="#i-alert"/></svg><span>剧本的段落或时间改过，这次切镜对不上新剧本了。可以重新切镜，旧的分镜会留在切镜历史里。</span>
        <a class="primary" href="${esc(url("refs?v="+board.script))}">重新切镜</a><button type="button" class="secondary" data-keep-shots>保持不变</button>`;
    stepHead.after(note);
    const status=document.createElement("span");
    status.setAttribute("role","status");
    note.querySelector("span").append(" ",status);
    note.querySelector("[data-keep-shots]").onclick=async()=>{
      await post("boards/"+boardNumber+"/script-changes/clear"+revision(),{});
      if(current())await open(hash);
    };
    const rewrite=note.querySelector("[data-rewrite-shots]");
    if(rewrite)rewrite.onclick=async()=>{
      for(const button of note.querySelectorAll("button"))button.disabled=true;
      try{
        for(const [k,n] of shots.entries()){
          status.textContent="正在重写镜 "+pad2(n)+"（"+(k+1)+"/"+shots.length+"）…";
          const {prompt}=await post("boards/"+boardNumber+"/shots/"+n+"/rewrite",{prompt:board.clips[n-1].prompt,requirements:"剧本对应段落已修改：按新的段落内容改写本镜，保持时长、图片编号和前后镜头的衔接。"});
          const saved=await post("boards/"+boardNumber+"/shots/"+n+"/edit"+revision(),{prompt});
          p.updated=saved.updated;
        }
        await post("boards/"+boardNumber+"/script-changes/clear"+revision(),{});
        if(current())await open(hash);
      }catch(error){
        status.textContent=error.message;
        for(const button of note.querySelectorAll("button"))button.disabled=false;
      }
    };
  }
  const boardHistory=own.length>1 && ["board","切镜历史 · "+own.length];
  const shotsNote=board.clips.length+" 镜 · 单镜 ≤ "+board.max_shot+" 秒";
  if(route==="review")headline({note:board.clips.length+" 镜"});
  else if(route==="board")headline({note:shotsNote, next:"review/"+boardNumber, nextLabel:"下一步：成片"});
  // 重新切镜 sits at the end of 切镜历史; with no history yet it gets its own link.
  else headline({note:shotsNote, history:boardHistory, also:!boardHistory && ["refs?v="+board.script,"重新切镜"],
    next:"board/"+boardNumber, nextLabel:"下一步：拍摄"});
  if(route==="storyboard"){
    const storyboard=showStoryboard(view, p, tree, boardNumber, page);
    onProgress=known=>storyboard.progress(known);
    return;
  }
  function selectShot(v, i) {
    if(i<0 || !current())return;
    const next=route+"/"+v+"/"+(i+1);
    hash=url(next).slice(1)+(query?"?"+query:"");
    history.replaceState(history.state,"","#"+hash);
    root.querySelector('[data-step-link="board"]').href=url("board/"+v+"/"+(i+1));
    localStorage.setItem("mv2-step-"+id,next);
  }
  return renderBoard(view, p, {...page, stepActions}, {
    step: route, v: boardNumber, ver,
    referenceNumber: detail === "ref" ? Number(path0.split("/")[5]) : undefined,
    initialShot: detail && detail !== "ref" ? Number(detail) - 1 : undefined, queueRequested: params.get("queue") === "1",
    showQueue: queues.show, onSelect: selectShot
  });
}
