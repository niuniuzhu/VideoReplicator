import {bind, emptyStep, link, submit} from "./mv2-forms.js";
import {startScriptWrite} from "./mv2-script.js";

export function renderDirections(view,p,{post,go,url,reload,current,line,writeElsewhere}){
  const batches=(p.direction_batches || []).map((b,i)=>({...b,index:i+1,directions:b.directions.filter(d=>!d.deleted)}))
    .filter(b=>b.directions.length).reverse();
  const entries=batches.flatMap(batch=>batch.directions.map(direction=>({batch,direction})));
  const ready=p.lyrics_ready!==false && p.listening;
  const versions=id=>p.scripts.flatMap((s,i)=>s.direction_id===id?[{n:i+1,draft:s.draft}]:[]);
  const listGroup=b=>`<section><h3>第 ${b.index} 批</h3>${b.directions.map(d=>
    `<button type="button" data-choice="${esc(d.id)}"><strong>${esc(d.title)}</strong>${line?.direction===d.id?"<small>当前</small>":""}</button>`
  ).join("")}</section>`;
  const optionGroup=b=>`<optgroup label="第 ${b.index} 批">${b.directions.map(d=>`<option value="${esc(d.id)}">${esc(d.title)}</option>`).join("")}</optgroup>`;
  view.innerHTML=`<section class="direction-library"><nav class="direction-index" aria-label="方案目录">
    <header><h2>方案</h2><span>${entries.length}</span>${ready?`<button type="button" class="icon-button" data-generate aria-label="生成方案" title="生成方案"><svg aria-hidden="true"><use href="#i-plus"/></svg></button>`:""}</header>
    <div class="direction-task" hidden><span role="status"></span> <button class="secondary" type="button" hidden></button></div>
    <label class="direction-picker" ${entries.length?"":"hidden"}>选择方案<select>${batches.map(optionGroup).join("")}</select></label>
    <div class="direction-choices">${batches.map(listGroup).join("")}</div></nav>
    <article class="direction-reading"></article>
    <dialog class="studio-draft-dialog" aria-labelledby="direction-title"><h2 id="direction-title">生成方案</h2><form><label>创作要求（可选）
    <textarea autofocus name="instruction" maxlength="20000" placeholder="留空，根据歌曲构思。"></textarea></label>
    <div class="v2-tools">${submit("生成 3 个方案")}<button type="button" class="secondary" data-cancel>取消</button></div><p role="status"></p></form></dialog></section>`;
  const reader=view.querySelector(".direction-reading"),picker=view.querySelector(".direction-picker select");
  const dialog=view.querySelector("dialog"),cancel=dialog.querySelector("[data-cancel]");
  const key="mv2-direction-reader-"+p.id, rev=()=>encodeURIComponent(p.updated);
  const taskBox=view.querySelector(".direction-task"),action=taskBox.querySelector("button");
  const seenKey="mv2-direction-task-seen-"+p.id;
  let timer, epoch=0;
  const open=(instruction="")=>{
    dialog.querySelector("textarea").value=instruction;
    dialog.querySelector("[role=status]").textContent="";
    dialog.showModal();
  };
  if(ready)view.querySelector("[data-generate]").onclick=()=>open();
  cancel.onclick=()=>dialog.close();
  function showTask(task){
    const busy=["queued","running"].includes(task?.status);
    for(const button of view.querySelectorAll("[data-generate],[data-first]"))button.disabled=busy;
    taskBox.hidden=!task;
    action.hidden=true;
    const message=taskBox.querySelector("[role=status]");
    if(!task)return;
    if(busy){
      message.textContent=task.status==="queued"?"已排队，等待生成 3 个方案…":"正在生成 3 个方案…";
      return;
    }
    if(task.status==="succeeded"){
      const batch=task.batch && {...task.batch,directions:task.batch.directions.filter(d=>!d.deleted)};
      if(!batch?.directions.length){taskBox.hidden=true;return;}
      if(!batches.some(b=>b.job_id===task.id)){
        batches.unshift(batch);
        entries.unshift(...batch.directions.map(direction=>({batch,direction})));
        view.querySelector(".direction-choices").insertAdjacentHTML("afterbegin",listGroup(batch));
        picker.insertAdjacentHTML("afterbegin",optionGroup(batch));
        picker.closest("label").hidden=false;
        picker.value=reader.querySelector(".is-selected[data-direction]")?.dataset.direction || "";
        view.querySelector(".direction-index header span").textContent=entries.length;
        if(!reader.querySelector("[data-direction]")){reader.innerHTML='<div class="direction-sheet"><h2>请选择方案</h2></div>';delete reader.dataset.batch;}
      }
      if(localStorage.getItem(seenKey)===task.id){taskBox.hidden=true;return;}
      message.textContent=batch.directions.length+" 个新方案已就绪";
      action.textContent="查看";
      action.onclick=()=>select(batch.directions[0].id);
    }else{
      message.textContent=task.error || "生成任务已中断，可重试。";
      action.textContent="重试";
      action.onclick=()=>open(task.instruction);
    }
    action.hidden=false;
  }
  async function poll(token){
    if(!current() || token!==epoch)return;
    try{
      const task=await post("direction-task");
      if(!current() || token!==epoch)return;
      showTask(task);
      if(!["queued","running"].includes(task?.status))return;
    }catch{
      if(!current() || token!==epoch)return;
      taskBox.hidden=false;
      taskBox.querySelector("[role=status]").textContent="正在重新连接任务状态…";
    }
    timer=setTimeout(()=>poll(token),1800);
  }
  bind(dialog.querySelector("form"),async f=>{
    cancel.disabled=true;
    dialog.oncancel=e=>e.preventDefault();
    try{
      const task=await post("directions?expected="+rev(),{instruction:f.get("instruction")});
      dialog.close();
      if(current()){
        clearTimeout(timer);
        showTask(task);
        void poll(++epoch);
      }
    }finally{cancel.disabled=false;dialog.oncancel=null;}
  });
  // One project, one idea: with a script written, another idea goes to a new project.
  const elsewhere=d=>writeElsewhere && line?.direction!==d.id;
  // One column per direction of a batch: wide screens compare them side by
  // side, narrow ones show only the selected column.
  function sheet(batch,d){
    const used=versions(d.id);
    const facts=[["美术风格",d.visual_style],[p.lyrics?.trim()?"歌词落点":"情绪落点",d.lyric_anchor],["声画落点",d.music_cue]].filter(([,v])=>v);
    return `<section class="direction-sheet" data-direction="${esc(d.id)}">
      <header><h2>${esc(d.title)}</h2>${line?.direction===d.id?'<span class="badge succeeded direction-current">当前方案</span>':""}<button class="icon-button" type="button" data-delete title="删除方案" aria-label="删除方案 ${esc(d.title)}"><svg aria-hidden="true"><use href="#i-trash"/></svg></button></header>
      <div class="direction-origin">${used.map(v=>link(url("script?v="+v.n),(v.draft?"继续草稿 V":"查看剧本 V")+v.n)).join(" ")}</div>
      <p class="direction-concept">${esc(d.concept)}</p>
      ${elsewhere(d)?`<div class="v2-tools direction-actions"><button type="button" class="primary" data-elsewhere>在新项目中写</button></div><p role="status" data-away-status></p>`
        :`<form data-adopt>${submit(line?.direction===d.id && used.length?"按此方案重写一稿":"用此方案写剧本")}</form>`}
      <dl>${facts.map(([k,v])=>`<dt>${k}</dt><dd>${esc(v)}</dd>`).join("")}</dl></section>`;
  }
  function showBatch(batch){
    reader.dataset.batch=batch.index;
    reader.innerHTML=`<div class="direction-batch"><p class="direction-batch-head">第 ${batch.index} 批 · ${batch.directions.length} 个方案</p>
      ${batch.song_interpretation?`<details class="direction-interpretation"><summary>本批全曲解读</summary><p>${esc(batch.song_interpretation)}</p></details>`:""}
      <div class="direction-columns">${batch.directions.map(d=>sheet(batch,d)).join("")}</div></div>`;
    for(const column of reader.querySelectorAll("[data-direction]")){
      const d=batch.directions.find(x=>x.id===column.dataset.direction);
      const away=column.querySelector("[data-elsewhere]");
      if(away)away.onclick=async()=>{
        away.disabled=true;
        const status=column.querySelector("[data-away-status]");
        status.textContent="正在复制项目并按此方案写剧本…";
        try{await writeElsewhere(d);}catch(error){status.textContent=error.message;away.disabled=false;}
      };
      bind(column.querySelector("form"),async()=>{
        const updated=await post("script-drafts?expected="+rev(),{direction_id:d.id});
        const version=updated.scripts.length;
        startScriptWrite.add(p.id+"/"+version);
        await go("script?v="+version);
      });
      column.querySelector("[data-delete]").onclick=()=>confirmDelete("删除方案","从列表移除「"+d.title+"」？已采用此方案的剧本会保留原稿。",async()=>{
        const updated=await post("directions/"+d.id+"?expected="+rev(),undefined,"DELETE");
        const index=entries.findIndex(e=>e.direction.id===d.id);
        const next=entries[index+1] || entries[index-1];
        if(next)sessionStorage.setItem(key,next.direction.id);
        if(view.isConnected)await reload(updated);
        return {message:"已删除方案"};
      });
    }
  }
  function select(id){
    const {batch,direction:d}=entries.find(e=>e.direction.id===id) || entries[0];
    if(batch.job_id && batch===batches[0] && !action.hidden && action.textContent==="查看"){
      localStorage.setItem(seenKey,batch.job_id);
      taskBox.hidden=true;
    }
    sessionStorage.setItem(key,d.id);
    picker.value=d.id;
    view.querySelectorAll("[data-choice]").forEach(b=>b.setAttribute("aria-current",String(b.dataset.choice===d.id)));
    if(reader.dataset.batch!==String(batch.index))showBatch(batch);
    for(const column of reader.querySelectorAll("[data-direction]")){
      const selected=column.dataset.direction===d.id;
      column.classList.toggle("is-selected",selected);
      const button=column.querySelector("[data-elsewhere]") || column.querySelector("form button");
      button.classList.toggle("primary",selected);
      button.classList.toggle("secondary",!selected);
    }
  }
  // Clicking anywhere in a column (outside its controls) selects that direction.
  reader.onclick=e=>{
    const column=e.target.closest("[data-direction]");
    if(column && !column.classList.contains("is-selected") && !e.target.closest("button,a,summary,form"))select(column.dataset.direction);
  };
  view.querySelector(".direction-choices").onclick=e=>{
    const button=e.target.closest("[data-choice]");
    if(button)select(button.dataset.choice);
  };
  picker.onchange=()=>select(picker.value);
  if(entries.length){
    select(sessionStorage.getItem(key) || line?.direction);
  }else{
    reader.innerHTML=emptyStep("wand","暂无方案","根据歌曲的听感和歌词生成不同的视觉构想，再选一个写成剧本。",ready?'<button class="primary" data-first>生成方案</button>':link(url("audio"),"去听歌页准备歌词和听感"));
    if(ready)reader.querySelector("[data-first]").onclick=()=>open();
  }
  void poll(epoch);
}
