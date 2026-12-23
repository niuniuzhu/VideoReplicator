import {pad2, shotNumber, time} from "./ui.js";
import {date, icon} from "./app.js";
import {asDataURL, storedBlob} from "./mv-editor-references.js";
import {frameLabels, frameThumbnail, openFrameLibrary} from "./mv-frame-library.js";

function frameCaption(value, description) {
  const caption = document.createElement("span");
  caption.dataset.frameCaption = "";
  // Saved frame names: "镜 02 · 首帧" now, "V1 · 分镜 2 · 首帧" in older projects; picks from the
  // frame library end with the shot list they came from in brackets.
  const match = value.job_id && description.match(/^(?:V\d+\s*(?:·\s*)?分镜|镜)\s*(\d+)(?:\s*·\s*(.+?)\s*·|\s*·?)\s*(?:首帧|尾帧)$/);
  const sourceVersion = description.match(/^(.*?)[（(]([^（）()]+)[）)]$/);
  caption.textContent = match ? `取自镜 ${pad2(match[1])} 的${frameLabels[value.edge]}` : (sourceVersion ? sourceVersion[1].trim() : description).replace(/分镜\s*(\d+)/g, (_, n) => "镜 " + pad2(n));
  if (match?.[2] || sourceVersion) {
    const time = document.createElement("small");
    time.textContent = match?.[2] || sourceVersion[2];
    caption.append(time);
  }
  return caption;
}

function bindFrameUpload(slot, select, onReadChange) {
  const input = slot.querySelector("input[type=file]");
  const status = slot.querySelector("[role=status]");
  const dialog = slot.closest("dialog");
  let pending;
  function cancel() {
    if (!pending) return;
    pending = null;
    status.dataset.tone = "";
    status.textContent = "";
    onReadChange();
  }
  slot.querySelector("[data-upload]").onclick = () => input.click();
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    input.value = "";
    const read = {};
    pending = read;
    status.dataset.tone = "";
    status.textContent = "正在读取图片…";
    onReadChange();
    try {
      if (file.size > 24 * 1024 ** 2) throw new Error("图片编码后超过 32 MiB");
      const data = await asDataURL(file);
      const img = new Image();
      img.alt = "";
      img.src = data;
      await img.decode();
      if (img.naturalWidth * img.naturalHeight > 32000000) throw new Error("图片超过 3200 万像素");
      if (pending === read && dialog.open && slot.isConnected) select({name:file.name, data}, img, file.name);
    } catch (error) {
      if (pending === read && dialog.open && slot.isConnected) {
        status.dataset.tone = "error";
        status.textContent = error.message;
      }
    } finally {
      if (pending === read) {
        pending = null;
        onReadChange();
      }
    }
  };
  return {cancel, get reading() { return Boolean(pending); }};
}

