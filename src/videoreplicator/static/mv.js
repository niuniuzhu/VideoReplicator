import {displayBoard, mvElement as get} from "./mv-results.js";
import {createMVTasks} from "./mv-tasks.js";
import {asDataURL, storedBlob, bindPhotoStack, positionPhoto} from "./mv-editor.js";


const workspacePage = location.pathname === "/mv-workspace" ||
  (location.pathname === "/static/index.html" && new URLSearchParams(location.search).has("workspace"));
if (workspacePage && !location.hash) history.replaceState(null, "", "#mv");

const images = [];
const stack = get("stack");
const gallery = get("gallery");
const add = get("add");
const group = get("images");
const audio = get("audio");
let song;
let savedSong;
let currentRecord = null;
const tasks = createMVTasks(() => currentRecord, refreshRecords);
let viewGeneration = 0;
let recordsRequest = 0;
let expanded = false;
let nameEditing = false;
let nameSaving = false;
let nameBeforeEdit = "";

const row = group.closest(".mv-row");
function showImages(open) {
  expanded = open && images.length > 0;
  if (!expanded) gallery.querySelector(".mv-replacement")?.classList.remove("mv-replacement");
  group.classList.toggle("expanded", expanded);
  group.classList.toggle("populated", images.length > 0);
  stack.hidden = !images.length || expanded;
  stack.setAttribute("aria-expanded", String(expanded));
  gallery.inert = !expanded;
  add.hidden = images.length >= 9;
  add.inert = images.length > 0 && !expanded;
  get("add-more").hidden = expanded || !images.length || add.hidden;
}


function layout() {
  get("image-count").textContent = images.length + " / 9";
  images.forEach((card, i) => {
    positionPhoto(card,i);
    card.title = "<Picture " + (i + 1) + "> " + card.firstChild.alt;
    const change = card.querySelector(".mv-photo-change");
    change.title = change.ariaLabel = (currentRecord ? "为新版分镜替换图 " : "替换参考图 ") + (i + 1) + "：" + card.firstChild.alt;
    card.lastChild.setAttribute("aria-label", "移除参考图 " + (i + 1) + "：" + card.firstChild.alt);
  });
  add.style.setProperty("--col", images.length);
  const slots = Math.min(9, images.length + 1);
  const available = Math.max(0, row.clientWidth - group.parentElement.offsetWidth);
  group.style.setProperty("--cols", slots);
  group.style.setProperty("--available-step", available / Math.max(1, slots - 1) + "px");
  stack.setAttribute("aria-label", "展开 " + images.length + " 张参考图");
  showImages(expanded);
}

new ResizeObserver(layout).observe(row);

function appendPhoto(file, savedUrl) {
  const card = document.createElement("div");
  card.className = "mv-photo";
  const img = document.createElement("img");
  img.alt = file.name;
  img.onerror = () => {
    const index = images.indexOf(card);
    if (index < 0 || card.firstChild !== img) return;
    if(savedUrl){img.alt="缺失资产 · "+file.name;validate();return;}
    images.splice(index, 1);
    card.remove();
    layout();
    notice("无法预览图片：" + file.name, true);
  };
  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = get("image-input").accept;
  picker.hidden = true;
  const change = document.createElement("button");
  change.type = "button";
  change.className = "mv-photo-change";
  change.innerHTML = currentRecord ? "<span>为新版换图</span>" : "<span>替换</span>";
  change.onclick = () => picker.click();
  picker.onchange = async () => {
    const replacement = picker.files[0];
    picker.value = "";
    if (!replacement || change.disabled) return;
    if (!/\.(png|jpe?g|webp)$/i.test(replacement.name)) return notice("请选择 PNG、JPEG 或 WebP 参考图。", true);
    change.disabled = true;
    try {
      const asset = await AssetLibrary.uploadFile(replacement);
      if (!images.includes(card)) return;
      const preview = new Image();
      preview.alt = replacement.name;
      preview.src = "/api/catalog/"+asset.id+"/image";
      await preview.decode();
      if(!images.includes(card))return;
      card.firstChild.replaceWith(preview);
      layout();
      notice(currentRecord ? "参考图已替换，生成新版本分镜后生效。" : "参考图已替换。");
    } catch {
      if (images.includes(card)) notice("无法读取这张图片，已保留原参考图。", true);
    } finally {
      change.disabled = false;
    }
  };
  const remove = document.createElement("button");
  remove.className = "mv-photo-remove";
  remove.type = "button";
  remove.textContent = "×";
  remove.onclick = event => {
    const index = images.indexOf(card);
    images.splice(index, 1);
    card.remove();
    layout();
    if (event.detail) images[index]?.classList.add("mv-replacement");
    else (images[index]?.lastChild || images.at(-1)?.lastChild || add).focus();
  };
  card.append(img, change, picker, remove);
  gallery.append(card);
  images.push(card);
  if (savedUrl) img.src = savedUrl;
  else AssetLibrary.uploadFile(file).then(asset=>{
    img.src="/api/catalog/"+asset.id+"/image";
  }).catch(error=>{
    const index=images.indexOf(card);
    if(index>=0){images.splice(index,1);card.remove();layout();validate();}
    notice(error.message,true);
  });
}

