import {asDataURL} from "./mv-editor.js";

export function openBoardImage(board, path, applySnapshot, returnFocus) {
  const dialog = document.createElement("dialog");
  dialog.id = "mv-board-image";
  dialog.setAttribute("aria-labelledby", "mv-board-image-title");
  dialog.innerHTML = `<div class="dialog-heading"><h2 id="mv-board-image-title">替换本版参考图</h2>
    <span class="muted">V${board.number}</span></div>
    <select aria-label="要替换的参考图"></select>
    <div class="mv-image-comparison">
      <figure><img alt="当前参考图"><figcaption>当前图片</figcaption></figure>
      <button type="button" class="secondary" data-pick aria-label="选择新图">
        <span>${icon("upload")}<img alt="新参考图预览" hidden></span><span data-name>选择新图</span></button>
    </div>
    <input type="file" accept="image/png,image/jpeg,image/webp" hidden>
    <p class="muted" data-impact aria-live="polite"></p>
    <p data-error role="alert" hidden></p>
    <div class="dialog-actions"><button type="button" class="secondary" data-cancel>取消</button>
      <button type="button" class="primary" data-save disabled>确认替换</button></div>`;
  const slot = dialog.querySelector("select");
  const originals = board.images.slice();
  originals.forEach((image, i) => slot.add(new Option(`图 ${i + 1} · ${image.name}`, i + 1)));
  const input = dialog.querySelector("input");
  const pick = dialog.querySelector("[data-pick]");
  const preview = pick.querySelector("img");
  const save = dialog.querySelector("[data-save]");
  const cancel = dialog.querySelector("[data-cancel]");
  const error = dialog.querySelector("[data-error]");
  let upload, read = 0, saving = false;
  function showSlot() {
    read++;
    upload = null;
    input.value = "";
    save.disabled = true;
    error.hidden = preview.hidden = true;
    pick.querySelector("svg").removeAttribute("hidden");
    pick.querySelector("[data-name]").textContent = "选择新图";
    dialog.querySelector("figure img").src = originals[slot.selectedIndex].url;
    const custom = board.clips.filter(clip => clip.image_overrides?.[slot.value]).length;
    dialog.querySelector("[data-impact]").textContent = `${board.clips.length - custom} 镜跟随替换` +
      (custom ? ` · ${custom} 镜保留单独设置` : "") + "。已有成片和进行中的任务保留原图。";
  }
  slot.onchange = showSlot;
  pick.onclick = () => input.click();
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
      save.disabled = false;
    } catch (e) {
      if (read !== attempt) return;
      error.textContent = e.name === "EncodingError" ? "无法读取图片，请重新选择。" : e.message;
      error.hidden = false;
    }
  };
  save.onclick = async () => {
    if (!upload || saving) return;
    saving = true;
    save.disabled = pick.disabled = slot.disabled = cancel.disabled = true;
    save.textContent = "正在替换…";
    error.hidden = true;
    try {
      const snapshot = await api(path + "/images/" + slot.value, {method:"PUT",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({...upload, expected_url:originals[slot.selectedIndex].url})});
      if (!dialog.open) return;
      applySnapshot(snapshot);
      dialog.close();
      notice("本版图 " + slot.value + " 已更新。");
    } catch (e) {
      error.textContent = e.message;
      error.hidden = false;
    } finally {
      saving = false;
      save.disabled = pick.disabled = slot.disabled = cancel.disabled = false;
      save.textContent = "确认替换";
    }
  };
  cancel.onclick = () => dialog.close();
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
