import {img, link, versionSelect} from "./mv2-forms.js";
import {missingReferenceLabel, scriptSlots} from "./mv2-script.js";
import {bindSlotActions, pickSlot} from "./mv2-slot-actions.js";

function slotCard(s, number, url) {
  const menu = "v2-slot-menu-"+number;
  const caption = `<span class="v2-slot-label"><strong><span data-position>${number}</span> · ${esc(s.name)}</strong>${s.asset?(s.asset.name!==s.name?`<small>${esc(s.asset.name)}</small>`:""):"<small>待选图</small>"}</span>`;
  const thumb = `<span class="v2-slot-thumb">${s.asset && !s.asset.missing ? img(s.asset) : `<svg aria-hidden="true"><use href="#i-${s.asset?"eye":"plus"}"/></svg>`}</span>`;
  return `<article class="v2-slot-card" data-number="${number}">
    <button type="button" class="icon-button v2-grip" title="拖动排序" aria-label="移动槽位 ${number} · ${esc(s.name)}"><svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M8 4h2v3H8zm6 0h2v3h-2zM8 11h2v3H8zm6 0h2v3h-2zM8 18h2v3H8zm6 0h2v3h-2z"/></svg></button>
    ${s.asset ? `<a href="${url("refs/"+number)}">${thumb}${caption}</a>`
      : `<button class="v2-empty-slot" popovertarget="${menu}">${thumb}${caption}</button>`}
    <button class="icon-button v2-slot-more" popovertarget="${menu}" aria-label="管理槽位 ${number} · ${esc(s.name)}" title="管理槽位"><svg aria-hidden="true"><use href="#i-more"/></svg></button>
    ${s.asset?.missing?'<div class="v2-slot-repair"><span>图片缺失</span><button class="secondary" data-repair>重新选图</button></div>':""}
    <div id="${menu}" popover class="v2-slot-menu">
      <button data-op="generate">生成图片</button><button data-op="upload">上传图片</button>
      <button data-op="library">从资产库选</button><button data-op="move">移到指定位置</button>
      ${s.asset ? '<button data-op="remove">移除当前图片</button>' : ""}
      <button data-op="delete" class="danger">删除槽位</button></div>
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
  const uses=p.boards.flatMap((board,i)=>board.refs.flatMap((ref,j)=>{
    if(ref.asset.id!==asset.id)return [];
    return board.clips.flatMap((clip,k)=>clip.picture===j+1?[link(url("board/"+(i+1)+"/"+(k+1)),"分镜 V"+(i+1)+" · 镜 "+(k+1))]:[]);
  }));
  view.insertAdjacentHTML("beforeend",`<section class="studio-uses"><h3>生成分镜时用此图作主参考的镜头</h3><div class="v2-tools">${uses.join("")||"暂无引用镜头"}</div></section>`);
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
  const back = link(url("refs"), "‹ 返回参考图");
  if(slot && detail==="library"){
    view.innerHTML=back;
    return pickSlot(slot, n, page, () => go("refs"));
  }
  if (slot?.asset) {
    return showReferenceDetail(view, p, slot, {back, url, current, boardNumber,
      sharedIndex: sharedIndex(slot), pick: () => pickSlot(slot, n, page), readPrompt, showSharedImage});
  }
  const cards=slots.map((slot,i)=>slotCard(slot,i+1,url)).join("");
  const ready = slots.filter(s=>s.asset && !s.asset.missing).length;
  view.innerHTML = `<header class="v2-ref-heading"><div><div class="v2-ref-version"><h2>参考图</h2>${ver?versionSelect("剧本",p.scripts,ver):""}</div><span class="muted">${ready} 张可用 · 已用 ${slots.length}/9 个槽位</span></div><div class="v2-tools">
    ${p.scripts[ver-1]?.document?.references?.length?link(url("refs/needs"),missingReferenceLabel(slots, p.scripts[ver-1].document.references)):""}
    ${slots.length<9?'<button type="button" class="text-button" id="empty-slot">添加空槽位</button>':""}</div></header>
    <span data-sort-status role="status"></span>
    ${workingBoard?`<div class="v2-tools"><strong>分镜 V${boardNumber} 共用图</strong>${workingBoard.refs.map((r,i)=>link(url("board/"+boardNumber+"/ref/"+(i+1)),r.name)).join("")}</div>`:""}
    <div class="v2-slot-list">${cards}</div><input type="file" hidden id="ref-file" accept="image/png,image/jpeg,image/webp">
    <dialog id="ref-form" aria-labelledby="ref-dialog-title"><header class="dialog-heading"><h2 id="ref-dialog-title"></h2>
    <button type="button" class="secondary">关闭</button></header><div data-form></div></dialog>`;
  const versionPicker=view.querySelector(".v2-ref-version select");
  if(versionPicker)versionPicker.onchange=()=>{
    sessionStorage.setItem("mv2-script-" + p.id, versionPicker.value);
    go("refs");
  };
  bindSlotActions(view, p, slots, page);
  if (slot) view.querySelector(`[data-number="${n}"] .v2-slot-more`)?.click();
}
