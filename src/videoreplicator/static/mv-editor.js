import {api, post} from "./http.js";
import {source} from "./app.js";
import {bindRewriteSession} from "./mv-prompt-rewrite.js";
import {bindPromptHistory} from "./mv-prompt-history.js";
import {setupFramePicker} from "./mv-frame-picker.js";
import {bindEditorSource, bindPromptDraft} from "./mv-editor-source.js";
import {bindEditorReferences} from "./mv-editor-references.js";
export {asDataURL, storedBlob, readReference, positionPhoto, bindPhotoStack} from "./mv-editor-references.js";

export const effectivePrompt = clip => clip.revisions?.at(-1) ?? clip.prompt;

function showEditorDialog(card, review, button, focusPrompt) {
  // Focus goes back to what opened the editor (生成视频, 查看草稿, a take's 编辑…), or 生成视频.
  const opener = document.activeElement !== document.body ? document.activeElement : null;
  card.append(review);
  document.documentElement.style.setProperty("--mv-scrollbar-gap", (innerWidth - document.documentElement.clientWidth) + "px");
  review.showModal();
  const viewport = window.visualViewport;
  function sizeViewport() {
    if (!viewport) return;
    review.style.setProperty("--visible-height", viewport.height + "px");
    review.style.setProperty("--visible-top", viewport.offsetTop + "px");
  }
  sizeViewport();
  viewport?.addEventListener("resize",sizeViewport);
  viewport?.addEventListener("scroll",sizeViewport);
  review.addEventListener("close",() => {
    if (!review.open) document.documentElement.style.removeProperty("--mv-scrollbar-gap");
    viewport?.removeEventListener("resize",sizeViewport);
    viewport?.removeEventListener("scroll",sizeViewport);
    if (!review.open && !document.querySelector("dialog:modal"))
      (opener?.isConnected && opener.checkVisibility?.() ? opener : button).focus({preventScroll:true});
  },{once:true});
  if (focusPrompt) {
    review.querySelector("[data-prompt-editor]").open = true;
    review.querySelector("[data-run-prompt]").focus();
  } else {
    review.querySelector(".mv-regenerate-body").scrollTop = 0;
    review.querySelector("h3").focus({preventScroll:true});
  }
}

function bindPromptEditing(card, board, index, {review, select, clipPath, tasks, promptDraft, picker, references, versions, updatePrompt}) {
  const clip = board.clips[index];
  const confirmVersion = review.querySelector("[data-confirm-version]");
  const dismiss = review.querySelector("[data-dismiss]");
  const source = review.querySelector("[data-source]");
  const prompt = review.querySelector("[data-run-prompt]");
  const promptEditor = review.querySelector("[data-prompt-editor]");
  const rewrite = review.querySelector("[data-rewrite]");
  const rewriteLabel = review.querySelector("[data-rewrite-label]");
  const waitNote = review.querySelector("[data-rewrite-wait]");
  const draft = review.querySelector("[data-draft]");
  const editorStatus = review.querySelector("[data-editor-status]");
  const requirements = review.querySelector("[data-requirements]");
  const history = bindPromptHistory(review, clip, promptDraft, () => session.forgetEntry());
  const session = bindRewriteSession(card, board, index, {
    review, select, clipPath, tasks, promptDraft, picker, references, versions, history, syncEditor
  });
  function syncEditor() {
    const {task, busy, mode} = session.sync();
    const locked = busy || references.reading;
    const stale = versions.expectedEdit !== (clip.edit_number || 0);
    review.querySelector("[data-frames]").inert = busy;
    rewrite.disabled = locked || stale || picker.reading;
    rewrite.toggleAttribute("aria-busy", busy);
    const labelText = busy ? (mode === "regenerate" ? "正在生成…" : "正在改写…")
      : (mode === "regenerate" ? "重新生成提示词" : "按要求改写");
    if (rewriteLabel) rewriteLabel.textContent = labelText;
    else rewrite.textContent = labelText;
    waitNote.textContent = mode === "regenerate" ? "正在重新生成提示词，完成后可查看草稿。" : "正在改写提示词，完成后可查看草稿。";
    waitNote.hidden = !busy;
    editorStatus.hidden = busy;
    prompt.readOnly = requirements.readOnly = busy;
    source.disabled = draft.disabled = locked;
    confirmVersion.disabled = locked || picker.reading;
    history.lock(locked);
    references.updateReferenceSelection(locked);
    dismiss.textContent = busy ? "关闭" : review.dataset.discardArmed ? "放弃修改" : "取消";
    draft.hidden = !task?.result?.prompt;
    if (stale) {
      editorStatus.dataset.tone = "warn";
      editorStatus.textContent = "本镜内容已在其他位置更新，请重新打开后再编辑。";
    } else if (task?.error) {
      editorStatus.dataset.tone = "error";
      editorStatus.textContent = task.error;
    }
    return busy;
  }
  review.addEventListener("close",() => { if (!review.open && tasks.refreshEditor === syncEditor) tasks.refreshEditor = null; });
  function sourceChanged() {
    session.forgetEntry();
    requirements.value = "";
    history.reset();
    promptEditor.open = true;
    editorStatus.dataset.tone = "";
    editorStatus.textContent = "";
    syncEditor();
  }
  function prepare(openDraftRequested) {
    session.prepare(openDraftRequested);
    tasks.refreshEditor = syncEditor;
  }
  function submitted() {
    promptDraft.clearSubmitted();
    session.forgetEntry();
  }
  return {prepare, sourceChanged, submitted, syncEditor, syncRewriteFeedback:session.syncRewriteFeedback};
}