function mountFrameSlot(panel, board, index, role, {base, updateSummary, onReadChange}) {
  const label = frameLabels[role];
  let motion;
  let value;
  let skipPlanned = false;
  let jobs = [];
  const first = role === "first_frame";
  const plannedFirst = first && board.clips[index]?.first_frame?.planned && board.clips[index].first_frame.url
    ? board.clips[index].first_frame : null;
  const preferred = first ? "last_frame" : "first_frame";
  const neighbor = index + (first ? -1 : 1);
  const slot = document.createElement("div");
  const entry = first ? board.clips[index].plan?.entry : "";
  const entryHint = entry === "同镜续段" ? "同镜续段 · 建议接上一镜尾帧"
    : entry === "新镜硬切" ? "新镜硬切 · 通常不接上一镜尾帧" : "";
  slot.innerHTML = `<div class="mv-frame-head"><strong>${label}</strong>${entryHint ? `<small class="mv-frame-hint muted">${entryHint}</small>` : ""}</div><span class="muted" data-frame-empty>未设置</span>
    <div data-choice></div><div class="mv-frame-actions">
    <button type="button" class="secondary" data-library>取分镜/成片帧</button>
    <button type="button" class="secondary" data-upload>上传图片</button>
    <button type="button" class="icon-button" data-remove hidden aria-label="移除${label}" title="移除${label}">${icon("close")}</button>
    <input type="file" accept="image/png,image/jpeg,image/webp" hidden></div>
    <span role="status"></span>`;
  panel.append(slot);
  const emptyBox = slot.querySelector("[data-frame-empty]");
  const choice = slot.querySelector("[data-choice]");
  const library = slot.querySelector("[data-library]");
  const remove = slot.querySelector("[data-remove]");
  const status = slot.querySelector("[role=status]");
  let recommendation;
  if (first) {
    const label = document.createElement("label");
    label.hidden = true;
    label.className = "edit-local";
    label.innerHTML = '<input type="checkbox"> 延续上一镜运镜（最后 1 秒）';
    motion = label.firstElementChild;
    choice.after(label);
  }
  const upload = bindFrameUpload(slot, select, onReadChange);
  function showPlannedDefault() {
    const img = new Image();
    img.alt = "";
    img.src = plannedFirst.url;
    const preview = document.createElement("span");
    preview.className = "mv-frame-thumb";
    preview.append(img);
    const caption = document.createElement("span");
    caption.dataset.frameCaption = "";
    caption.textContent = "分镜首帧";
    const sub = document.createElement("small");
    sub.textContent = "默认沿用 · 来自当前分镜";
    caption.append(sub);
    remove.hidden = false;
    remove.setAttribute("aria-label", "本版不用分镜首帧");
    remove.title = "本版不用分镜首帧";
    emptyBox.hidden = true;
    choice.replaceChildren(preview, caption, remove);
  }
  function showSkippedStatus() {
    status.dataset.tone = "";
    status.textContent = "已跳过分镜首帧 ";
    const restoreBtn = document.createElement("button");
    restoreBtn.type = "button";
    restoreBtn.className = "text-button";
    restoreBtn.dataset.restorePlanned = "";
    restoreBtn.textContent = "恢复沿用";
    restoreBtn.onclick = () => {
      skipPlanned = false;
      showFrame(null);
      panel.dispatchEvent(new Event("framechange"));
    };
    status.append(restoreBtn);
  }
  function showFrame(frame, img, description, continueMotion) {
    upload.cancel();
    value = frame;
    if (frame) skipPlanned = false;
    recommendation = null;
    status.dataset.tone = "";
    status.textContent = "";
    remove.setAttribute("aria-label", `移除${label}`);
    remove.title = `移除${label}`;
    remove.hidden = !frame;
    if (first) {
      motion.checked = Boolean(continueMotion);
      motion.parentElement.hidden = frame?.edge !== "last_frame";
    }
    if (frame) {
      emptyBox.hidden = true;
      const preview = document.createElement("span");
      preview.className = "mv-frame-thumb";
      preview.append(img);
      choice.replaceChildren(preview, frameCaption(frame, description), remove);
    } else if (plannedFirst && !skipPlanned) {
      showPlannedDefault();
    } else {
      emptyBox.textContent = plannedFirst && skipPlanned ? "本版不使用分镜首帧" : "未设置";
      emptyBox.hidden = false;
      choice.replaceChildren();
      if (plannedFirst && skipPlanned) showSkippedStatus();
      recommend();
    }
    updateSummary();
  }
  function select(frame, img, description) {
    const plan = board.clips[index].plan;
    showFrame(frame, img, description, frame.edge === "last_frame" && (!plan || plan.entry === "同镜续段"));
    panel.dispatchEvent(new Event("framechange"));
  }
  function recommend() {
    if (value || panel.hidden || (plannedFirst && !skipPlanned)) return;
    const incoming = board.clips[first ? index : index + 1]?.plan;
    const allowClipRec = !incoming || incoming.entry === "同镜续段";
    const choiceId = board.clips[neighbor]?.selected_video;
    const job = allowClipRec
      ? (jobs.find(j => j.id === choiceId && j.status === "succeeded")
        || jobs.find(j => j.request.clip_index === neighbor && j.status === "succeeded"))
      : null;
    if (job) {
      if (recommendation === job.id) return;
      recommendation = job.id;
      const button = document.createElement("button");
      button.type = "button"; button.className = "mv-frame-recommend";
      const img = frameThumbnail(base, job.id, preferred);
      button.disabled = true;
      img.onload = () => { button.disabled = false; };
      img.onerror = () => {
        if (choice.contains(button)) {
          status.dataset.tone = "error";
          status.textContent = "推荐画面读取失败，可从分镜/成片重新选取或上传图片。";
        }
      };
      const description = `镜 ${shotNumber(neighbor)} 的${frameLabels[preferred]}`;
      button.append(img, "使用" + description);
      button.onclick = () => select({job_id:job.id, edge:preferred}, img,
        `镜 ${shotNumber(neighbor)} · ${date(job.created_at)} · ${frameLabels[preferred]}`);
      choice.replaceChildren(button);
      return;
    }
    const nextPlanned = !first && board.clips[neighbor]?.first_frame?.planned && board.clips[neighbor].first_frame.url
      ? board.clips[neighbor].first_frame : null;
    if (nextPlanned) {
      const recKey = "planned:" + neighbor + ":" + nextPlanned.url;
      if (recommendation === recKey) return;
      recommendation = recKey;
      const button = document.createElement("button");
      button.type = "button"; button.className = "mv-frame-recommend";
      const img = new Image();
      img.alt = "";
      img.loading = "lazy";
      img.src = nextPlanned.url;
      const description = `镜 ${shotNumber(neighbor)} 的分镜首帧`;
      button.append(img, "使用" + description);
      button.onclick = () => select(
        {name:`镜 ${shotNumber(neighbor)} · 分镜首帧`, url:nextPlanned.url, planned:true},
        img, `镜 ${shotNumber(neighbor)} · 分镜首帧`);
      choice.replaceChildren(button);
      return;
    }
    choice.replaceChildren();
    recommendation = null;
  }
  remove.onclick = () => {
    if (!value && plannedFirst && !skipPlanned) {
      skipPlanned = true;
      showFrame(null);
    } else {
      skipPlanned = false;
      showFrame(null);
    }
    panel.dispatchEvent(new Event("framechange"));
  };
  library.onclick = () => openFrameLibrary(library, {board, base, index, role, neighbor, select});
  function restore(request) {
    const frame = request[role];
    if (!frame) {
      skipPlanned = Boolean(plannedFirst && request.skip_planned_first_frame);
      showFrame(null);
      return;
    }
    if (plannedFirst && frame.planned && frame.url === plannedFirst.url) {
      skipPlanned = false;
      showFrame(null);
      return;
    }
    const img = new Image();
    img.alt = "";
    img.src = frame.url || frame.data || frameThumbnail(base, frame.job_id, frame.edge).src;
    const motionSaved = frame.job_id && frame.edge === "last_frame" && (request.video_url || request.continue_motion);
    showFrame(frame, img, frame.name || label, motionSaved);
  }
  return {role, restore, upload,
    get frame() { return value; },
    get effectiveFrame() { return value || (plannedFirst && !skipPlanned ? plannedFirst : null); },
    get skipPlanned() { return Boolean(plannedFirst && !value && skipPlanned); },
    get continueMotion() { return motion?.checked; },
    update(history) { jobs = history; recommend(); }};
}

