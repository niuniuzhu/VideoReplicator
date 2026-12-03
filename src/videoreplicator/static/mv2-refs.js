import {emptyStep, img, link, nextStepAction, versionSelect} from "./mv2-forms.js";
import {missingReferenceIndices, referenceSlot, renderScript, scriptSlots} from "./mv2-script.js";
import {bindSlotActions, pickSlot} from "./mv2-slot-actions.js";
import {picturesOf} from "./mv2-materials.js";

function slotCard(s, number, url, state, requirement) {
  const message=!s.asset && state?.name===s.name ? state.message : "";
  const menu = "v2-slot-menu-"+number;
  const caption = `<span class="v2-slot-label"><strong><span data-position>${number}</span> · ${esc(s.name)}</strong>${s.asset?(s.asset.name!==s.name?`<small>${esc(s.asset.name)}</small>`:""):`<small aria-live="polite">${esc(message || "待选图")}</small>`}</span>`;
  const thumb = `<span class="v2-slot-thumb">${s.asset && !s.asset.missing ? img(s.asset) : `<svg aria-hidden="true"><use href="#i-${s.asset?"eye":"plus"}"/></svg>`}</span>`;
  const quick = s.asset ? "" : `<div class="v2-slot-quick"><button type="button" class="primary" data-op="generate">生成图片</button>
    <button type="button" class="secondary" data-op="library">从资产库选</button></div>`;
  const brief = !s.asset && s.description ? `<p class="v2-slot-brief">${esc(s.description.split(/\n\s*\n/)[0])}</p>` : "";
  return `<article class="v2-slot-card${s.asset ? "" : " is-empty"}" data-number="${number}" data-asset="${esc(s.asset?.id || "")}">
    <button type="button" class="icon-button v2-grip" title="拖动排序" aria-label="移动槽位 ${number} · ${esc(s.name)}"><svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M8 4h2v3H8zm6 0h2v3h-2zM8 11h2v3H8zm6 0h2v3h-2zM8 18h2v3H8zm6 0h2v3h-2z"/></svg></button>
    ${s.asset ? `<a href="${url("refs/"+number)}">${thumb}${caption}</a>`
      : `<button class="v2-empty-slot" popovertarget="${menu}">${thumb}${caption}</button>${quick}${brief}`}
    <button class="icon-button v2-slot-more" popovertarget="${menu}" aria-label="管理槽位 ${number} · ${esc(s.name)}" title="管理槽位"><svg aria-hidden="true"><use href="#i-more"/></svg></button>
    ${s.asset?.missing?'<div class="v2-slot-repair"><span>图片缺失</span><button class="secondary" data-repair>重新选图</button></div>':""}
    <div id="${menu}" popover class="v2-slot-menu">
      <button data-op="generate">生成图片</button><button data-op="upload">上传图片</button>
      <button data-op="library">从资产库选</button><button data-op="move">移到指定位置</button>
      ${s.asset ? '<button data-op="remove">移除当前图片</button>' : ""}
      <button data-op="delete" class="danger">删除槽位</button></div>
    ${requirement>=0?`<button type="button" class="studio-need-detail" data-need-detail="${requirement}">剧本要求</button>`:""}
    <p role="status" hidden></p></article>`;
}

