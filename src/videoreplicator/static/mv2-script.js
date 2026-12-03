import {bind, emptyStep, img, link, referenceFormat, submit} from "./mv2-forms.js";

export function scriptSlots(project, version) {
  return project.slots.filter(slot => slot.script === (version || 1));
}

export function referenceSlot(slots, ref, number){
  const matches=s=>s.reference && number ? s.reference===number : s.name===ref.name && s.description===ref.description;
  const pending=slots.findIndex(s=>matches(s) && (!s.asset || s.asset.missing));
  const used=slots.findIndex(s=>matches(s) && s.asset && !s.asset.missing);
  const index=used>=0?used:pending;
  const full=pending<0 && slots.length>=9;
  const label=used>=0?"生成备选图":"生成缺图";
  return {pending,index,full,label,hasImage:used>=0};
}

export function missingReferenceIndices(slots, references) {
  return references.flatMap((ref, i) => referenceSlot(slots, ref, i+1).hasImage ? [] : [i]);
}

function bindScriptEditor(view, edit, draftKey, panels, groupCount) {
  const advanced = view.querySelector(".v2-edit");
  let activeEditor;

  function editState(button, label, icon) {
    button.title = label;
    button.setAttribute("aria-label", label);
    button.querySelector("use").setAttribute("href", "#i-" + icon);
  }

  function endInline() {
    if (!activeEditor) return;
    advanced.append(edit);
    activeEditor.reading.hidden = false;
    const {button} = activeEditor;
    editState(button, button.dataset.actionLabel, "edit");
    activeEditor = null;
  }

  if (!edit) return endInline;
  const draft = JSON.parse(sessionStorage.getItem(draftKey) || "{}");
  const status = edit.querySelector("[data-draft]");
  for (const [name, value] of Object.entries(draft)) {
    const field = edit.elements.namedItem(name);
    if (field) field.value = value;
  }
  if (Object.keys(draft).length) {
    advanced.open = !panels;
    status.textContent = "已恢复本版草稿";
  }
  edit.oninput = ({target}) => {
    if (!target.name) return;
    draft[target.name] = target.value;
    sessionStorage.setItem(draftKey, JSON.stringify(draft));
    status.textContent = "草稿已暂存";
  };

  if (groupCount) {
    const picker = edit.querySelector(".v2-group-picker select");
    function choose(group) {
      const value = String(group);
      sessionStorage.setItem(draftKey + "-group", value);
      picker.value = value;
      edit.querySelectorAll("[data-fields]").forEach(el => el.hidden = el.dataset.fields !== value);
      edit.querySelectorAll("[data-group]").forEach(button =>
        button.setAttribute("aria-pressed", String(button.dataset.group === value)));
    }
    picker.onchange = () => choose(picker.value);
    delegateClicks(edit.querySelector("nav"), {"[data-group]": button => choose(button.dataset.group)});
    edit.addEventListener("invalid", ({target}) => {
      const group = target.closest("[data-fields]");
      if (group) choose(group.dataset.fields);
    }, true);
    choose(Math.min(groupCount - 1, Number(sessionStorage.getItem(draftKey + "-group")) || 0));
  }

  delegateClicks(view.querySelector(".v2-script-text"), {
    "[data-edit-group]": button => {
      const wasOpen = activeEditor?.button === button;
      endInline();
      if (wasOpen) return;
      const container = button.closest("header").parentElement;
      const reading = container.querySelector("[data-reading]");
      edit.querySelector(`[data-group="${button.dataset.editGroup}"]`)?.click();
      container.querySelector("[data-inline]").append(edit);
      reading.hidden = true;
      activeEditor = {button, reading};
      editState(button, "返回阅读", "back");
      const field = edit.querySelector('[data-fields]:not([hidden]) textarea[name$=".narrative"], [data-fields]:not([hidden]) textarea, textarea[name="text"]');
      field?.focus({preventScroll:true});
    },
  });
  return endInline;
}

