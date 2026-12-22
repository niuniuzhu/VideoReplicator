import {shotNumber} from "./ui.js";
import {AssetLibrary} from "./catalog.js";
import {api, apiResponse} from "./http.js";
import {icon, notice} from "./app.js";
import {asDataURL} from "./mv-editor.js";

export function openBoardImage(board, path, applySnapshot, returnFocus, {index, sharedSlot, afterShared} = {}) {
  const single = index !== undefined;
  const clip = single ? board.clips[index] : null;
  const expected = clip?.edit_number || 0;
  const dialog = document.createElement("dialog");
  dialog.id = "mv-board-image";
  dialog.setAttribute("aria-labelledby", "mv-board-image-title");
  dialog.innerHTML = `<div class="dialog-heading"><h2 id="mv-board-image-title">替换参考图</h2>
      <button type="button" class="icon-button" data-close aria-label="关闭" title="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></div>
    <select aria-label="要替换的参考图"></select>
    <div class="mv-image-comparison">
      <figure><img alt="当前参考图"><figcaption>当前图片</figcaption></figure>
      <button type="button" class="secondary" data-pick aria-label="选择新图">
        <span>${icon("upload")}<img alt="新参考图预览" hidden></span><span data-name>选择新图</span></button>
    </div>
    <button class="secondary" data-catalog>从资产库选</button>
    <input type="file" accept="image/png,image/jpeg,image/webp" hidden>
    <p class="muted" data-impact aria-live="polite"></p>
    <p data-error role="alert" hidden></p>
    <div class="dialog-actions"><button type="button" class="secondary" data-cancel>取消</button>
      <button type="button" class="primary" data-save disabled>确认替换</button></div>`;
  const slot = dialog.querySelector("select");
  const title = dialog.querySelector("h2");
  if(single || sharedSlot) title.textContent = single ? "换本镜参考图" : "替换共用图";
  const originals = board.images.slice();
  originals.forEach((image, i) => slot.add(new Option(`图 ${i + 1} · ${image.name}`, i + 1)));
  if(single || sharedSlot){
    slot.value = clip?.picture || sharedSlot;
    slot.hidden = true;
  }
  const input = dialog.querySelector("input");
  const pick = dialog.querySelector("[data-pick]");
  const preview = pick.querySelector("img");
  const save = dialog.querySelector("[data-save]");
  const cancel = dialog.querySelector("[data-cancel]");
  const closeBtn = dialog.querySelector("[data-close]");
  const error = dialog.querySelector("[data-error]");
  const only = document.createElement("button");
  only.className="secondary";
  only.textContent="只换图";
  only.disabled=true;
  if(single)save.before(only);
  let affected=[];
  const saveLabel=()=>single?"换图并更新描述":sharedSlot?"替换这 "+affected.length+" 镜的图":"确认替换";
  let upload, read = 0, saving = false;
  function showSlot() {
    read++;
    upload = null;
    input.value = "";
    save.disabled = only.disabled = true;
    error.hidden = preview.hidden = true;
    pick.querySelector("svg").removeAttribute("hidden");
    pick.querySelector("[data-name]").textContent = "选择新图";
    dialog.querySelector("figure img").src = (clip?.image_overrides?.[slot.value] || originals[slot.selectedIndex]).url;
    affected=board.clips.flatMap((c,i)=>c.image_overrides?.[slot.value] || c.excluded_images?.includes(Number(slot.value)) ? [] : [i]);
    dialog.querySelector("[data-impact]").textContent = single ? "只改镜 "+shotNumber(index) :
      (affected.length?"影响镜 "+affected.map(shotNumber).join("、"):"没有镜头用到这张图");
    if(!single && !sharedSlot){
      const custom=board.clips.filter(c=>c.image_overrides?.[slot.value]).length;
      dialog.querySelector("[data-impact]").textContent=(board.clips.length-custom)+" 镜跟随替换"+(custom?" · "+custom+" 镜保留单独设置":"");
    }
    save.textContent=saveLabel();
  }
  slot.onchange = showSlot;
  pick.onclick = () => input.click();
  dialog.querySelector("[data-catalog]").onclick=()=>AssetLibrary.pick("替换图 "+slot.value,async ([a])=>{
    showSlot();
    upload={catalog:a.id,name:a.name};
    preview.src="/api/catalog/"+a.id+"/image";
    preview.hidden=true;
    await preview.decode();
    preview.hidden=false;
    pick.querySelector("[data-name]").textContent=a.name;
    only.disabled=save.disabled=false;
  });
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    showSlot();
    const attempt = read;
    try {
      if (file.size > 24 * 1024 ** 2) throw new Error("图片过大，请缩小后再试");
      const data = await asDataURL(file);
      const image = new Image();
      image.src = data;
      await image.decode();
      if (read !== attempt || !dialog.open) return;
      upload = {data, name:file.name};
      preview.src = data;
      preview.hidden = false;
      pick.querySelector("svg").setAttribute("hidden", "");
      pick.querySelector("[data-name]").textContent = file.name;
      only.disabled=save.disabled = false;
    } catch (e) {
      if (read !== attempt) return;
      error.textContent = e.name === "EncodingError" ? "无法读取图片，请重新选择。" : e.message;
      error.hidden = false;
    }
  };
  save.onclick = only.onclick = async event => {
    if (!upload || saving) return;
    saving = true;
    const rewrite=single && event.currentTarget===save;
    const catalog=dialog.querySelector("[data-catalog]");
    only.disabled=catalog.disabled=save.disabled = pick.disabled = slot.disabled = cancel.disabled = closeBtn.disabled = true;
    save.textContent = "正在替换…";
    error.hidden = true;
    try {
      if(upload.catalog){
        const response=await apiResponse("/catalog/"+upload.catalog+"/image",{cache:"no-store"}).catch(()=>{throw Error("缺失资产，请重新选图");});
        upload.data=await asDataURL(await response.blob());
      }
      if(single){
        const images={[slot.value]:{name:upload.name,data:upload.data}};
        const args={expected,images,excluded_images:(clip.excluded_images||[]).filter(n=>n!==Number(slot.value))};
        const updated=rewrite ? await updateShotDescription(path,index,args) : await api(path+"/clips/"+index,{
          method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({...args,prompt:clip.revisions?.at(-1) || clip.prompt})});
        if(dialog.open){applySnapshot(updated);dialog.close();notice("本镜已更新");}
        return;
      }
      const snapshot = await api(path + "/images/" + slot.value, {method:"PUT",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({data:upload.data,name:upload.name, expected_url:originals[slot.selectedIndex].url,
          ...(sharedSlot?{expected_shots:affected}:{})})});
      if (!dialog.open) return;
      applySnapshot(snapshot);
      dialog.close();
      afterShared?.(snapshot,affected);
      notice("参考图已更新");
    } catch (e) {
      error.textContent = e.message;
      error.hidden = false;
    } finally {
      saving = false;
      only.disabled=catalog.disabled=save.disabled = pick.disabled = slot.disabled = cancel.disabled = closeBtn.disabled = false;
      save.textContent = saveLabel();
    }
  };
  cancel.onclick = closeBtn.onclick = () => dialog.close();
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  const leave = () => dialog.close();
  window.addEventListener("hashchange", leave, {once:true});
  dialog.onclose = () => {
    window.removeEventListener("hashchange", leave);
    dialog.remove();
    if (returnFocus?.isConnected) returnFocus.focus({preventScroll:true});
  };
  showSlot();
  document.body.append(dialog);
  dialog.showModal();
}

export async function updateShotDescription(path,index,args){
  const result=await api(path+"/clips/"+index+"/rewrite",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({...args,update_description:true,requirements:"根据当前参考图更新开场画面和完整提示词。opening 写实际首帧；保留时长、剧情、音乐落点和相邻镜衔接。"})});
  return result.clip;
}