bindPhotoStack(group,gallery,stack,get("close-images"),showImages);
document.addEventListener("pointerdown", event => {
  if (expanded && !group.contains(event.target)) showImages(false);
});
get("catalog").onclick=()=>{
  const limit=9-images.length;
  if(limit<1)return notice("最多可添加 9 张参考图",true);
  void AssetLibrary.pick("选择 MV 参考图",async selected=>{
    if(images.length+selected.length>9)throw Error("最多可添加 9 张参考图");
    for(const a of selected)appendPhoto({name:a.name},"/api/catalog/"+a.id+"/image");
    layout();validate();
  },limit);
};
add.onclick = get("add-more").onclick = () => get("image-input").click();
get("image-input").onchange = event => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (!files.length) return;
  if (images.length + files.length > 9) return notice("最多可添加 9 张参考图。", true);
  if (files.some(file => !/\.(png|jpe?g|webp)$/i.test(file.name)))
    return notice("请选择 PNG、JPEG 或 WebP 参考图。", true);
  files.forEach(file => appendPhoto(file));
  layout();
  validate();
};

function validate() {
  const seed = get("seed").value.trim();
  get("seed-value").textContent = seed || "随机";
  let message = "";
  if (seed && (!/^\d{1,20}$/.test(seed) || BigInt(seed) > 18446744073709551615n))
    message = "种子须为 0 至 18446744073709551615 的整数，留空则随机。";
  get("feedback").textContent = message;
  return !message;
}
get("seed").oninput = validate;
const shotMenu = get("shot-menu");
const strategy = get("strategy");
const strategyInfo = get("strategy-info");
strategyInfo.onkeydown = event => {
  if (event.key === "Escape" && strategyInfo.open) {
    strategyInfo.open = false;
    strategyInfo.querySelector("summary").focus();
  }
};
document.addEventListener("pointerdown", event => {
  if (strategyInfo.open && !strategyInfo.contains(event.target)) strategyInfo.open = false;
});
get("audio-add").onclick = get("audio-change").onclick = () => get("audio-input").click();
get("audio-input").onchange = event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  if (!/\.(mp3|wav|flac)$/i.test(file.name)) return notice("请选择 MP3、WAV 或 FLAC 歌曲。", true);
  if (audio.src.startsWith("blob:")) URL.revokeObjectURL(audio.src);
  get("analysis-options").hidden = true;
  song = file;
  savedSong = null;
  audio.src = URL.createObjectURL(file);
  get("full-track-name").textContent = get("track-name").textContent = get("track-name").title = file.name;
  if (currentRecord) notice("已更换歌曲，生成新版分镜后保存。");
  get("audio-add").hidden = true;
  get("player").hidden = false;
  validate();
};
attachTrackControls(audio);
const detailsPanel = get("song-details");
detailsPanel.insertBefore(get("player").querySelector(".mv-track-timeline"), get("audio-change"));
function updateCompactTime() {
  const seconds = audio.currentTime || (Number.isFinite(audio.duration) ? audio.duration : 0);
  get("track-details").firstElementChild.textContent = time(seconds);
}
for (const event of ["durationchange", "timeupdate", "emptied"]) audio.addEventListener(event, updateCompactTime);
audio.onloadedmetadata = validate;
async function songPCM(file) {
  const rate = 16000;
  const decoder = new OfflineAudioContext(1, 1, rate);
  const decoded = await decoder.decodeAudioData(await file.arrayBuffer());
  const frames = decoded.length;
  const context = new OfflineAudioContext(1, frames, rate);
  const source = context.createBufferSource();
  source.buffer = decoded;
  source.connect(context.destination);
  source.start();
  const samples = (await context.startRendering()).getChannelData(0);
  const bytes = new Uint8Array(frames * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < frames; i++)
    view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return {duration: frames / rate, pcm: btoa(binary)};
}
const generate = get("generate");
const promptField = get("prompt");
const directionButton = get("direction-generate");
const directionUndo = get("direction-undo");
const directionStatus = get("direction-status");
let directionRequest;
let directionBefore;
let promptKey;
let savedInstruction;
function showDirectionStatus(message = "", error = false) {
  directionStatus.textContent = message;
  directionStatus.classList.toggle("is-error", error);
}
function restorePrompt(scope, instruction) {
  directionUndo.hidden = true;
  showDirectionStatus();
  promptKey = "vr-mv-prompt:" + scope;
  savedInstruction = instruction;
  promptField.value = instruction;
  try {
    promptField.value = localStorage.getItem(promptKey) ?? instruction;
  } catch {}
}
promptField.addEventListener("input", () => {
  directionUndo.hidden = true;
  if (!directionRequest) showDirectionStatus();
  if (!promptKey) return;
  try {
    if (promptField.value === savedInstruction) localStorage.removeItem(promptKey);
    else localStorage.setItem(promptKey, promptField.value);
  } catch {
    notice("浏览器无法保存本地草稿，请在刷新前复制提示词。", true);
  }
});
function updatePrompt(text) {
  promptField.value = text;
  promptField.scrollTop = 0;
  promptField.dispatchEvent(new Event("input", {bubbles:true}));
}
directionUndo.onclick = () => {
  updatePrompt(directionBefore);
  showDirectionStatus("已恢复原提示词。");
  promptField.focus();
};

