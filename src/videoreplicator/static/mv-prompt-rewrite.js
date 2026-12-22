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
  let draftingMode = "rewrite";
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
    const message = busy ? (drafting && draftingMode === "regenerate" ? "正在重新生成" : "正在改写") : ready ? "草稿已就绪" : rewriteError;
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
        editorStatus.dataset.tone = "";
        editorStatus.textContent = "已载入新草稿。";
      }
    }
    const busy = syncRewriteFeedback();
    const hasInstructions = Boolean(requirements.value.trim() || references.hasExcluded);
    return {task, busy, mode: drafting ? draftingMode : (hasInstructions ? "rewrite" : "regenerate")};
  }
  draft.onclick = () => {
    draftEntry = select.value;
    history.loadRewrite(tasks.states[scope].result.prompt);
  };
  async function runAI({isRegenerate, instructions}) {
    if (drafting || rewrite.disabled) return;
    if (!versions.validEnding()) return;
    promptEditor.open = true;
    const initialPrompt = prompt.value;
    draftEntry = select.value;
    rewriteError = "";
    drafting = true;
    draftingMode = isRegenerate ? "regenerate" : "rewrite";
    syncEditor();
    try {
      const payload = {
        expected: versions.expectedEdit,
        ...(isRegenerate ? {regenerate: true} : {prompt: initialPrompt, requirements: instructions}),
        ...versions.endingParams(),
        ...picker.rewriteFrames(),
        ...await references.requestInputs({includeBaseline: true})
      };
      const result = await tasks.submit(clipPath + "/rewrite", payload, tasks.states[scope]?.trace || "", "operations");
      editorStatus.dataset.tone = "";
      if (prompt.value === initialPrompt) {
        history.loadRewrite(result.prompt);
        editorStatus.textContent = isRegenerate ? "已重新生成提示词。" : "已载入新草稿。";
      } else editorStatus.textContent = "草稿已就绪，可载入替换当前文字。";
    } catch (error) {
      draftEntry = null;
      editorStatus.dataset.tone = "error";
      editorStatus.textContent = error.message;
      if (!review.open) rewriteError = (isRegenerate ? "重新生成失败：" : "改写失败：") + error.message;
    } finally {
      drafting = false;
      syncEditor();
    }
  }
  rewrite.onclick = () => {
    const instructions = requirements.value.trim() || (references.hasExcluded ? "移除对已移除参考图的引用和相关描述，保留其余表演与运镜要求。" : "");
    return runAI({isRegenerate: !instructions, instructions});
  };
  requirements.addEventListener("input", () => syncEditor());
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
