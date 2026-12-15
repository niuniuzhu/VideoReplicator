import {readFileDataURL} from "./ui.js";
import {AssetLibrary} from "./catalog.js";
import {api} from "./http.js";
import {icon} from "./app.js";
export function positionPhoto(card,i) {
  card.style.setProperty("--col", i);
  card.style.setProperty("--layer", 10 - i);
  card.dataset.number = i + 1;
}

export function bindPhotoStack(group,gallery,stack,close,showImages) {
  close.onclick = () => {
    showImages(false);
    stack.focus();
  };
  stack.onclick = () => {
    showImages(true);
    gallery.querySelector(".mv-photo:not([hidden]) button")?.focus();
  };
  group.onpointerenter = event => {
    if (event.pointerType === "mouse") showImages(true);
  };
  group.onpointermove = event => {
    const replacement = gallery.querySelector(".mv-replacement");
    if (replacement && !replacement.contains(event.target)) replacement.classList.remove("mv-replacement");
  };
  group.onpointerleave = () => {
    if (!group.querySelector(":focus-visible")) showImages(false);
  };
  group.onfocusout = event => {
    if (event.relatedTarget && !group.contains(event.relatedTarget)) showImages(false);
  };
  group.onkeydown = event => {
    if (event.key === "Escape" && group.classList.contains("expanded")) {
      event.preventDefault();
      showImages(false);
      stack.focus();
    }
  };
}

export function asDataURL(blob) {
  return readFileDataURL(blob, "素材读取失败");
}

export async function readReference(file) {
  const data = await asDataURL(file);
  if (!/^data:image\/(png|jpeg|webp);base64,/.test(data)) {
    throw new Error("请选择 PNG、JPEG 或 WebP 参考图。");
  }
  const preview = new Image();
  preview.src = data;
  try { await preview.decode(); }
  catch { throw new Error("无法读取参考图：" + file.name); }
  return {name:file.name, data};
}

export async function storedBlob(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("读取已保存的素材失败，请重新打开记录。");
  return response.blob();
}