async function referenceInputs(pictures) {
  const image_names = pictures.map(img => img.alt);
  const data = await Promise.all(pictures.map(async img => img.src.startsWith("data:") ? img.src : asDataURL(await storedBlob(img.src))));
  const image_asset_ids=pictures.map(img=>new URL(img.src).pathname.match(/^\/api\/catalog\/([a-f0-9]{32})\/image$/)?.[1]||null);
  return {image_names,images:data,...(image_asset_ids.some(Boolean)?{image_asset_ids}:{})};
}
directionButton.onclick = async () => {
  if (directionRequest) return;
  const instruction = promptField.value;
  const pictures = images.map(card => card.firstChild);
  const urls = pictures.map(img => img.src);
  const source = song || savedSong;
  if (!instruction.trim() && !pictures.length && !savedSong) {
    showDirectionStatus("请先添加参考图或写一句创作方向。", true);
    return;
  }
  const listening = savedSong ? Number(get("analysis-version").value) : null;
  const hash = location.hash;
  const generation = viewGeneration;
  const current = () => location.hash === hash && viewGeneration === generation;
  const controller = directionRequest = new AbortController();
  directionButton.disabled = true;
  directionButton.setAttribute("aria-busy", "true");
  showDirectionStatus("正在生成提示词…");
  try {
    if (gallery.querySelector(".mv-photo-change:disabled") || pictures.some(img => !img.naturalWidth)) {
      throw new Error("参考图正在加载或替换，请稍候重试。");
    }
    const body = {instruction, song_name:source?.name || "", record_id:currentRecord,
      version:currentRecord ? Number(get("version").value) : null, listening_version:listening,
      ...await referenceInputs(pictures)};
    const result = await api("/mv/direction", {method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify(body), signal:controller.signal});
    if (!current()) return;
    if (promptField.value !== instruction || source !== (song || savedSong) ||
        (savedSong && listening !== Number(get("analysis-version").value)) ||
        urls.length !== images.length || urls.some((url, i) => images[i].firstChild.src !== url)) {
      showDirectionStatus("内容已更改，已保留当前草稿。");
      return;
    }
    updatePrompt(result.prompt);
    directionBefore = instruction;
    directionUndo.hidden = instruction === result.prompt;
    showDirectionStatus("提示词已生成，可继续编辑。");
  } catch (error) {
    if (!current()) return;
    showDirectionStatus(error.message, true);
    if (error.callTrace) {
      const link = document.createElement("a");
      link.href = callsHref("job_id", error.callTrace);
      link.textContent = "查看本次调用";
      directionStatus.append(" ", link);
    }
  } finally {
    directionRequest = undefined;
    directionButton.disabled = false;
    directionButton.removeAttribute("aria-busy");
  }
};
function resetForm() {
  get("analysis-options").hidden = true;
  resetNameEditor();
  images.length = 0;
  gallery.replaceChildren();
  showImages(false);
  layout();
  audio.pause();
  if (audio.src.startsWith("blob:")) URL.revokeObjectURL(audio.src);
  audio.removeAttribute("src");
  audio.load();
  song = savedSong = null;
  get("player").hidden = true;
  get("audio-add").hidden = false;
  get("prompt").value = "";
  get("seed").value = "";
  shotMenu.value = "15";
  strategy.value = "planned";
  validate();
  get("result").hidden = true;
}