function bindGenerationSubmit(card, review, clip, {clipPath, references, picker, versions, refresh, updatePrompt, onSubmitted}) {
  const button = card.querySelector("[data-generate]");
  const status = card.querySelector("[data-clip-status]");
  const confirmVersion = review.querySelector("[data-confirm-version]");
  const prompt = review.querySelector("[data-run-prompt]");
  confirmVersion.onclick = async event => {
    if (!review.open || confirmVersion.disabled || event.detail > 1 || button.disabled || card.dataset.submitting === "true") return;
    if (!versions.validEnding()) return;
    if (!references.checkReferences(prompt)) return;
    let savedDefaults = false;
    let submitted = false;
    const prevLabel = confirmVersion.textContent;
    confirmVersion.disabled = true;
    confirmVersion.textContent = "正在提交…";
    button.disabled = true;
    card.dataset.submitting = "true";
    status.dataset.state = "running";
    status.setAttribute("role", "status");
    status.textContent = "正在提交…";
    try {
      const genSettings = versions.generationSettings();
      try {
        sessionStorage.setItem("mv-output-prefs", JSON.stringify({
          model: genSettings.model, resolution: genSettings.resolution, ratio: genSettings.ratio
        }));
      } catch {}
      const baselineInputs = await references.requestInputs({includeBaseline: true});
      const currentExcluded = [...(clip.excluded_images || [])].sort((a, b) => a - b);
      const nextExcluded = [...(baselineInputs.excluded_images || [])].sort((a, b) => a - b);
      const contentChanged = prompt.value.trim() !== effectivePrompt(clip).trim()
        || Object.keys(baselineInputs.images).length > 0
        || baselineInputs.image_count !== references.defaultPhotos().length
        || currentExcluded.length !== nextExcluded.length
        || currentExcluded.some((v, i) => v !== nextExcluded[i]);
      if (contentChanged && versions.expectedEdit === (clip.edit_number || 0)) {
        const edited = await api(clipPath, {
          method: "PUT",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({expected: versions.expectedEdit, prompt: prompt.value, ...baselineInputs})
        });
        Object.assign(clip, edited);
        versions.expectedEdit = edited.edit_number;
        references.reset({images:references.defaultPhotos(), excluded_images:clip.excluded_images || []});
        savedDefaults = true;
        updatePrompt();
      }
      await post(clipPath + "/videos", {
        ...genSettings,
        ...await references.requestInputs(),
        prompt:prompt.value,
        ...await picker.submission(),
        edit_number:versions.expectedEdit
      });
      submitted = true;
      delete card.dataset.submitting;
      confirmVersion.textContent = prevLabel;
      confirmVersion.disabled = false;
      review.close();
      onSubmitted();
      await refresh();
    } catch (error) {
      delete card.dataset.submitting;
      confirmVersion.textContent = prevLabel;
      confirmVersion.disabled = false;
      status.dataset.state = submitted ? "running" : "failed";
      status.setAttribute("role", "status");
      const modalStatus = review.querySelector("[data-editor-status]");
      modalStatus.hidden = false;
      modalStatus.dataset.tone = submitted ? "warn" : "error";
      const message = submitted ? "任务已提交，刷新状态失败。" : savedDefaults ? "本镜修改已保存，生成提交未确认。请检查任务状态后重试。" : "提交失败：";
      modalStatus.textContent = message + error.message;
      status.textContent = submitted || savedDefaults ? modalStatus.textContent : error.message;
      if (!submitted && savedDefaults) confirmVersion.textContent = "重试生成";
      button.disabled = false;
      if (error.message.includes("已有视频生成任务")) await refresh();
    }
  };
}