function bindReferenceGeneration(view, p, ver, references, {post, slotRevision, referenceProgress, pendingOnly, current, referenceState, batchButton}) {
  if (!batchButton) return;
  let slots = scriptSlots(p, ver);
  let choices = p.scripts[ver-1].dependency_choices || {};
  const choiceFor = (i,edge,j) => edge.sources.length===1 ? edge.sources[0] : choices[(i+1)+"."+j];
  function generationOrder(indices){
    const ordered=new Set();
    function add(i){
      if(ordered.has(i))return;
      for(const [j,edge] of (references[i].dependencies || []).entries()){
        const n=choiceFor(i,edge,j);
        if(!n)throw Error("请在「"+references[i].name+"」确认引用对象："+edge.use);
        if(!referenceSlot(slots,references[n-1],n).hasImage)add(n-1);
      }
      ordered.add(i);
    }
    indices.forEach(add);
    return [...ordered];
  }
  let generating=false;
  function refreshReferenceActions(){
    const missing=missingReferenceIndices(slots,references).length;
    const active=slots.some((_,i)=>["正在生成…","正在保存图片…"].includes(referenceState(i+1)?.message));
    batchButton.disabled=generating || active || !missing;
    batchButton.hidden=!missing;
    view.querySelector("[data-complete]").hidden=!pendingOnly || !!missing;
    view.querySelector("[data-capacity]").hidden=!pendingOnly || !missing || slots.length<9;

    batchButton.textContent="生成全部缺图（"+missing+"）";
    references.forEach((r,i)=>{
      const item=view.querySelector(`[data-ref-item="${i}"]`);
      const deps=item.querySelector("[data-dependencies]");
      if(deps){
        deps.replaceChildren();
        for(const [j,edge] of (r.dependencies || []).entries()){
          const label=document.createElement("label");
          if(edge.sources.length===1){
            label.textContent="引用 · "+references[edge.sources[0]-1].name+" · "+edge.use;
          }else{
            label.textContent=edge.use;
            const select=document.createElement("select");
            select.add(new Option("请选择引用对象",""));
            edge.sources.forEach(n=>select.add(new Option(references[n-1].name,String(n))));
            select.value=choiceFor(i,edge,j)||"";
            select.disabled=generating || active;
            if(!select.value)item.querySelector("details").open=true;
            select.onchange=async()=>{
              if(!select.value)return;
              generating=true;
              const n=select.value;
              refreshReferenceActions();
              try{
                const updated=await post("scripts/"+ver+"/dependencies/"+(i+1)+"/"+(j+1)+"/"+n+slotRevision(),{},"PUT");
                choices=updated.scripts[ver-1].dependency_choices;
                p.updated=updated.updated;
              }catch(err){batchButton.nextElementSibling.textContent=err.message;}
              finally{generating=false;refreshReferenceActions();}
            };
            label.append(select);
          }
          deps.append(label);
        }
      }
      const {index,full,hasImage}=referenceSlot(slots,r,i+1);
      const inDetails=item.closest("[data-need-dialog]")?.open;
      item.hidden=!inDetails && (pendingOnly ? hasImage : index>=0);
      item.querySelector("#use-ref-"+i).hidden=hasImage;
      item.querySelectorAll(".v2-tools button").forEach(button=>button.disabled=generating || active || full);
      const progress=index>=0 && referenceState(index+1);
      if(progress?.message)item.querySelector("[role=status]").textContent=progress.message;

    });
  }
  refreshReferenceActions();

  async function saveImage(i,body,message){
    const ref=references[i];
    let number=referenceSlot(slots,ref,i+1).pending+1;
    let added;
    try{
      if(!number){
        added=await post("slots"+slotRevision(),{script:ver,reference:i+1,name:ref.name,description:ref.description});
        p.updated=added.updated;
        slots=scriptSlots(added,ver);
        number=slots.length;
      }
      referenceProgress(p.id,ver,number,ref.name,message,added);
      const updated=await post("slots/"+number+slotRevision(),body);
      p.updated=updated.updated;
      slots=scriptSlots(updated,ver);
      referenceProgress(p.id,ver,number,ref.name,"",updated);
      return number;
    }catch(error){
      if(number)referenceProgress(p.id,ver,number,ref.name,error.message);
      throw error;
    }
  }

  async function generateReferences(indices,batch){
    if(generating)return;
    generating=true;
    refreshReferenceActions();
    const summary=batchButton.nextElementSibling;
    let done=0;
    const slotFor=i=>referenceSlot(slots, references[i], i+1);
    const free=9-slots.length;
    try {
      if(p.supports_reference_dependencies && references.length>1 && references.some(ref=>ref.dependencies==null)){
        const updated=await post("scripts/"+ver+"/dependencies"+slotRevision(),{});
        p.updated=updated.updated;
        updated.scripts[ver-1].document.references.forEach((r,i)=>references[i].dependencies=r.dependencies);
        refreshReferenceActions();
      }
      indices=generationOrder(indices);
      const existing=indices.filter(i=>slotFor(i).hasImage);
      const required = indices.filter(i => slotFor(i).pending < 0).length;
      if(batch || existing.length || required>free){
        const dialog=view.querySelector("#ref-batch-confirm");

        const names=existing.map(i=>references[i].name).join("、");
        const reused=existing.filter(i=>slotFor(i).pending>=0).length;
        dialog.querySelector("p").textContent=[
          names && `已有图片：${names}。`,
          existing.length>reused && "为已有图片重新生成时，每项新增一个槽位，原图保留。",
          reused>0 && `其中 ${reused} 项可复用上次未完成的空槽位。`,
          `本次需要新增 ${required} 个槽位，剩余 ${free} 个。`,
          required>free && "槽位不足，无法全部生成。"
        ].filter(Boolean).join("");
        dialog.querySelector('[data-choice="all"]').disabled=required>free;
        dialog.returnValue="cancel";
        dialog.onclick=e=>{const choice=e.target.closest("[data-choice]");if(choice)dialog.close(choice.dataset.choice);};
        const closed=new Promise(resolve=>dialog.addEventListener("close",resolve,{once:true}));
        dialog.showModal();
        await closed;
        if(dialog.returnValue!=="all")return;
      }
      for(const i of indices){
        const r=references[i];
        const status=view.querySelector(`#use-ref-${i} [role=status]`);
        if(batch)summary.textContent=`正在生成 ${done+1}/${indices.length} · ${r.name}`;
        status.textContent="正在生成参考图…";
        try{
          const number=await saveImage(i,{script:ver,instruction:r.description},"正在生成…");
          status.textContent="已生成，保存在槽位 "+number;
          done++;
        }catch(error){
          status.textContent=error.message;
          if(batch){
            summary.textContent=`已完成 ${done}/${indices.length}，${r.name}：${error.message}`;
          }
          return;
        }
      }
      if(batch)summary.textContent=`已生成 ${done} 张参考图`;
    }catch(error){summary.textContent=error.message;}finally{
      generating=false;
      refreshReferenceActions();
    }
  }
  batchButton.onclick=()=>generateReferences(missingReferenceIndices(slots, references),true);
  references.forEach((_,i)=>{
    const form=view.querySelector("#use-ref-"+i);
    form.onsubmit=event=>{
      event.preventDefault();
      void generateReferences([i],false);
    };
    const row=form.closest("[data-ref-item]");
    const ref=references[i];
    async function applyImage(body){
      if(!current() || generating)return;
      generating=true;
      refreshReferenceActions();
      const status=form.querySelector("[role=status]");
      status.textContent="正在保存图片…";
      try{
        await saveImage(i,body,"正在保存图片…");
      }catch(error){
        status.textContent=error.message;
        throw error;
      }finally{generating=false;refreshReferenceActions();}
    }
    row.querySelector("[data-library]").onclick=()=>AssetLibrary.pick("为「"+ref.name+"」选择参考图",([asset])=>applyImage({asset:asset.id}));
    const file=row.querySelector("input[type=file]");
    row.querySelector("[data-upload]").onclick=()=>{file.value="";file.click();};
    file.onchange=async()=>{
      const selected=file.files[0];
      if(!selected)return;
      try{await applyImage({upload:{name:selected.name,data:await readFileDataURL(selected)}});}
      catch(error){form.querySelector("[role=status]").textContent=error.message;}
    };

  });
  return project=>{
    if(project)slots=scriptSlots(project,ver);
    refreshReferenceActions();
  };
}

