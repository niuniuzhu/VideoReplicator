import {source} from "./app.js";
export function bindRewriteSession(card, board, index, {review, select, clipPath, tasks, promptDraft, picker, references, versions, history, syncEditor}) {
  const clip = board.clips[index];
  const prompt = review.querySelector("[data-run-prompt]");
  const promptEditor = review.querySelector("[data-prompt-editor]");
  const scope = "rewrite/" + board.number + "/" + index;
  const rewrite = review.querySelector("[data-rewrite]");
  const draft = review.querySelector("[data-draft]");
  const editorStatus = review.querySelector("[data-editor-status]");
  const requirements = review.querySelector("[data-requirements]");
  let drafting = false;
  // The selected take and the chosen parameter source can differ. Retain the
  // editor for the take that started this rewrite across repeated opens.
  let draftEntry = null;
  let waitingTrace = null;
  let rewriteError = "";
  const feedback = card.querySelector("[data-rewrite-feedback]");
  const feedbackText = feedback.querySelector("[role=status]");
  const openDraft = feedback.querySelector("button");
  function syncRewriteFeedback() {
    const task = tasks.states[scope];
    const busy = drafting || task?.status === "running";
    const ready = draftEntry !== null && !busy && !rewriteError;
    const message = busy ? "正在改写" : ready ? "草稿已就绪" : rewriteError;
    if (message !== feedbackText.textContent) feedbackText.textContent = message;
    feedbackText.title = message;
    feedback.hidden = !message;
    openDraft.hidden = !ready;
    return busy;
  }
  function sync() {
    const task = tasks.states[scope];
    if (waitingTrace && task?.trace === waitingTrace && task.status !== "running") {
      waitingTrace = null;
      if (task.result?.prompt && !promptDraft.dirty) {
        draftEntry = select.value;
        history.loadRewrite(task.result.prompt);
        editorStatus.textContent = "已载入新草稿。";
      }
    }
    const busy = syncRewriteFeedback();
    return {task, busy};
  }
  draft.onclick = () => {
    draftEntry = select.value;
    history.loadRewrite(tasks.states[scope].result.prompt);
  };
  rewrite.onclick = async () => {
    if (rewrite.disabled || drafting) return;
    if (!versions.validEnding()) return;
    const instructions = requirements.value.trim() || (references.hasExcluded ? "移除对已移除参考图的引用和相关描述，保留其余表演与运镜要求。" : "");
    if (!instructions) { requirements.focus(); editorStatus.textContent = "请填写改写要求。"; return; }
    promptEditor.open = true;
    const initialPrompt = prompt.value;
    draftEntry = select.value;
    rewriteError = "";
    drafting = true;
    syncEditor();
    try {
      const result = await tasks.submit(clipPath + "/rewrite", {
        expected:versions.expectedEdit, prompt:initialPrompt, requirements:instructions,
        ...versions.endingParams(),
        ...picker.rewriteFrames(), ...await references.requestInputs({includeBaseline:true})
      }, tasks.states[scope]?.trace || "", "operations");
      if (prompt.value === initialPrompt) {
        history.loadRewrite(result.prompt);
        editorStatus.textContent = "已载入新草稿。";
      } else editorStatus.textContent = "草稿已就绪，可载入替换当前文字。";
    } catch (error) {
      draftEntry = null;
      editorStatus.textContent = error.message;
      if (!review.open) rewriteError = "改写失败：" + error.message;
    } finally {
      drafting = false;
      syncEditor();
    }
  };
  function prepare(openDraftRequested) {
    const resume = drafting || (draftEntry !== null && versions.expectedEdit === (clip.edit_number || 0) &&
      (openDraftRequested || select.value === draftEntry));
    versions.prepare(resume);
    if (!resume) {
      const task = tasks.states[scope];
      waitingTrace = task?.status === "running" ? task.trace : null;
    }
    rewriteError = "";
    syncEditor();
  }
  return {prepare, sync, syncRewriteFeedback, forgetEntry() { draftEntry = null; }};
}
