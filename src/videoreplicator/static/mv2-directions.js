import {esc} from "./ui.js";
import {post} from "./http.js";
import {action, confirmDelete, poll} from "./app.js";
import {bind, emptyStep, link, submit} from "./mv2-forms.js";
import {startScriptWrite} from "./mv2-script.js";

// 方案: one flat list of directions, newest first. Each generation run asks for a
// chosen number of directions in one MV format (个人演唱, 叙事…), or lets the director
// recommend the format; runs are still stored together because scripts read their
// shared song interpretation, but the page does not group by them.
const COUNTS = [1, 2, 3, 4, 5, 6];
const AUTO = "auto";

export async function renderDirections(view,p,{post,go,url,reload,current,line,writeElsewhere,tree,formats:loadFormats}){
  // Formats whose prompt file is broken are left out and listed, so the rest stay usable.
  let formats=[], problems=[], labels={};
  try{({formats,problems,direction_fields:labels}=await loadFormats());}catch{}
  const label=(key,fallback)=>labels?.[key] || fallback;
  if(!current())return;
  const formatName=key=>formats.find(f=>f.key===key)?.label || "";
  const runs=(p.direction_batches || []).map(b=>({...b,directions:b.directions.filter(d=>!d.deleted)}));
  const entries=runs.slice().reverse().flatMap(run=>run.directions.map(direction=>({run,direction})));
  const ready=p.lyrics_ready!==false && p.listening && p.song_structure;
  const versions=id=>p.scripts.flatMap((s,i)=>s.direction_id===id?[{n:i+1,draft:s.draft}]:[]);
  const countKey="mv2-direction-count";
  let count=Number(localStorage.getItem(countKey));
  if(!COUNTS.includes(count))count=3;
  const formatKey="mv2-direction-format";
  let format=localStorage.getItem(formatKey);
  if(format!==AUTO && !formats.some(f=>f.key===format))format=AUTO;
  const formatChoice=(key,label,summary)=>`<label><input type="radio" name="format" value="${key}"${key===format?" checked":""}><span><b>${esc(label)}</b><small>${esc(summary)}</small></span></label>`;
  view.innerHTML=`<section class="direction-library"><nav class="direction-index" aria-label="方案目录">
    <header><h2>候选方案</h2><span data-total></span><span class="direction-unread-count" data-unread-count hidden></span>
      <button type="button" class="text-button" data-select-mode aria-pressed="false" hidden>选择</button>
      ${ready?`<button type="button" class="icon-button" data-generate aria-label="生成方案" title="生成方案"><svg aria-hidden="true"><use href="#i-plus"/></svg></button>`:""}</header>
    ${!ready && entries.length?`<p class="direction-blocked muted" role="note">歌曲分析未完成，暂不能生成新方案。${link(url("audio"),"去歌曲")}</p>`:""}
    <div class="direction-task" hidden><span role="status"></span> <button class="secondary" type="button" hidden></button></div>
    <div class="direction-bulk" hidden><span role="status" data-picked></span>
      <button type="button" class="text-button" data-pick-all>全选</button>
      <button type="button" class="secondary danger" data-delete-picked disabled>删除</button></div>
    <label class="direction-picker" hidden>选择方案<select></select></label>
    <div class="direction-choices"></div></nav>
    <article class="direction-reading"></article>
    <dialog class="studio-draft-dialog direction-dialog" aria-labelledby="direction-title"><header class="dialog-heading"><h2 id="direction-title">生成方案</h2><button type="button" class="icon-button" data-close title="关闭" aria-label="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></header><form>
    ${formats.length?`<fieldset class="direction-formats"><legend>MV 类型</legend>
      ${formatChoice(AUTO,"让导演推荐","根据歌曲判断适合的类型，再按这个类型出方案")}
      ${formats.map(f=>formatChoice(f.key,f.label,f.summary)).join("")}</fieldset>`:""}
    ${problems.length?`<div class="direction-format-problems" role="note"><p>${problems.length} 个类型的提示词文件有误，暂不可用。修正 prompts 目录中的文件后刷新页面即可恢复。</p>
      <ul>${problems.map(x=>`<li>${esc(x.message)}</li>`).join("")}</ul></div>`:""}
    <fieldset class="direction-count"><legend>方案数量</legend><div class="studio-seg">${COUNTS.map(n=>
      `<label><input type="radio" name="count" value="${n}"${n===count?" checked":""}><span>${n}</span></label>`).join("")}</div></fieldset>
    <label>创作要求（可选）<textarea name="instruction" maxlength="20000" placeholder="留空，根据歌曲构思。"></textarea></label>
    <div class="dialog-actions"><button type="button" class="secondary" data-cancel>取消</button>${submit("生成 "+count+" 个方案")}</div><p role="status"></p></form></dialog></section>`;
  const reader=view.querySelector(".direction-reading"),picker=view.querySelector(".direction-picker select");
  const list=view.querySelector(".direction-choices"),bulk=view.querySelector(".direction-bulk");
  const modeButton=view.querySelector("[data-select-mode]");
  const dialog=view.querySelector("dialog"),cancel=dialog.querySelector("[data-cancel]");
  dialog.querySelector("[data-close]").onclick=()=>cancel.click();
  const form=dialog.querySelector("form"),submitButton=form.querySelector("[type=submit]");
  const key="mv2-direction-reader-"+p.id, rev=()=>encodeURIComponent(p.updated);
  const taskBox=view.querySelector(".direction-task"),action=taskBox.querySelector("button");
  const seenKey="mv2-direction-task-seen-"+p.id;
  const readKey="mv2-direction-read-"+p.id;
  const readIds=new Set();
  try{
    const saved=JSON.parse(localStorage.getItem(readKey) || "[]");
    if(Array.isArray(saved))saved.forEach(id=>readIds.add(id));
  }catch{}
  if(line?.direction)readIds.add(line.direction);
  for(const s of p.scripts || [])if(s.direction_id)readIds.add(s.direction_id);
  const isUnread=id=>!readIds.has(id);
  function saveRead(){
    try{
      const valid=new Set(entries.map(e=>e.direction.id));
      const kept=[...readIds].filter(id=>valid.has(id));
      localStorage.setItem(readKey,JSON.stringify(kept));
    }catch{}
  }
  function paintUnreadSummary(){
    const count=entries.filter(e=>isUnread(e.direction.id)).length;
    const badge=view.querySelector("[data-unread-count]");
    badge.hidden=!count;
    badge.textContent=count?count+" 未读":"";
  }
  const picked=new Set();
  let timer, epoch=0, selecting=false, shown="";

  function paintList(){
    view.querySelector("[data-total]").textContent=entries.length;
    list.innerHTML=entries.map(({run,direction:d})=>{
      const brief=run.instruction?.trim();
      const unread=isUnread(d.id);
      const tag=line?.direction===d.id?"<small>当前</small>":unread?'<small class="direction-unread-tag">未读</small>':"";
      return `<div class="direction-row">
      <input type="checkbox" value="${esc(d.id)}" aria-label="选中 ${esc(d.title)}"${picked.has(d.id)?" checked":""}${selecting?"":" hidden"}>
      <button type="button" data-choice="${esc(d.id)}" aria-current="${d.id===shown}" data-unread="${unread}"><span class="direction-row-text"><strong class="direction-row-title">${unread?'<span class="direction-unread-dot" aria-hidden="true"></span>':""}<span>${esc(d.title)}</span></strong>${formatName(d.format)?`<span>${esc(formatName(d.format))}</span>`:""}${brief?`<span class="direction-row-brief" title="${esc(brief)}">${esc(brief)}</span>`:""}</span>${tag}</button></div>`;
    }).join("");
    picker.innerHTML=entries.map(({direction:d})=>`<option value="${esc(d.id)}">${isUnread(d.id)?"● ":""}${esc(d.title)}</option>`).join("");
    picker.value=shown;
    picker.closest("label").hidden=!entries.length;
    modeButton.hidden=!entries.length;
    paintUnreadSummary();
    paintBulk();
  }
  function paintBulk(){
    bulk.hidden=!selecting;
    modeButton.setAttribute("aria-pressed",String(selecting));
    modeButton.textContent=selecting?"完成":"选择";
    bulk.querySelector("[data-picked]").textContent=picked.size?"已选 "+picked.size+" 个":"勾选要删除的方案";
    bulk.querySelector("[data-pick-all]").textContent=picked.size===entries.length?"全不选":"全选";
    bulk.querySelector("[data-delete-picked]").disabled=!picked.size;
  }
  function setSelecting(on){
    selecting=on;
    view.querySelector(".direction-library").classList.toggle("is-selecting",on);
    if(!on)picked.clear();
    for(const box of list.querySelectorAll("input"))box.hidden=!on;
    if(!on)for(const box of list.querySelectorAll("input"))box.checked=false;
    paintBulk();
  }

  const open=(instruction="",chosen)=>{
    form.elements.instruction.value=instruction;
    if(chosen && form.elements.format)form.elements.format.value=chosen;
    dialog.querySelector("[role=status]").textContent="";
    dialog.showModal();
    form.elements.instruction.focus();
  };
  if(ready)view.querySelector("[data-generate]").onclick=()=>open();
  cancel.onclick=()=>dialog.close();
  form.addEventListener("change",event=>{
    if(event.target.name==="format"){
      format=event.target.value;
      localStorage.setItem(formatKey,format);
      return;
    }
    if(event.target.name!=="count")return;
    count=Number(event.target.value);
    localStorage.setItem(countKey,count);
    submitButton.textContent="生成 "+count+" 个方案";
  });

  function showTask(task){
    const busy=["queued","running"].includes(task?.status);
    for(const button of view.querySelectorAll("[data-generate],[data-first]"))button.disabled=busy;
    taskBox.hidden=!task;
    action.hidden=true;
    const message=taskBox.querySelector("[role=status]");
    if(!task)return;
    const n=task.count || 3;
    if(busy){
      const kind=task.format===AUTO?"（先判断类型）":formatName(task.format)?"「"+formatName(task.format)+"」":"";
      message.textContent=(task.status==="queued"?"已排队，等待生成 ":"正在生成 ")+n+" 个"+kind+"方案…";
      return;
    }
    if(task.status==="succeeded"){
      const run=task.batch && {...task.batch,directions:task.batch.directions.filter(d=>!d.deleted)};
      taskBox.hidden=true;
      if(!run?.directions.length)return;
      if(!runs.some(r=>r.job_id===task.id)){
        runs.push(run);
        entries.unshift(...run.directions.map(direction=>({run,direction})));
        paintList();
      }
      // A finished run opens in the reader once, so new directions need no extra click.
      if(localStorage.getItem(seenKey)!==task.id){
        localStorage.setItem(seenKey,task.id);
        select(run.directions[0].id);
      }
      return;
    }
    message.textContent=task.error || "生成任务已中断，可重试。";
    action.textContent="重试";
    action.onclick=()=>open(task.instruction,task.format);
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
  bind(form,async f=>{
    cancel.disabled=true;
    dialog.oncancel=e=>e.preventDefault();
    try{
      const task=await post("directions?expected="+rev(),{instruction:f.get("instruction"),count:Number(f.get("count")),
        ...(f.get("format")?{format:f.get("format")}:{})});
      dialog.close();
      if(current()){
        clearTimeout(timer);
        showTask(task);
        void poll(++epoch);
      }
    }finally{cancel.disabled=false;dialog.oncancel=null;}
  });

  async function removeDirections(ids){
    const updated=await post("directions/delete?expected="+rev(),{ids});
    const remaining=entries.filter(e=>!ids.includes(e.direction.id));
    const index=entries.findIndex(e=>e.direction.id===shown);
    const next=ids.includes(shown) ? (entries.slice(index+1).find(e=>!ids.includes(e.direction.id)) || remaining.at(-1)) : null;
    if(next)sessionStorage.setItem(key,next.direction.id);
    if(view.isConnected)await reload(updated);
    return {message:ids.length===1?"已删除方案":"已删除 "+ids.length+" 个方案"};
  }

  // One project, one idea: with a script written, another idea goes to a new project.
  const elsewhere=d=>writeElsewhere && line?.direction!==d.id;
  // What the current script has built on it, as "12 张参考图和 2 次切镜"; "" when nothing.
  const detached=n=>{
    const s=p.scripts[n-1];
    const pictures=s && !s.draft && tree ? tree.refs(n).usable : 0;
    const cuts=tree ? tree.boardsOf(n).length : 0;
    return [pictures && " "+pictures+" 张参考图", cuts && " "+cuts+" 次切镜（含已拍的成片）"].filter(Boolean).join("和");
  };
  function show(run,d){
    const used=versions(d.id);
    // Format fields read as a compact grid; the shared facts keep the label list below it.
    const facets=(d.facets || []).filter(f=>f.text);
    const facts=[...(d.performance_share?[[label("performance_share","表演占比"),"约 "+d.performance_share+"%，其余为叙事"]]:[]),
      [label("look","画面面貌"),d.look],[p.lyrics?.trim()?label("lyric_anchor","歌词落点"):"情绪落点",d.lyric_anchor],
      [label("music_cue","声画落点"),d.music_cue]].filter(([,v])=>v);
    const kind=formatName(d.format);
    const pick=run.recommendation?.format===d.format && run.recommendation.reason;
    const instruction=run.instruction?.trim();
    const timeline=d.timeline?.length?`<section class="direction-timeline" aria-labelledby="timeline-${esc(d.id)}"><h3 id="timeline-${esc(d.id)}">时间轴</h3>
      <ol>${d.timeline.map(t=>`<li><span class="studio-time">${esc(t.time_range)}</span><b>${esc(t.part)}</b><p>${esc(t.plan)}</p></li>`).join("")}</ol></section>`:"";
    reader.innerHTML=`<section class="direction-sheet" data-direction="${esc(d.id)}">
      ${kind?`<p class="direction-kind">${esc(kind)}${pick?"<span> · 导演推荐</span>":""}</p>`:""}
      <header><h2>${esc(d.title)}</h2>${line?.direction===d.id?'<span class="badge succeeded direction-current">当前方案</span>':""}<button class="icon-button" type="button" data-delete title="删除方案" aria-label="删除方案 ${esc(d.title)}"><svg aria-hidden="true"><use href="#i-trash"/></svg></button></header>
      ${pick?`<p class="direction-why">${esc(pick)}</p>`:""}
      <div class="direction-origin">${used.map(v=>link(url("script?v="+v.n),(v.draft?"继续第 "+v.n+" 稿草稿":"查看第 "+v.n+" 稿"))).join(" ")}</div>
      ${instruction?`<div class="direction-instruction"><span class="direction-instruction-label">创作要求</span><p>${esc(instruction)}</p></div>`:""}
      <p class="direction-concept">${esc(d.concept)}</p>
      ${elsewhere(d)?`<div class="v2-tools direction-actions"><button type="button" class="secondary" data-elsewhere>在新项目中写</button></div><p role="status" data-away-status></p>`
        :`<form data-adopt>${line?.direction===d.id && used.length?'<button class="secondary" type="submit">按此方案重写一稿</button>':submit("用此方案写剧本")}</form>`}
      ${facets.length?`<dl class="direction-facets">${facets.map(f=>`<div><dt>${esc(f.label)}</dt><dd>${esc(f.text)}</dd></div>`).join("")}</dl>`:""}
      <dl class="direction-facts">${facts.map(([k,v])=>`<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
      ${timeline}
      ${run.song_interpretation?`<details class="direction-interpretation"><summary>${esc(label("song_interpretation","全曲解读"))}</summary><p>${esc(run.song_interpretation)}</p></details>`:""}</section>`;
    const away=reader.querySelector("[data-elsewhere]");
    if(away)away.onclick=()=>{
      confirmDelete(
        "在新项目中写剧本",
        `当前项目已有剧本。确认复制出新项目「${p.name} · ${d.title}」（保留歌曲与方案）并立即生成剧本吗？原项目不受影响。`,
        async () => {
          away.disabled=true;
          const status=reader.querySelector("[data-away-status]");
          status.textContent="正在复制项目并按此方案写剧本…";
          try{await writeElsewhere(d);return {message:"已创建新项目并开始写剧本"};}
          catch(error){status.textContent=error.message;away.disabled=false;throw error;}
        },
        "复制并写剧本",
        "取消",
        "primary",
      );
    };
    const rewrite=async()=>{
      const updated=await post("script-drafts?expected="+rev(),{direction_id:d.id});
      const version=updated.scripts.length;
      startScriptWrite.add(p.id+"/"+version);
      await go("script?v="+version);
    };
    const adopt=reader.querySelector("form[data-adopt]");
    bind(adopt,rewrite);
    // A new script starts with no pictures or shot lists, so the line after 剧本 empties; say so first.
    const loses=adopt && line?.direction===d.id && line.script ? detached(line.script) : "";
    if(loses)adopt.onsubmit=event=>{
      event.preventDefault();
      confirmDelete("按此方案重写一稿",
        `新的一稿会成为当前剧本，参考图、分镜、拍摄和成片都从空白开始：当前稿的${loses}不会带过去。原稿连同这些内容都留在剧本「历史」里，随时可以切回。`,
        async()=>{await rewrite();return {message:""};}, "开始重写", "取消", "primary");
    };
    reader.querySelector("[data-delete]").onclick=()=>confirmDelete("删除方案","从列表移除「"+d.title+"」？已采用此方案的剧本会保留原稿。此操作不可撤销。",()=>removeDirections([d.id]));
  }
  function select(id){
    const {run,direction:d}=entries.find(e=>e.direction.id===id) || entries[0];
    shown=d.id;
    sessionStorage.setItem(key,d.id);
    if(isUnread(d.id)){
      readIds.add(d.id);
      saveRead();
      const btn=list.querySelector(`[data-choice="${CSS.escape(d.id)}"]`);
      if(btn){
        btn.dataset.unread="false";
        btn.querySelector(".direction-unread-dot")?.remove();
        btn.querySelector(".direction-unread-tag")?.remove();
      }
      const opt=picker.querySelector(`option[value="${CSS.escape(d.id)}"]`);
      if(opt)opt.textContent=d.title;
      paintUnreadSummary();
    }
    picker.value=d.id;
    list.querySelectorAll("[data-choice]").forEach(b=>b.setAttribute("aria-current",String(b.dataset.choice===d.id)));
    show(run,d);
  }

  list.onclick=e=>{
    const button=e.target.closest("[data-choice]");
    if(!button)return;
    if(!selecting)return select(button.dataset.choice);
    // While choosing, a row toggles its checkbox.
    const box=button.previousElementSibling;
    box.checked=!box.checked;
    box.dispatchEvent(new Event("change",{bubbles:true}));
  };
  list.onchange=e=>{
    if(e.target.type!=="checkbox")return;
    if(e.target.checked)picked.add(e.target.value); else picked.delete(e.target.value);
    paintBulk();
  };
  modeButton.onclick=()=>setSelecting(!selecting);
  bulk.querySelector("[data-pick-all]").onclick=()=>{
    const all=picked.size!==entries.length;
    picked.clear();
    if(all)entries.forEach(e=>picked.add(e.direction.id));
    for(const box of list.querySelectorAll("input"))box.checked=all;
    paintBulk();
  };
  bulk.querySelector("[data-delete-picked]").onclick=()=>{
    const ids=[...picked];
    const used=ids.filter(id=>versions(id).length).length;
    confirmDelete("删除方案","删除选中的 "+ids.length+" 个方案？"+(used?"其中 "+used+" 个已写过剧本，剧本会保留原稿。":"")+"此操作不可撤销。",()=>removeDirections(ids));
  };
  picker.onchange=()=>select(picker.value);

  paintList();
  if(entries.length){
    select(sessionStorage.getItem(key) || line?.direction);
  }else{
    reader.innerHTML=emptyStep("wand","暂无方案","根据歌曲的听感和歌词生成不同的视觉构想，再选一个写成剧本。",ready?'<button class="primary" data-first>生成方案</button>':link(url("audio"),"去听歌页准备歌词和听感"));
    if(ready)reader.querySelector("[data-first]").onclick=()=>open();
  }
  void poll(epoch);
}