async function refreshRecords() {
  const request = ++recordsRequest;
  const current = () => request === recordsRequest && location.hash === "#mv";
  let records;
  try {
    records = await api("/mv/records");
  } catch (error) {
    if (current()) throw error;
    return;
  }
  if (!current()) return;
  get("list").innerHTML = records.length ? records.map(record => `<article class="panel mv-record">
    <a href="#mv/${encodeURIComponent(record.id)}">${esc(record.name)}</a>
    <span class="muted">${record.versions} 个版本 · ${date(record.updated_at)}</span>
    <a class="secondary" href="#mv/${encodeURIComponent(record.id)}">进入编辑</a>
    <button type="button" class="icon-button danger" data-remove="${esc(record.id)}" aria-label="删除 ${esc(record.name)}" title="删除记录">${icon("trash")}</button>
  </article>`).join("") : '<p class="muted">暂无制作记录。</p>';
}

delegateClicks(get("list"), {
  "[data-remove]": button => removeRecord(button.dataset.remove, button.closest("article").querySelector("a").textContent),
});

function removeRecord(id, name) {
  confirmDelete("删除 MV 制作记录", `删除「${name}」及其所有分镜版本、素材和已生成的视频？`, async () => {
    const result = await api("/mv/records/" + id, {method:"DELETE"});
    if (currentRecord === id) location.hash = "#mv";
    else { get("result").hidden = true; await refreshRecords(); }
    return result;
  });
}

function showNameEditor(open) {
  get("title").hidden = open;
  get("name-editor").hidden = !open;
  get("edit-name").hidden = !currentRecord || open;
}
function resetNameEditor() {
  nameEditing = false;
  get("name").disabled = false;
  get("name-editor").hidden = true;
  get("title").hidden = false;
  get("edit-name").hidden = true;
}
function beginNameEdit() {
  if (!currentRecord || nameSaving) return;
  nameBeforeEdit = get("title").textContent;
  get("name").value = nameBeforeEdit;
  nameEditing = true;
  showNameEditor(true);
  get("name").focus({preventScroll:true});
  get("name").select();
}
function cancelNameEdit() {
  if (!nameEditing) return;
  nameEditing = false;
  get("name").value = nameBeforeEdit;
  void tasks.snapshot();
  showNameEditor(false);
  get("edit-name").focus();
}
async function commitNameEdit(returnFocus = false) {
  if (!nameEditing || nameSaving) return;
  const id = currentRecord;
  const value = get("name").value;
  if (!id || value === nameBeforeEdit) {
    nameEditing = false;
    showNameEditor(false);
    if (returnFocus && id) get("edit-name").focus();
    return;
  }
  nameEditing = false;
  nameSaving = true;
  get("name").disabled = true;
  try {
    const result = await api("/mv/records/" + id, {method:"PATCH", headers:{"Content-Type":"application/json", "X-Previous-Name":encodeURIComponent(nameBeforeEdit)},
      body:JSON.stringify({name:value})});
    if (currentRecord !== id) return;
    get("title").textContent = result.name;
    get("name").value = result.name;
    nameBeforeEdit = result.name;
    showNameEditor(false);
    notice("记录名称已保存。");
    if (returnFocus) get("edit-name").focus();
  } catch (error) {
    if (currentRecord !== id) return;
    nameEditing = true;
    get("name").disabled = false;
    showNameEditor(true);
    get("name").focus();
    notice(error.message, true);
  } finally {
    nameSaving = false;
    get("name").disabled = false;
  }
}
get("edit-name").onclick = beginNameEdit;
get("name").onblur = () => { if (nameEditing) void commitNameEdit(); };
get("name").onkeydown = event => {
  if (event.key === "Enter") { event.preventDefault(); void commitNameEdit(true); }
  else if (event.key === "Escape") { event.preventDefault(); cancelNameEdit(); }
};
document.addEventListener("pointerdown", event => {
  if (nameEditing && !get("name-editor").contains(event.target)) void commitNameEdit();
});