export function renderScript(view, p, ver, page) {
    const {key, needs, params, post, go, url}=page;
    const slots = scriptSlots(p, ver);
    view.innerHTML="";
    if(!p.listening){view.innerHTML+='<p class="muted">生成剧本需要歌曲的听感分析。</p>'+link(url("audio"),p.song?"去生成听感":"去上传歌曲");return;}
    // The step head carries the title, the version picker and the next step.
    if(!ver || p.scripts[ver-1].draft){
      view.innerHTML=`<div class="studio-script-layout"><article class="v2-script-main"><div data-draft-body></div></article></div>`;
      const body=view.querySelector("[data-draft-body]");
      if(!ver)body.innerHTML=p.lyrics_ready===false?link(url("audio"),"去听歌页识别歌词"):link(url("directions"),"去选方案");
      else renderDraft(body,p,ver,{post,go,url});
      return;
    }
    const text = ver ? p.scripts[ver-1].text : "";
    const prose = text.split(/^(【[^【】\n]+】)\s*$/m).map((part, i) => i % 2
      ? `<h3>${esc(part.slice(1,-1))}</h3>`
      : (part.trim() ? `<p class="v2-prose">${esc(part.trim())}</p>` : "")).join("");
    const doc = p.scripts[ver-1]?.document;
    const labels = ["采用的方案","段落剧本","参考图清单"];
    const fieldNames = {title:"标题",concept:"导演构想",visual_style:"美术风格",time_range:"时间范围",narrative:"段落内容",category:"类别",name:"素材名称",description:"槽位描述"};
    const editFields = (record,path) => Object.entries(record).filter(([k])=>Object.hasOwn(fieldNames,k) && (k!=="time_range" || record.time_range) && !(k==="category" && record.subject_type)).map(([k,v])=>
      `<label>${fieldNames[k]}${k==="category" ? `<select name="${path}.${k}">${["角色","场景","道具"].map(c=>`<option ${c===v?"selected":""}>${c}</option>`).join("")}</select>` :
        ["title","name","time_range"].includes(k) ? `<input ${k==="title" && path.startsWith("sections.")?"":"required"} name="${path}.${k}" value="${esc(v)}">` :
        `<textarea required name="${path}.${k}">${esc(v)}</textarea>`}</label>`).join("");
    const sectionTitles = (doc?.sections || []).map((section, index) => {
      const title = section.title?.trim();
      const opening = section.narrative.trim().split(/[，。！？；\n]/, 1)[0];
      const excerpt = opening.length > 16 ? opening.slice(0,16) + "…" : opening;
      const label = title && !/^段落\s*\d+$/.test(title) ? title : excerpt;
      return [shotNumber(index), label].filter(Boolean).join(" · ");
    });
    const groups = doc ? [
      ["方案",doc.director,"director"],
      ...doc.sections.map((r,i)=>[[r.time_range,sectionTitles[i]].filter(Boolean).join(" · "),r,"sections."+i]),
      ...doc.references.map((r,i)=>["参考图 · "+r.name,r,"references."+i])
    ] : [];
    const editor = doc ? `<div class="v2-edit-layout"><nav aria-label="编辑目录">${groups.map(([title],i)=>`<button type="button" data-group="${i}">${esc(title)}</button>`).join("")}</nav><section><label class="v2-group-picker">编辑内容<select>${groups.map(([title],i)=>`<option value="${i}">${esc(title)}</option>`).join("")}</select></label>${groups.map(([title,r,path],i)=>`<div data-fields="${i}"><h3>${esc(title)}</h3>${editFields(r,path)}</div>`).join("")}</section></div>` :
      `<label>剧本正文<textarea required maxlength="20000" name="text">${esc(text)}</textarea></label>`;
    const paragraph = v=>`<p class="v2-prose">${esc(v)}</p>`;
    const legacy = text.match(/^\s*【导演方案】\s*([\s\S]*?)【段落剧本】\s*([\s\S]*?)【(?:建议参考图|参考图)】\s*([\s\S]*)$/);
    const sections=doc?.sections||[];
    const editButton=(label,group,id="")=>`<button type="button" class="icon-button" ${id?`id="${id}"`:""} data-edit-group="${group}" data-action-label="${label}" title="${label}" aria-label="${label}"><svg aria-hidden="true"><use href="#i-edit"/></svg></button>`;
    const sectionMenu=sections.length?`<label class="studio-chapters">定位段落<select data-chapter>${sections.map((r,i)=>`<option value="${i}">${esc(sectionTitles[i])}</option>`).join("")}</select></label>`:"";
    const sectionReader = `<div class="v2-story-reader">${sectionMenu}${sections.map((r,i)=>`<section tabindex="-1">
      <header class="v2-ref-heading"><h3>${esc(sectionTitles[i])}</h3>${editButton("编辑本段",i+1)}${r.time_range?`<small>${esc(r.time_range)}</small>`:""}</header>
      <p class="v2-prose" data-reading>${esc(r.narrative)}</p><div data-inline></div></section>`).join("")}</div>`;
    const references = doc?.references ?? (legacy?.[3]?.trim() || "").split(/\n(?=\s*\d+[.、．]\s*)/).filter(Boolean).map((line,i)=>{
      const content=line.trim().replace(/^\d+[.、．]\s*/,"");
      const match=content.match(/^([^：:\n]{1,50})[：:]([\s\S]+)$/);
      return {name:match?.[1] || "参考图 "+(i+1),description:match?.[2] || content};
    });
    const refReader = !references.length ? "<p>本版剧本暂无参考图。</p>" : needs && doc ? `
      <p data-capacity hidden>9 个槽位已用完。 ${link(url("refs?v="+ver),"查看槽位")}</p>
      <div data-complete hidden class="v2-tools"><strong>本版剧本参考图已齐</strong><button type="button" class="secondary" data-board-next>继续生成分镜</button></div>
      <dialog id="ref-batch-confirm" aria-labelledby="ref-batch-title"><h2 id="ref-batch-title">确认生成参考图</h2><p></p><div class="v2-tools"><button type="button" class="secondary" data-choice="cancel" autofocus>取消</button><button type="button" class="primary" data-choice="all">继续生成</button></div></dialog>
      ${references.map((r,i)=>`<article class="studio-need" data-ref-item="${i}">
        <details><summary><strong>${esc(r.name)}</strong> <small>${esc(r.category)}</small></summary>
        <header class="v2-ref-heading">${referenceFormat(r)}${editButton("编辑素材",1+sections.length+i)}</header>
        <div data-reading><p class="v2-prose">${esc(r.description)}</p><div data-dependencies></div></div><div data-inline></div></details>
        <p class="studio-need-brief">${esc(r.description.split(/[。\n]/)[0])}</p>
        <form id="use-ref-${i}"><div class="v2-tools"><button class="secondary">生成缺图</button>
        <button type="button" class="secondary" data-upload>上传图片</button><button type="button" class="secondary" data-library>从资产库选</button></div>
        <input hidden type="file" accept="image/png,image/jpeg,image/webp"><span role="status"></span></form></article>`).join("")}` : `<div class="v2-section-layout" data-ref-reader>
      <nav aria-label="素材目录"><h3>素材目录</h3>${references.map((r,i)=>`<button type="button" data-ref-index="${i}"><span>${esc(r.name)}</span><small>${esc(r.category)}</small></button>`).join("")}</nav>
      <div><label class="v2-section-picker">选择素材<select>${references.map((r,i)=>`<option value="${i}">${esc([r.category,r.name].filter(Boolean).join(" · "))}</option>`).join("")}</select></label>
      ${references.map((r,i)=>{
        const {index:slot,full,label}=referenceSlot(slots, r, i+1);
        const blocks=r.description.trim().split(/\r?\n\s*\n/);
        const framingStart=r.layout && r.aspect_ratio
          ? blocks.findIndex((block,index)=>index>0 && block.trimStart().startsWith(r.aspect_ratio)) : -1;
        const framing=framingStart>0 ? blocks.splice(framingStart) : [];
        return `<section data-ref-item="${i}" hidden><header class="v2-ref-heading"><h3>${esc(r.name)}</h3>${editButton(doc?"编辑素材":"编辑剧本原文",1+sections.length+i)}
          <div class="v2-ref-meta">${referenceFormat(r) || (r.category?`<small>${esc(r.category)}</small>`:"")}${slot>=0?link(url("refs/"+(slot+1)+"?v="+ver+"&from=script"),"已用于槽位 "+(slot+1)):""}</div></header>
          <div data-reading><div class="studio-ref-match"></div><div data-dependencies></div>${blocks.map(paragraph).join("")}${framing.length?`<details><summary>构图要求</summary>${framing.map(paragraph).join("")}</details>`:""}
          ${doc?`<div class="v2-tools"><form id="use-ref-${i}"><button class="secondary" ${full?"disabled":""}>${label}</button><span role="status"></span></form></div>` :""}</div><div data-inline></div></section>`;
      }).join("")}</div></div>`;
    const record=p.scripts[ver-1];
    const adopted=record.adopted_direction || (p.direction_batches || []).flatMap(b=>b.directions).find(d=>d.id===record.direction_id);
    const sourceInfo=adopted?`<details class="direction-source"><summary>方案原稿 · ${esc(adopted.title)}</summary>${[adopted.concept,adopted.visual_style,adopted.lyric_anchor,adopted.music_cue,record.song_interpretation].filter(Boolean).map(paragraph).join("")}</details>`:"";
    const panels = doc ? [
      `<div class="studio-director-reader"><header class="v2-ref-heading"><h3>${esc(doc.director.title)}</h3>${editButton("编辑导演方案",0)}</header><div data-reading>${paragraph(doc.director.concept)}<section class="director-style"><h4>美术风格</h4>${paragraph(doc.director.visual_style)}</section></div><div data-inline></div>${sourceInfo}</div>`,
      sectionReader,
      needs ? refReader : ""
    ] : legacy && [0,1,2].map(i=>i===2?refReader:`<header class="v2-ref-heading"><h3>${labels[i]}</h3>${editButton("编辑剧本原文",0)}</header><div data-reading>${paragraph(legacy[i+1].trim())}</div><div data-inline></div>`);
    const requestedSection=Number(params.get("section"));
    const hasSection=!needs && Number.isInteger(requestedSection) && requestedSection>0 && requestedSection<=sections.length;
    // Reference images are prepared in the 参考图 step; the script reads alongside its direction.
    const modes=[["read","段落剧本"],["direction","方案"]];
    const toolbar = needs ? "" : `<div class="script-reading-tools" role="group" aria-label="阅读视图">${modes.map(([mode,label])=>
      `<button type="button" data-reading-mode="${mode}">${label}</button>`).join("")}</div>`;
    const tabs = needs && doc ? refReader : panels ? toolbar + panels.map((html,i)=>
      `<section id="doc-panel-${i}" aria-label="${labels[i]}" tabindex="-1" hidden>${html}</section>`).join("") : prose;
    const kicker = doc && !needs ? `<span class="muted">${sections.length} 段 · 需要 ${references.length} 张参考图</span>` : "";
    view.innerHTML = `<div class="studio-script-layout${needs ? " is-needs" : ""}">
      <article class="v2-script-main">${kicker ? `<div class="v2-script-head">${kicker}</div>` : ""}
      <details class="v2-edit" ${panels?"hidden":""}><summary>编辑此版</summary>
        <form id="edit">${submit("保存修改")}<span data-draft role="status"></span>${editor}</form></details><div class="v2-script-text">${tabs}</div></article></div>`;
    const edit=view.querySelector("#edit"), draftKey=key+"-draft-"+ver;
    let syncNeeds;
    const chapter=view.querySelector("[data-chapter]");
    if(chapter)chapter.onchange=()=>view.querySelectorAll(".v2-story-reader>section")[chapter.selectedIndex].focus();
    if(needs && doc){
      view.classList.add("studio-needs");
      const dialog=document.createElement("dialog");
      dialog.dataset.needDialog="";
      dialog.setAttribute("aria-label","剧本参考图要求");
      dialog.innerHTML='<button type="button" class="secondary">关闭</button>';
      view.querySelector(".v2-script-text").append(dialog);
      dialog.querySelector("button").onclick=()=>dialog.close();
      const listView=view.parentElement;
      listView?.querySelector(".v2-slot-list").addEventListener("click",event=>{
        const button=event.target.closest("[data-need-detail]");
        if(!button)return;
        const row=view.querySelector(`[data-ref-item="${button.dataset.needDetail}"]`);
        const parent=row.parentElement;
        const next=row.nextSibling;
        dialog.append(row);
        row.hidden=false;
        row.querySelector("details").open=true;
        dialog.showModal();
        dialog.addEventListener("close",()=>{
          endInline();
          parent.insertBefore(row,next);
          row.querySelector("details").open=false;
          syncNeeds?.();
        },{once:true});
      });
      view.querySelector("[data-board-next]")?.addEventListener("click",()=>document.querySelector("#prep-board-title")?.focus());
    }
    const endInline = bindScriptEditor(view, edit, draftKey, panels, groups.length);
    const refReaderView=view.querySelector("[data-ref-reader]");
    if(refReaderView){
      const refKey=key+"-reference-"+ver;
      const selector=refReaderView.querySelector("select");
      const entries=refReaderView.querySelectorAll("[data-ref-item]");
      const buttons=refReaderView.querySelectorAll("[data-ref-index]");
      function selectRef(i){
        endInline();
        selector.value=String(i);
        entries.forEach((item,j)=>item.hidden=i!==j);
        buttons.forEach((button,j)=>button.setAttribute("aria-pressed",String(i===j)));
        sessionStorage.setItem(refKey,i);
      }
      delegateClicks(refReaderView.querySelector("nav"), {
        "[data-ref-index]": button => selectRef(Number(button.dataset.refIndex)),
      });
      selector.onchange=()=>selectRef(selector.selectedIndex);
      selectRef(Math.max(0,Math.min(entries.length-1,Number(sessionStorage.getItem(refKey))||0)));
    }
    // Edits change this script in place; its images stay and shot lists note what changed.
    const save=async body=>{await post("scripts/"+ver+"?expected="+encodeURIComponent(p.updated),body,"PUT");sessionStorage.removeItem(draftKey);await go(needs?"refs":"script?v="+ver);};
    if (panels) {
      if(needs){
        if(!doc)view.querySelector("#doc-panel-2").hidden=false;
      }else{
        const section=view.querySelector(".v2-script-text");
        const buttons=[...section.querySelectorAll("[data-reading-mode]")];
        const wide=matchMedia("(min-width: 1360px)");
        const extraWide=matchMedia("(min-width: 2200px)");
        const preferenceKey=key+"-reading-mode";
        let mode=hasSection?"read":localStorage.getItem(preferenceKey)||"read";
        if(!modes.some(([m])=>m===mode))mode="read";
        let readingOffset=0;
        function update(){
          const current=mode;
          const split=wide.matches && current!=="read";
          section.classList.toggle("is-split",split);
          section.classList.toggle("is-triple",current==="both");
          section.querySelector("#doc-panel-1").hidden=!split && current!=="read";
          section.querySelector("#doc-panel-0").hidden=current!=="both" && current!=="direction";
          section.querySelector("#doc-panel-2").hidden=current!=="both" && current!=="refs";
          for(const button of buttons){
            button.hidden=button.dataset.readingMode==="both" && !extraWide.matches;
            button.setAttribute("aria-pressed",String(button.dataset.readingMode===current));
          }
        }
        for(const button of buttons)button.onclick=()=>{
          const next=button.dataset.readingMode;
          if(next===mode)return;
          if(!wide.matches && mode==="read")readingOffset=window.scrollY;
          endInline();
          mode=next;
          localStorage.setItem(preferenceKey,mode);
          update();
          if(!wide.matches){
            if(mode==="read")window.scrollTo(0,readingOffset);
            else section.scrollIntoView({block:"start"});
          }
        };
        function resize(){
          if(section.isConnected)update();
          else{
            wide.removeEventListener("change",resize);
            extraWide.removeEventListener("change",resize);
          }
        }
        wide.addEventListener("change",resize);
        extraWide.addEventListener("change",resize);
        update();
      }
      if(hasSection){
        chapter.selectedIndex=requestedSection-1;
        const target=view.querySelectorAll(".v2-story-reader>section")[requestedSection-1];
        target.focus({preventScroll:true});
        target.scrollIntoView({block:"start"});
      }
      if (doc && needs) syncNeeds=bindReferenceGeneration(view,p,ver,references,page);
    }
    bind(edit,f=>{
      if(!doc)return save({text:f.get("text")});
      const updated=structuredClone(doc);
      for(const [path,value] of f){
        const fields=path.split("."), field=fields.pop();
        fields.reduce((obj,k)=>obj[k],updated)[field]=value;
      }
      return save({document:updated});
    });
    return syncNeeds;
}

