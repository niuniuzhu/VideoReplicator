import {bindRewriteSession} from "./mv-prompt-rewrite.js";
import {bindPromptHistory, bindSaveDefault} from "./mv-prompt-history.js";
import {setupFramePicker} from "./mv-frame-picker.js";
import {bindEditorSource, bindPromptDraft} from "./mv-editor-source.js";
import {bindEditorReferences} from "./mv-editor-references.js";
export {asDataURL, storedBlob, readReference, positionPhoto, bindPhotoStack} from "./mv-editor-references.js";

export const effectivePrompt = clip => clip.revisions?.at(-1) ?? clip.prompt;

function showEditorDialog(card, review, button, focusPrompt) {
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
    if (!review.open && !document.querySelector("dialog:modal")) button.focus({preventScroll:true});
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
  const saveDefault = review.querySelector("[data-save-default]");
  const promptEditor = review.querySelector("[data-prompt-editor]");
  const rewrite = review.querySelector("[data-rewrite]");
  const draft = review.querySelector("[data-draft]");
  const editorStatus = review.querySelector("[data-editor-status]");
  const requirements = review.querySelector("[data-requirements]");
  const history = bindPromptHistory(review, clip, promptDraft, () => session.forgetEntry());
  const session = bindRewriteSession(card, board, index, {
    review, select, clipPath, tasks, promptDraft, picker, references, versions, history, syncEditor
  });
  function syncEditor() {
    const {task, busy} = session.sync();
    const locked = busy || references.reading;
    const stale = versions.expectedEdit !== (clip.edit_number || 0);
    review.querySelector("[data-frames]").inert = busy;
    rewrite.disabled = locked || stale || picker.reading;
    rewrite.textContent = busy ? "正在改写…" : "改写";
    review.querySelector("[data-rewrite-wait]").hidden = !busy;
    editorStatus.hidden = busy;
    prompt.readOnly = requirements.readOnly = busy;
    source.disabled = draft.disabled = locked;
    confirmVersion.disabled = locked || picker.reading;
    history.lock(locked);
    references.updateReferenceSelection(locked);
    dismiss.textContent = busy ? "关闭" : "取消";
    draft.hidden = !task?.result?.prompt;
    saveDefault.disabled = stale || locked;
    if (stale) {
      editorStatus.textContent = "本镜默认内容已更新。请重新打开后再保存。";
    } else if (task?.error) editorStatus.textContent = task.error;
  }
  review.addEventListener("close",() => { if (!review.open && tasks.refreshEditor === syncEditor) tasks.refreshEditor = null; });
  bindSaveDefault(review, clip, clipPath, versions, references, () => {
    updatePrompt();
    history.updateRevisions();
    syncEditor();
    session.forgetEntry();
  });
  function sourceChanged() {
    session.forgetEntry();
    requirements.value = "";
    history.reset();
    promptEditor.open = true;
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

function bindGenerationSubmit(card, review, index, {clipPath, references, picker, versions, updateJumpStatus, refresh, onSubmitted}) {
  const button = card.querySelector("[data-generate]");
  const status = card.querySelector("[data-clip-status]");
  const confirmVersion = review.querySelector("[data-confirm-version]");
  const prompt = review.querySelector("[data-run-prompt]");
  confirmVersion.onclick = async event => {
    if (!review.open || confirmVersion.disabled || event.detail > 1 || button.disabled || card.dataset.submitting === "true") return;
    if (!versions.validEnding()) return;
    if (!references.checkReferences(prompt)) return;
    review.close();
    button.disabled = true;
    card.dataset.submitting = "true";
    status.dataset.state = "running";
    status.setAttribute("role", "status");
    status.textContent = "正在提交…";
    updateJumpStatus(index, "正在提交", "running");
    try {
      await post(clipPath + "/videos", {
        ...versions.generationSettings(),
        ...await references.requestInputs(),
        prompt:prompt.value,
        ...await picker.submission(),
        edit_number:versions.expectedEdit
      });
      delete card.dataset.submitting;
      onSubmitted();
      await refresh();
    } catch (error) {
      delete card.dataset.submitting;
      status.dataset.state = "failed";
      status.setAttribute("role", "status");
      status.textContent = error.message;
      button.disabled = false;
      updateJumpStatus(index, "提交失败", "failed");
      if (error.message.includes("已有视频生成任务")) await refresh();
    }
  };
}

export function bindClipEditor(card, board, index, {path, refresh, updateJumpStatus, updatePrompt}, tasks) {
  const clip = board.clips[index];
  const heading = card.querySelector("h3").textContent;
  const picker = setupFramePicker(card, board, index, () => editing.syncEditor());
  const button = card.querySelector("[data-generate]");
  const select = card.querySelector("[data-history]");
  const review = card.querySelector(".mv-regenerate-dialog");
  const confirmVersion = review.querySelector("[data-confirm-version]");
  const dismiss = review.querySelector("[data-dismiss]");
  dismiss.onclick = () => review.close();
  review.onclick = event => {
    if (event.target !== review || event.detail > 1) return;
    const rect = review.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) review.close();
  };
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
  bindGenerationSubmit(card, review, index, {
    clipPath, references, picker, versions, updateJumpStatus, refresh, onSubmitted() {
      editing.submitted();
      tasks.notify(board.record_id);
    }
  });
  const openDraft = card.querySelector("[data-rewrite-feedback] button");
  function openEditor(trigger) {
    if (review.open || trigger.disabled || card.inert) return;
    const hasVideo = select.options.length > 0;
    review.querySelector("h3").textContent = hasVideo ? "生成" + heading + " 的新版本" : "生成" + heading + " 的视频";
    confirmVersion.textContent = hasVideo ? "生成新版本" : "确认生成";
    editing.prepare(trigger === openDraft);
    showEditorDialog(card, review, button, trigger === openDraft);
  }
  button.onclick = openDraft.onclick = event => openEditor(event.currentTarget);
  return {...picker, syncRewriteFeedback:editing.syncRewriteFeedback, openGeneration:() => openEditor(button)};
}