function rewriteFrameParameters(frames) {
  return Object.fromEntries(Object.entries(frames).map(([role, frame]) => [
    role, frame.url ? {media_digest:frame.url.split("/").pop()} : frame
  ]));
}

async function generationFrameParameters(frames, continueMotion, skipPlannedFirstFrame) {
  const parameters = {};
  for (const [role, frame] of Object.entries(frames)) {
    if (frame.job_id) {
      parameters[role] = {job_id:frame.job_id, edge:frame.edge};
    } else if (frame.url) {
      parameters[role] = {name:frame.name, data:await asDataURL(await storedBlob(frame.url))};
    } else {
      parameters[role] = frame;
    }
  }
  if (continueMotion) parameters.continue_motion = true;
  if (skipPlannedFirstFrame) parameters.skip_planned_first_frame = true;
  return parameters;
}

export function setupFramePicker(card, board, index, onReadChange) {
  const panel = card.querySelector("[data-frames]");
  const base = "/mv/records/" + board.record_id + "/frame-sources";
  const hint = card.querySelector("[data-rewrite-frames]");
  const slots = Object.keys(frameLabels).map(role =>
    mountFrameSlot(panel, board, index, role, {base, updateSummary, onReadChange}));
  function updateSummary() {
    const labels = slots.filter(slot => slot.effectiveFrame).map(slot => frameLabels[slot.role]);
    hint.textContent = labels.length ? "将参考" + labels.join("、") : "";
    hint.hidden = !labels.length;
  }
  const dialog = panel.closest("dialog");
  dialog.addEventListener("close", () => {
    if (!dialog.open) slots.forEach(slot => slot.upload.cancel());
  });
  function selectedFrames() {
    return Object.fromEntries(slots.filter(slot => slot.frame).map(slot => [slot.role, slot.frame]));
  }
  function effectiveFrames() {
    return Object.fromEntries(slots.filter(slot => slot.effectiveFrame).map(slot => [slot.role, slot.effectiveFrame]));
  }
  return {updateSummary,
    get reading() { return slots.some(slot => slot.upload.reading); },
    restore(request) { slots.forEach(slot => slot.restore(request)); },
    update(history) { slots.forEach(slot => slot.update(history)); },
    rewriteFrames() { return rewriteFrameParameters(effectiveFrames()); },
    submission() {
      return generationFrameParameters(
        selectedFrames(),
        slots.some(slot => slot.continueMotion),
        slots.some(slot => slot.skipPlanned)
      );
    }
  };
}