export const startScriptWrite=new Set();
const pendingScriptWrites=new Map();

function renderDraft(view,p,ver,{post,go,url}){
  const draft=p.scripts[ver-1], direction=draft.adopted_direction;
  if(!direction){
    view.innerHTML=emptyStep("wand","这稿草稿没有方案","剧本按方案来写。请在方案页选一个方案。",
      `<a class="primary" href="${esc(url("directions"))}">去方案页</a>`);
    return;
  }
  view.innerHTML=`<h3>${esc(direction.title)}</h3><p class="v2-prose">${esc(direction.concept)}</p>
    <form><button type="submit" class="primary">按此方案写剧本</button><p role="status"></p></form>`;
  const form=view.querySelector("form"), key=p.id+"/"+ver;
  bind(form,async()=>{
    form.querySelector("[role=status]").textContent="正在按所选方案写剧本…";
    let request=pendingScriptWrites.get(key);
    if(!request){
      request=post("scripts?version="+ver+"&expected="+encodeURIComponent(p.updated),{direction_id:draft.direction_id});
      pendingScriptWrites.set(key,request);
    }
    try{await request;if(view.isConnected)await go("script?v="+ver);}
    finally{if(pendingScriptWrites.get(key)===request)pendingScriptWrites.delete(key);}
  });
  if(startScriptWrite.delete(key) || pendingScriptWrites.has(key))form.requestSubmit();
}