get("materials").onclick = () => {
  const open = get("composer").hidden;
  get("composer").hidden = !open;
  get("materials").setAttribute("aria-expanded", String(open));

  if (!open) audio.pause();
};
for (const menu of [get("version-menu"), get("project-menu")]) {
  menu.addEventListener("click", event => {
    if (event.target.closest("button,a")) menu.hidePopover();
  });
}
get("delete").onclick = () => removeRecord(currentRecord, get("title").textContent);
let focusVersionHash = "";
get("version").onchange = () => {
  focusVersionHash = `#mv/${currentRecord}?version=${get("version").value}`;
  location.hash = focusVersionHash;
};
get("retry-load").onclick = () => window.openMVView(location.hash.slice(1));

window.openMVView = async hash => {
  directionRequest?.abort();
  tasks.reset();
  get("operation-status").replaceChildren();
  const generation = ++viewGeneration;
  const [path, query] = hash.split("?");
  const id = path.split("/")[1] || null;
  const restoreVersionFocus = focusVersionHash === "#" + hash || document.activeElement === get("retry-load");
  focusVersionHash = "";
  get("load-state").hidden = !id;
  get("load-message").classList.remove("is-error");
  get("retry-load").hidden = true;
  const composer = generate.closest(".mv-composer");
  if (currentRecord || id) resetForm();
  currentRecord = id;
  get("history").hidden = !!id;
  get("back").hidden = !id;
  get("detail-tools").hidden = true;
  get("materials").hidden = true;
  get("edit-reference").hidden = true;
  get("materials").setAttribute("aria-expanded","false");
  get("title").textContent = id ? "MV 制作" : "新建 MV";
  get("edit-name").hidden = true;
  get("name-editor").hidden = true;
  generate.textContent = id ? "生成新版本分镜" : "生成分镜方案";
  generate.disabled = !!id;
  get("analysis-new").disabled = false;
  composer.hidden = !!id;
  if (!id) {
    void syncBrowserTasks();
    restorePrompt("new", "");
    return refreshRecords();
  }
  const version = new URLSearchParams(query).get("version");
  get("load-message").textContent = version ? "正在读取分镜 V" + version + "…" : "正在读取 MV 制作记录…";
  let record;
  try {
    record = await api("/mv/records/" + encodeURIComponent(id) + (version ? "?version=" + encodeURIComponent(version) : ""));
  } catch (error) {
    if (generation !== viewGeneration || location.hash !== "#" + hash) return;
    get("load-message").textContent = "无法读取此分镜版本。" + error.message;
    get("load-message").classList.add("is-error");
    get("retry-load").hidden = false;
    if (restoreVersionFocus) get("retry-load").focus();
    return;
  }
  if (generation !== viewGeneration || location.hash !== "#" + hash) return;
  get("load-state").hidden = true;
  const snapshot = record.snapshot;
  get("title").textContent = get("name").value = record.name;
  get("edit-name").hidden = false;
  const caption = document.createElement("button");
  caption.type = "button";
  caption.append(document.createElement("selectedcontent"));
  get("version").replaceChildren(caption, ...record.versions.map(v => {
    const option = new Option("V" + v.number, v.number);
    const timestamp = document.createElement("span");
    timestamp.textContent = " · " + date(v.created_at);
    option.append(timestamp);
    return option;
  }));
  get("version").value = record.number;
  for (const [slot, picture] of snapshot.images.entries()) {
    appendPhoto(picture, picture.url);
    images.at(-1).dataset.boardSlot = slot;
  }
  layout();
  savedSong = snapshot.song;
  storedBlob(snapshot.song.url).then(file => {
    if (viewGeneration === generation && savedSong === snapshot.song)
      audio.src = URL.createObjectURL(file);
  }).catch(error => {
    if (viewGeneration === generation && savedSong === snapshot.song) notice(error.message, true);
  });
  get("full-track-name").textContent = get("track-name").textContent = get("track-name").title = savedSong.name;
  get("player").hidden = false;
  get("audio-add").hidden = true;
  restorePrompt(id + ":" + record.number, snapshot.instruction ?? "");
  get("seed").value = snapshot.seed;
  shotMenu.value = String(snapshot.max_shot);
  strategy.value = snapshot.strategy || (snapshot.clips?.some(clip => clip.plan) ? "planned" : "classic");
  validate();
  tasks.states = record.operations || {};
  displayBoard({...snapshot, record_id:id, number:record.number}, {
    tasks, currentOwner:() => currentRecord, nameBusy:() => nameEditing || nameSaving, refreshRecords,
    syncImages(previous, updated) {
      for (const card of images) {
        const slot = card.dataset.boardSlot;
        const img = card.firstChild;
        if (slot === undefined || previous[slot].url === updated[slot].url ||
            img.getAttribute("src") !== previous[slot].url) continue;
        img.src = updated[slot].url;
        img.alt = updated[slot].name;
      }
      layout();
    }
  });
  get("edit-reference").hidden = !snapshot.images.length;
  get("result").hidden = get("detail-tools").hidden = get("materials").hidden = false;

  if (restoreVersionFocus) {
    get("version").focus({preventScroll:true});
    get("version").scrollIntoView({block:"center"});
  }
};