export function bindEditorReferences(review, board, clip, {onChange, syncEditor}) {
  const fixedImages = !!board.script_version;
  const editorStatus = review.querySelector("[data-editor-status]");
  let referencePhotos;
  let replacements;
  let excluded = new Set();
  let readingPhotos = false;
  const photos = review.querySelector("[data-review-photos]");
  const photoGroup = photos.querySelector(".mv-images");
  const photoStack = photos.querySelector(".mv-stack");
  const gallery = photos.querySelector(".mv-gallery");
  const addPhoto = photos.querySelector(".mv-add-photo");
  const addMore = photos.querySelector(".mv-add-photo-more");
  const addFile = photos.querySelector("[data-add-reference-file]");
  function showReviewPhotos(open) {
    const remaining = gallery.querySelectorAll(".mv-photo:not([hidden])").length;
    open = open && remaining > 0;
    photoGroup.classList.toggle("expanded", open);
    photoGroup.classList.toggle("populated", remaining > 0);
    photoStack.hidden = open || !remaining;
    photoStack.setAttribute("aria-expanded", String(open));
    gallery.inert = !open;
    const canAdd = !fixedImages && remaining < 9;
    addPhoto.hidden = !canAdd;
    addPhoto.inert = !open && remaining > 0;
    addMore.hidden = open || !remaining || !canAdd;
    photoGroup.style.setProperty("--cols", remaining + Number(canAdd));
    addPhoto.style.setProperty("--col", remaining);
    const available = Math.max(0, photos.clientWidth - photoGroup.parentElement.offsetWidth);
    photoGroup.style.setProperty("--available-step", available / Math.max(1, remaining + Number(canAdd) - 1) + "px");
  }
  bindPhotoStack(photoGroup,gallery,photoStack,photos.querySelector(".mv-close-images"),showReviewPhotos);
  function updateReferenceSelection(locked) {
    if (!referencePhotos) return;
    for (const control of gallery.querySelectorAll(".mv-photo-change, .mv-photo-remove, input")) control.disabled = locked;
    const remaining = referencePhotos.length - excluded.size;
    photos.querySelector(".mv-image-count").textContent = remaining + " / 9";
    photoStack.setAttribute("aria-label", "展开 " + remaining + " 张参考图");
    addFile.disabled = addMore.disabled = addPhoto.disabled = locked;
    let col = 0;
    for (const row of gallery.children) {
      row.hidden = excluded.has(Number(row.dataset.number));
      if (!row.hidden) {
        row.style.setProperty("--col", col++);
        const remove = row.querySelector("[data-remove-reference]");
        if (!remove) continue;
        remove.disabled = remaining <= 1 || locked;
        remove.title = remaining <= 1 ? "至少保留一张普通参考图" : remove.ariaLabel;
      }
    }
    showReviewPhotos(photoGroup.classList.contains("expanded"));
  }
  async function readPhotos(files, apply) {
    if (!files.length || readingPhotos) return;
    const active = referencePhotos;
    readingPhotos = true;
    syncEditor();
    try {
      const selected = await Promise.all(files.map(readReference));
      if (referencePhotos !== active || !review.open || !review.isConnected) return;
      apply(selected);
      onChange();
      editorStatus.textContent = "";
    } catch (error) {
      if (referencePhotos === active && review.open) editorStatus.textContent = error.message;
    } finally {
      readingPhotos = false;
      syncEditor();
    }
  }
  addPhoto.onclick = addMore.onclick = () => addFile.click();
  addFile.onchange = () => {
    const files = [...addFile.files];
    addFile.value = "";
    if (files.length > 9 - referencePhotos.length + excluded.size) {
      editorStatus.textContent = "最多可添加 9 张参考图。";
      return;
    }
    void readPhotos(files, appendSelected);
  };
  const libraryButton = document.createElement("button");
  libraryButton.type = "button";
  libraryButton.className = "secondary";
  libraryButton.textContent = "从资产库选";
  if (!fixedImages) photos.after(libraryButton);
  libraryButton.onclick = () => {
    const remaining = 9 - referencePhotos.length + excluded.size;
    if (!remaining) { editorStatus.textContent = "最多可使用 9 张参考图"; return; }
    void AssetLibrary.pick("选择本镜参考图",items => {
      appendSelected(items.map(a=>({name:a.name,url:"/api/catalog/"+a.id+"/image"})));
      onChange();
      syncEditor();
    },remaining);
  };
  function appendSelected(selected) {
    let added;
    for (const image of selected) {
      const slot = excluded.size ? Math.min(...excluded) : referencePhotos.length + 1;
      excluded.delete(slot);
      if (slot > referencePhotos.length) referencePhotos.push(image);
      replacements[slot] = image;
      added = createReviewPhoto(image, slot, true);
      const existing = gallery.children[slot-1];
      if (existing) existing.replaceWith(added);
      else gallery.append(added);
    }
    showReviewPhotos(true);
    added.querySelector(".mv-image-zoom").focus();
  }
  function defaultPhotos() {
    const images = board.images.map((image,i) => clip.image_overrides?.[i+1] || image);
    while (clip.image_overrides?.[images.length+1]) images.push(clip.image_overrides[images.length+1]);
    return images;
  }
  function createReviewPhoto(image, slot, replaced = false) {
    const row = document.createElement("div");
    row.className = "mv-photo";
    positionPhoto(row,slot-1);
    const thumb = new Image();
    const showPhoto = asset => {thumb.src = asset.data || asset.url; thumb.alt = asset.name || "";};
    showPhoto(image);
    const zoom = document.createElement("button");
    zoom.type = "button"; zoom.className = "mv-image-zoom";
    zoom.setAttribute("aria-label","查看图 " + slot + " 大图");
    row.title = "图 " + slot;
    zoom.onclick = event => {
      event.preventDefault();
      const large = document.createElement("dialog");
      large.className = "mv-frame-dialog";
      large.innerHTML = '<form method="dialog" class="dialog-heading"><span></span><button class="icon-button" title="关闭" aria-label="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></form>';
      const img = thumb.cloneNode(); img.className = "mv-picture-preview";
      large.append(img); document.body.append(large);
      large.onclose = () => large.remove();
      large.showModal();
    };
    if (fixedImages) {row.append(thumb,zoom); return row;}
    const file = document.createElement("input");
    file.type = "file"; file.accept = "image/png,image/jpeg,image/webp";
    const change = document.createElement("button");
    change.type = "button"; change.className = "mv-photo-change"; change.innerHTML = "<span>替换</span>";
    change.setAttribute("aria-label","更换图 " + slot);
    file.hidden = true;
    change.onclick = () => file.click();
    row.append(thumb,zoom,change,file);
    const remove = document.createElement("button");
    remove.type = "button"; remove.className = "mv-photo-remove"; remove.textContent = "×";
    remove.dataset.removeReference = "";
    remove.title = remove.ariaLabel = "移除图 " + slot;
    remove.onclick = () => {
      excluded.add(slot); updateReferenceSelection(false); onChange();
      gallery.querySelector(".mv-photo:not([hidden]) .mv-image-zoom")?.focus();
    };
    row.append(remove);
    const restore = document.createElement("button");
    restore.type = "button"; restore.className = "mv-photo-remove mv-photo-reset"; restore.textContent = "↶";
    restore.title = restore.ariaLabel = "恢复整版图 " + slot;
    const original = board.images[slot-1];
    restore.hidden = !original || (!replaced && image.url === original.url && !clip.image_overrides?.[slot]);
    file.onchange = () => {
      const selected = [...file.files];
      file.value = "";
      void readPhotos(selected, ([asset]) => {
        replacements[slot] = asset;
        showPhoto(asset);
        restore.hidden = !original;
        row.classList.add("mv-replacement");
      });
    };
    restore.onclick = () => {
      replacements[slot] = null;
      showPhoto(original);
      restore.hidden = true;
      onChange();
    };
    row.append(restore);
    return row;
  }
  async function requestInputs({includeBaseline = false} = {}) {
    const images = {};
    const serialize = async image => ({name:image.name, data:image.data || await asDataURL(await storedBlob(image.url))});
    const defaults = includeBaseline ? defaultPhotos() : [];
    for (const [i,image] of referencePhotos.entries()) {
      const file = replacements[i+1];
      if (file) images[i+1] = await serialize(file);
      else if (file === null) {
        const original = board.images[i];
        images[i+1] = includeBaseline ? null : await serialize(original);
      } else if (includeBaseline && image.url !== defaults[i]?.url)
        images[i+1] = await serialize(image);
    }
    return {images, ...(includeBaseline ? {image_count:referencePhotos.length} : {}), excluded_images:[...excluded]};
  }
  function checkReferences(prompt) {
    const slots = [...new Set([...prompt.value.matchAll(/<Picture ([0-9]+)>/g)].map(match => Number(match[1])))];
    const removed = slots.filter(slot => excluded.has(slot));
    const missing = slots.filter(slot => slot < 1 || slot > referencePhotos.length);
    if (!removed.length && !missing.length) return true;
    const labels = (removed.length ? removed : missing).map(slot => "<Picture " + slot + ">").join("、");
    editorStatus.textContent = removed.length ? "提示词仍引用已移除的参考图：" + labels + "。请重新添加图片，或修改提示词中的图号。" :
      "提示词引用了尚未添加的参考图：" + labels + "。请添加参考图或修改提示词。";
    editorStatus.dataset.referenceError = "true";
    showReviewPhotos(false);
    review.querySelector("[data-prompt-editor]").open = true;
    prompt.focus();
    return false;
  }
  function reset(inputs) {
    referencePhotos = [...inputs.images];
    excluded = new Set(inputs.excluded_images || []);
    replacements = {};
    gallery.replaceChildren(...referencePhotos.map((image,i) => createReviewPhoto(image, i+1)));
    showReviewPhotos(false);
  }
  return {reset, defaultPhotos, checkReferences, updateReferenceSelection, requestInputs,
    get reading() { return readingPhotos; },
    get hasExcluded() { return excluded.size > 0; }};
}
