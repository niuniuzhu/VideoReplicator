import {$} from "./ui.js";
import {post} from "./http.js";
import {isActiveJob} from "./app.js";
import {assetQuality} from "./assets.js";
import {assetData, candidateDialog, galleryGroup, galleryIndex, originalId, refreshStoryboards, renderCandidates, setGalleryGroup, showOriginal} from "./storyboard.js";
const editCanvas = $("edit-canvas");
const editForm = $("candidate-editor");
export let editing = null;
const editDrafts = new Map();

function editStatus(text, error = false) {
  $("edit-status").textContent = text;
  $("edit-status").classList.toggle("error", error);
}

export function resetCandidateEdit() {
  if (editing && !editing.busy) editDrafts.set(editing.source, {text:$("edit-instruction").value, local:$("edit-local").checked, region:editing.region});
  editing = null;
  editForm.hidden = true;
  editForm.reset();
  editStatus("");
}

export function closeCandidateEdit() {
  resetCandidateEdit();
  renderCandidates();
  $("candidate-controls").querySelector("[data-edit-candidate]")?.focus();
}

export function openCandidateEdit() {
  editing = {source: originalId, group: galleryGroup, region: null, anchor: null,
    cursor: [0.5, 0.5], busy: false, job: null};
  const draft = editDrafts.get(originalId);
  if (draft) { $("edit-instruction").value = draft.text; $("edit-local").checked = draft.local; editing.region = draft.region; }
  $("candidate-title").textContent += " · 编辑";
  $("candidate-original").hidden = true;
  editForm.hidden = false;
  editCanvas.getContext("2d").clearRect(0, 0, editCanvas.width, editCanvas.height);
  $("edit-quality").textContent = "生成画质 · " + assetQuality.selectedOptions[0].text +
    (galleryGroup ? "。将另存为新组，复用其他机位。" : "");
  drawEditPreview();
  updateEditControls();
  $("edit-instruction").focus();
}

function updateEditControls() {
  const local = $("edit-local").checked;
  $("edit-region-hint").hidden = !local;
  const imageReady = $("candidate-image").complete && $("candidate-image").naturalWidth > 0;
  editCanvas.tabIndex = local && imageReady && !editing.busy ? 0 : -1;
  $("edit-instruction").disabled = $("edit-local").disabled = editing.busy;
  const active = assetData.asset_jobs.some(job => job.request.asset_index === galleryIndex && isActiveJob(job));
  $("edit-submit").disabled = editing.busy || active || !$("edit-instruction").value.trim() ||
    (local && (!imageReady || !editing.region || !!editing.anchor));
}