async function generateStoryboard() {
  if (!validate()) return;
  if (directionRequest) {
    get("feedback").textContent = "请等待提示词生成完成，再生成分镜。";
    return;
  }
  if ((!song && !savedSong) || !images.length) {
    const missingSong = !song && !savedSong;
    get("feedback").textContent = !images.length && missingSong ? "请先添加参考图并选择歌曲。" :
      missingSong ? "请选择歌曲。" : "请添加至少一张参考图。";
    get(images.length ? "audio-add" : "add").focus();
    return;
  }
  const composer = generate.closest(".mv-composer");
  const id = currentRecord;
  const generation = viewGeneration;
  const previous = tasks.states.version?.trace || "";
  const hash = location.hash;
  composer.inert = true;
  get("detail-tools").inert = true;
  generate.textContent = "正在生成分镜…";
  try {
    if (get("analysis-new").disabled) throw new Error("请等待听感分析完成。");
    if (gallery.querySelector(".mv-photo-change:disabled")) throw new Error("参考图正在替换，请稍后重试。");
    const pictures = images.map(card => card.firstChild);
    if (pictures.some(img => !img.naturalWidth)) throw new Error("参考图仍在加载，请稍后重试。");
    const source = song || await storedBlob(savedSong.url);
    const songName = song?.name || savedSong.name;
    const body = {strategy: strategy.value, max_shot: Number(shotMenu.value),
      instruction:get("prompt").value, seed:get("seed").value.trim(), song_name:songName,
      ...await referenceInputs(pictures)};
    if (savedSong && !get("analysis-options").hidden) body.listening_version = Number(get("analysis-version").value);
    Object.assign(body, await songPCM(source));
    body.song_data = (await asDataURL(source)).split(",")[1];
    const result = id ? await tasks.submit("/mv/records/" + id + "/versions", body, previous)
                      : await post("/mv/storyboard", body);
    if (generation !== viewGeneration || location.hash !== hash) return;
    try {
      if (localStorage.getItem(promptKey) === body.instruction) localStorage.removeItem(promptKey);
    } catch {}
    location.hash = `mv/${result.record_id || id}?version=${result.number}`;
  } catch (error) {
    if (generation === viewGeneration && location.hash === hash) {
      const feedback = get("feedback");
      feedback.textContent = error.message;
      if (error.callTrace) {
        const link = document.createElement("a");
        link.href = callsHref("job_id", error.callTrace);
        link.textContent = "查看本次调用";
        feedback.append(" ", link);
      }
    }
  } finally {
    composer.inert = false;
    get("detail-tools").inert = false;
    generate.textContent = currentRecord ? "生成新版本" : "生成分镜方案";
  }
}
generate.onclick = () => action(generate, () => currentRecord ? generateStoryboard()
  : withBrowserTask("mv-new", generateStoryboard));
document.addEventListener("vr-task-state", () => {
  if (currentRecord || generate.hasAttribute("aria-busy")) return;
  generate.disabled = browserTasks.has("mv-new");
  generate.textContent = generate.disabled ? "正在生成分镜…" : "生成分镜方案";
});
audio.onerror = () => { get("feedback").textContent = "无法预览这首歌曲，请点击「更换歌曲」重新选择。"; };