async function showReferenceDetail(view, p, slot, {back, url, current, boardNumber, sharedIndex,
  pick, readPrompt, showSharedImage}) {
  const asset = slot.asset;
  view.innerHTML = `${back}<div class="v2-ref-preview"><section><header class="v2-ref-heading"><h2>${esc(asset.name)}</h2><button class="secondary" data-repick>换图</button></header>
    <figure><a href="/api/mv2/assets/${asset.id}" target="_blank" rel="noopener" aria-label="查看原尺寸图片">${img(asset)}</a>
    ${asset.source === "上传" ? "<figcaption>本地上传，无生图提示词</figcaption>" : ""}</figure></section>
    ${asset.source === "生成" ? `<section><header class="v2-ref-heading"><h3>生图提示词</h3>
    <button class="icon-button" id="copy-ref" title="复制完整提示词" aria-label="复制完整提示词" disabled><svg aria-hidden="true"><use href="#i-copy"/></svg></button>
    <small role="status">正在读取…</small></header><div class="v2-prompt-text"></div></section>` : ""}</div>`;
  view.querySelector("[data-repick]").onclick=pick;
  // Every shot whose prompt names this image, main reference first in each shot list.
  const uses=p.boards.flatMap((board,i)=>board.refs.flatMap((ref,j)=>{
    if(ref.asset.id!==asset.id)return [];
    return board.clips.flatMap((clip,k)=>picturesOf(clip).includes(j+1)
      ?[link(url("board/"+(i+1)+"/"+(k+1)),"分镜 V"+(i+1)+" · 镜 "+(k+1)+(clip.picture===j+1?" · 主参考":""))]:[]);
  }));
  view.insertAdjacentHTML("beforeend",`<section class="studio-uses"><h3>提示词用到这张图的镜头 · ${uses.length}</h3><div class="v2-tools">${uses.join("")||"还没有镜头用到这张图"}</div></section>`);
  if(sharedIndex>=0){
    const panel=document.createElement("details");
    panel.innerHTML=`<summary>分镜 V${boardNumber} 使用的图</summary>`;
    const body=document.createElement("div");
    panel.append(body);
    view.append(panel);
    await showSharedImage(boardNumber,sharedIndex+1,body);
    if(!current())return;
    const links=p.boards[boardNumber-1].clips.flatMap((clip,i)=>clip.picture===sharedIndex+1?[link(url("board/"+boardNumber+"/"+(i+1)),"镜 "+(i+1))]:[]);
    body.insertAdjacentHTML("beforeend",`<div class="v2-tools">主参考镜头 · ${links.join(" ")||"暂无"}</div>`);
  }
  if (asset.source === "生成") {
    const status = view.querySelector(".v2-ref-preview [role=status]");
    try {
      const {prompt} = await readPrompt(asset.id);
      if (!current()) return;
      const text = view.querySelector(".v2-prompt-text");
      const framing=prompt.match(/\r?\n[\t ]*\r?\n(?=\s*\d+:\d+[\s，,]*(?:完整环境设计图|单件道具设计图|横版))/);
      if(framing){
        text.innerHTML=`<p>${esc(prompt.slice(0,framing.index))}</p><details><summary>构图要求</summary><p>${esc(prompt.slice(framing.index+framing[0].length))}</p></details>`;
      }else text.textContent=prompt;
      status.textContent = "";
      const copy = view.querySelector("#copy-ref");
      copy.disabled = false;
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(prompt);
          status.textContent = "已复制完整提示词";
        } catch {
          let field=text.querySelector("textarea");
          if(!field){
            field=document.createElement("textarea");
            field.readOnly=true;
            field.setAttribute("aria-label","完整提示词");
            field.value=prompt;
            text.replaceChildren(field);
          }
          field.focus();
          field.select();
          status.textContent = "已选中全文，请使用系统复制操作";
        }
      };
    } catch (error) { status.textContent = error.message; }
  }
}