function drawEditPreview() {
  if (!editing) return;
  const img = $("candidate-image");
  if (!img.complete || !img.naturalWidth) return;
  const scale = Math.min(1, 1200 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = editCanvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = editCanvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = editCanvas.getContext("2d");
  ctx.drawImage(img, 0, 0, w, h);
  if (!$("edit-local").checked) return;
  const rect = editing.anchor ? rectangle(editing.anchor, editing.cursor) : editing.region;
  ctx.lineWidth = Math.max(2, w / 420);
  if (rect) {
    const [x, y, right, bottom] = rect;
    const box = [x*w, y*h, (right-x)*w, (bottom-y)*h];
    ctx.fillStyle = "rgba(0,0,0,0.38)";
    ctx.beginPath(); ctx.rect(0, 0, w, h); ctx.rect(...box); ctx.fill("evenodd");
    ctx.strokeStyle = "white"; ctx.strokeRect(...box);
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--brand-fill").trim() || "#f2a23a";
    ctx.strokeStyle = accent; ctx.setLineDash([6, 6]); ctx.strokeRect(...box);
  }
  const [cx, cy] = editing.cursor;
  ctx.setLineDash([]); ctx.strokeStyle = "white"; ctx.shadowColor = "black"; ctx.shadowBlur = 3;
  ctx.beginPath(); ctx.moveTo(cx*w-7,cy*h); ctx.lineTo(cx*w+7,cy*h);
  ctx.moveTo(cx*w,cy*h-7); ctx.lineTo(cx*w,cy*h+7); ctx.stroke();
}

function rectangle(a, b) {
  return [Math.min(a[0],b[0]), Math.min(a[1],b[1]), Math.max(a[0],b[0]), Math.max(a[1],b[1])];
}
export const unit = value => Math.max(0, Math.min(1, value));
function canvasPoint(event) {
  const box = editCanvas.getBoundingClientRect();
  return [unit((event.clientX-box.left)/box.width), unit((event.clientY-box.top)/box.height)];
}
function setCorner(point) {
  if (!editing.anchor) {
    editing.anchor = point;
    editing.region = null;
  } else {
    const rect = rectangle(editing.anchor, point);
    if (rect[2] > rect[0] && rect[3] > rect[1]) {
      editing.region = rect;
      editing.anchor = null;
    }
  }
  editing.cursor = point;
  drawEditPreview();
  updateEditControls();
}

editCanvas.onpointerdown = event => {
  if (!editing || editing.busy || !$("edit-local").checked || event.button !== 0 || !event.isPrimary) return;
  const point = canvasPoint(event);
  editing.drag = {start: point, second: !!editing.anchor, pointer: event.pointerId};
  if (!editing.anchor) setCorner(point);
  editCanvas.setPointerCapture(event.pointerId);
};
editCanvas.onpointermove = event => {
  if (!editing?.anchor || !event.isPrimary || editing.busy) return;
  editing.cursor = canvasPoint(event);
  drawEditPreview();
};
editCanvas.onpointerup = event => {
  const drag = editing?.drag;
  if (!drag || drag.pointer !== event.pointerId) return;
  const point = canvasPoint(event);
  if (drag.second || Math.hypot(point[0]-drag.start[0], point[1]-drag.start[1]) > 0.008) setCorner(point);
  editing.drag = null;
};
editCanvas.onpointercancel = () => { if (editing) editing.drag = null; };
editCanvas.onkeydown = event => {
  if (!editing || editing.busy || !$("edit-local").checked) return;
  const step = event.shiftKey ? 0.1 : 0.01;
  const [x,y] = editing.cursor;
  switch (event.key) {
    case "ArrowLeft": editing.cursor = [unit(x-step), y]; break;
    case "ArrowRight": editing.cursor = [unit(x+step), y]; break;
    case "ArrowUp": editing.cursor = [x, unit(y-step)]; break;
    case "ArrowDown": editing.cursor = [x, unit(y+step)]; break;
    case "Enter": case " ": setCorner(editing.cursor); break;
    default: return;
  }
  event.preventDefault(); drawEditPreview();
};
$("edit-local").onchange = () => {
  editing.region = editing.anchor = null;
  updateEditControls(); drawEditPreview();
  if ($("edit-local").checked) editCanvas.focus();
};
$("candidate-image").addEventListener("load", () => {
  if (editing) { drawEditPreview(); updateEditControls(); }
});
$("edit-instruction").oninput = updateEditControls;
$("edit-back").onclick = closeCandidateEdit;

// A completed edit opens only in the editor that submitted it. Closing it leaves the job running.
export function syncCandidateEdit() {
  if (!editing) return false;
  const job = editing.job && assetData.asset_jobs.find(j => j.id === editing.job);
  if (!job) {
    if (!editing.busy) {
      if (!assetData.images.some(image => image.id === editing.source)) { candidateDialog.close(); return true; }
      updateEditControls();
      const active = assetData.asset_jobs.some(item => item.request.asset_index === galleryIndex && isActiveJob(item));
      if (active || editing.remoteBusy) editStatus(active ? "此资产正在生成，完成后可提交编辑。" : "");
      editing.remoteBusy = active;
    }
    return true;
  }
  if (job.status === "succeeded") {
    const result = assetData.images.find(im => im.id === job.result_id);
    if (result) {
      editDrafts.delete(editing.source);
      resetCandidateEdit();
      setGalleryGroup(result.group_id || "");
      showOriginal(result.id);
      $("candidate-controls").querySelector("[data-edit-candidate]")?.focus();
    }
  } else if (!isActiveJob(job)) {
    editing.busy = false; editing.job = null;
    editStatus(job.error || "编辑任务未完成，可重新提交。", true);
    updateEditControls();
  }
  return true;
}

editForm.onsubmit = async event => {
  event.preventDefault();
  if (!editing || $("edit-submit").disabled) return;
  const current = editing;
  const body = {instruction: $("edit-instruction").value.trim(), source_group: current.group || null,
    region: current.region, quality: assetQuality.value || null};
  current.busy = true;
  updateEditControls();
  editStatus("正在提交…");
  try {
    const job = await post("/assets/" + encodeURIComponent(current.source) + "/edits", body);
    if (current !== editing) return;
    current.job = job.id;
    editStatus("正在生成新候选图，可返回预览或关闭窗口。");
    await refreshStoryboards();
  } catch (error) {
    if (current !== editing) return;
    current.busy = !!current.job;
    editStatus(error.message, true);
    updateEditControls();
  }
};