export function bindClipEditor(card, board, index, {path, refresh, updatePrompt}, tasks) {
  const clip = board.clips[index];
  const heading = card.querySelector("h3").textContent;
  const picker = setupFramePicker(card, board, index, () => editing.syncEditor());
  const button = card.querySelector("[data-generate]");
  const select = card.querySelector("[data-history]");
  const review = card.querySelector(".mv-regenerate-dialog");
  const confirmVersion = review.querySelector("[data-confirm-version]");
  const dismiss = review.querySelector("[data-dismiss]");
  // Only the prompt text survives a close (as a local draft); model, ratio, frames and the rest
  // reset on the next open. So the first close after an edit asks once, in place, before discarding.
  let edited = false;
  const editorStatus = review.querySelector("[data-editor-status]");
  const markEdited = () => {
    edited = true;
    if (!review.dataset.discardArmed) return;
    delete review.dataset.discardArmed;
    editorStatus.dataset.tone = "";
    editorStatus.textContent = "";
    editing.syncEditor();
  };
  review.addEventListener("input", markEdited);
  review.addEventListener("change", markEdited);
  review.querySelector("[data-frames]").addEventListener("framechange", markEdited);
  review.addEventListener("close", () => { if (!review.open) delete review.dataset.discardArmed; });
  function requestClose() {
    // While a rewrite runs the editor closes as 关闭: the rewrite carries on and reopening resumes it.
    const busy = editing.syncEditor();
    if (!edited || busy || review.dataset.discardArmed || card.dataset.submitting === "true") { review.close(); return; }
    review.dataset.discardArmed = "true";
    editorStatus.hidden = false;
    editorStatus.dataset.tone = "warn";
    editorStatus.textContent = "本次修改尚未提交。关闭后提示词会存为草稿，模型、画面比例、首尾帧等设置不会保留。再点一次「放弃修改」或按 Esc 关闭。";
    editing.syncEditor();
    dismiss.focus();
  }
  dismiss.onclick = requestClose;
  const closeButton = review.querySelector("[data-close-dialog]");
  if (closeButton) closeButton.onclick = requestClose;
  review.addEventListener("cancel", event => {
    if (!edited || review.dataset.discardArmed || editing.syncEditor()) return;
    event.preventDefault();
    requestClose();
  });
  // Backdrop clicks arrive as cancel too (app.js), so they get the same guard as Esc.
  const clipPath = path + "/clips/" + index;
  const promptDraft = bindPromptDraft(review);
  const references = bindEditorReferences(review, board, clip, {
    onChange:promptDraft.save, syncEditor:() => editing.syncEditor()
  });
  const versions = bindEditorSource(review, board, index, select, {
    picker, references, draft:promptDraft, onLoad:() => editing.sourceChanged()
  });
  const editing = bindPromptEditing(card, board, index, {
    review, select, clipPath, tasks, promptDraft, picker, references, versions, updatePrompt
  });
  bindGenerationSubmit(card, review, clip, {
    clipPath, references, picker, versions, refresh, updatePrompt, onSubmitted() {
      editing.submitted();
      tasks.notify(board.record_id);
    }
  });
  const openDraft = card.querySelector("[data-rewrite-feedback] button");
  function openEditor(trigger) {
    if (review.open || trigger.disabled || card.inert) return;
    const hasVideo = select.options.length > 0;
    const dialogTitle = review.querySelector("h3");
    dialogTitle.textContent = hasVideo ? "生成" + heading + " 的新版本" : "生成" + heading + " 的视频";
    if (clip.plan?.entry) {
      const badge = document.createElement("span");
      badge.className = "mv-entry-badge";
      badge.dataset.entry = clip.plan.entry;
      badge.textContent = clip.plan.entry;
      dialogTitle.append(" ", badge);
    }
    confirmVersion.textContent = hasVideo ? "生成新版本" : "确认生成";
    editing.prepare(trigger === openDraft);
    edited = trigger === openDraft && edited;
    showEditorDialog(card, review, button, trigger === openDraft);
  }
  button.onclick = openDraft.onclick = event => openEditor(event.currentTarget);
  return {...picker, syncRewriteFeedback:editing.syncRewriteFeedback, openGeneration:() => openEditor(button)};
}