export async function renderReferences(view, p, page) {
  const {ver, n, detail, boardNumber, url, go, current, showSharedImage, readPrompt} = page;
  const slots = scriptSlots(p, ver);
  const slot = slots[n - 1];
  const workingBoard=p.boards[boardNumber-1]?.script===ver ? p.boards[boardNumber-1] : null;
  const sharedIndex=s=>workingBoard?.refs.findIndex(r=>r.slot_id ? r.slot_id===s.slot_id :
    r.name===s.name && slots.filter(other=>other.name===s.name).length===1 &&
    workingBoard.refs.filter(other=>other.name===s.name).length===1) ?? -1;
  const back = link(url("refs"), page.backLabel || "‹ 返回准备素材");
  if(slot && detail==="library"){
    view.innerHTML=back;
    return pickSlot(slot, n, page, () => go("refs"));
  }
  if (slot?.asset) {
    return showReferenceDetail(view, p, slot, {back, url, current, boardNumber,
      sharedIndex: sharedIndex(slot), pick: () => pickSlot(slot, n, page), readPrompt, showSharedImage});
  }
  const references=p.scripts[ver-1]?.document?.references || [];
  const cardFor=(slot,i)=>slotCard(slot,i+1,url,page.referenceState(i+1),
    references.findIndex((r,j)=>referenceSlot(slots,r,j+1).index===i));
  const cards=slots.map(cardFor).join("");
  const missing=()=>missingReferenceIndices(slots,references).length;
  const coverage=()=>references.length ? `剧本参考图已齐 ${references.length-missing()}/${references.length}` :
    `${slots.filter(s=>s.asset && !s.asset.missing).length} 张可用`;
  const pending=page.pendingOnly;
  const empty=!ver && !slots.length;
  const heading=empty?emptyStep("image","暂无参考图","参考图用来保持角色、场景和道具的外观一致。可以在这里提前备图，也可以按剧本清单补齐。",
    nextStepAction(p,url)+'<button type="button" class="secondary" id="empty-slot">提前准备参考图</button>'):
    `<header class="v2-ref-heading studio-bar"><div><div class="v2-ref-version"><h2>${esc(page.title || "参考图")}</h2>${ver?versionSelect("剧本",p.scripts,ver):""}</div><span class="muted">${coverage()} · 已用 ${slots.length}/9 个槽位</span></div><div class="v2-tools">
    ${references.length || pending?`<label class="studio-pending-filter"><input type="checkbox" data-pending-filter ${pending?"checked":""}>只看待补（<span data-missing-count>${missing()}</span>）</label>`:""}
    ${references.length?`<button type="button" class="primary" id="generate-all" hidden>生成全部缺图</button><span role="status"></span>`:""}
    ${!pending && slots.length<9?'<button type="button" class="secondary" id="empty-slot"><svg aria-hidden="true"><use href="#i-plus"/></svg>添加空槽位</button>':""}</div></header>`;
  view.innerHTML=`${heading}
    <div data-requirements></div>
    <span data-sort-status role="status"></span>
    ${workingBoard?`<div class="v2-tools"><strong>分镜 V${boardNumber} 共用图</strong>${workingBoard.refs.map((r,i)=>link(url("board/"+boardNumber+"/ref/"+(i+1)),r.name)).join("")}</div>`:""}
    <div class="v2-slot-list" ${pending?"hidden":""}>${cards}</div><input type="file" hidden id="ref-file" accept="image/png,image/jpeg,image/webp">
    <dialog id="ref-form" aria-labelledby="ref-dialog-title"><header class="dialog-heading"><h2 id="ref-dialog-title"></h2>
    <button type="button" class="secondary">关闭</button></header><div data-form></div></dialog>`;
  const versionPicker=view.querySelector(".v2-ref-version select");
  if(versionPicker)versionPicker.onchange=()=>{
    sessionStorage.setItem("mv2-script-" + p.id, versionPicker.value);
    go("refs?v="+versionPicker.value+(pending?"&filter=needs":""));
  };
  const filter=view.querySelector("[data-pending-filter]");
  if(filter)filter.onchange=()=>go("refs?v="+ver+(filter.checked?"&filter=needs":""));
  const requirements=view.querySelector("[data-requirements]");
  const syncNeeds=references.length || pending && !p.scripts[ver-1]?.document
    ? renderScript(requirements,p,ver,{...page,needs:true,batchButton:view.querySelector("#generate-all")}) : null;
  if(pending && !references.length && !requirements.textContent)requirements.textContent="本版剧本暂无参考图需求。";
  bindSlotActions(view, p, slots, page);
  page.onReferenceUpdate((version, project) => {
    if (version !== ver || !current()) return;
    if(empty){if(project)page.reload(project);return;}
    if (project && project.updated >= p.updated) {
      p.updated = project.updated;
      slots.splice(0, slots.length, ...scriptSlots(project, ver));
    }
    const list = view.querySelector(".v2-slot-list");
    slots.forEach((s,i) => {
      const markup = cardFor(s,i);
      const card = list.children[i];
      if (!card) list.insertAdjacentHTML("beforeend",markup);
      else if (card.dataset.asset !== (s.asset?.id || "") ||
               (!s.asset && card.querySelector(".v2-slot-label small")?.textContent !==
                 (page.referenceState(i+1)?.message || "待选图"))) card.outerHTML = markup;
    });
    view.querySelector(".v2-ref-heading .muted").textContent =
      coverage()+" · 已用 "+slots.length+"/9 个槽位";
    const count=view.querySelector("[data-missing-count]");
    if(count)count.textContent=missing();
    syncNeeds?.(project);
    const add=view.querySelector("#empty-slot");
    if(add)add.hidden=slots.length>=9;
  });
  if (slot) view.querySelector(`[data-number="${n}"] .v2-slot-more`)?.click();
}
