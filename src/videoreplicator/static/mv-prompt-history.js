export function bindPromptHistory(review, clip, promptDraft, forgetEntry) {
  const prompt = review.querySelector("[data-run-prompt]");
  const promptEditor = review.querySelector("[data-prompt-editor]");
  const discardDraft = review.querySelector("[data-discard-draft]");
  function applyText(value) {
    prompt.value = value;
    prompt.dispatchEvent(new Event("input", {bubbles:true}));
    if (promptEditor.open) prompt.focus();
  }
  const undoRewrite = review.querySelector("[data-undo-rewrite]");
  let previousPrompt;
  function loadRewrite(value) {
    previousPrompt = prompt.value;
    applyText(value);
    undoRewrite.hidden = false;
  }
  undoRewrite.onclick = () => { applyText(previousPrompt); undoRewrite.hidden = true; forgetEntry(); };
  discardDraft.onclick = () => { applyText(promptDraft.original); undoRewrite.hidden = true; forgetEntry(); };
  return {loadRewrite,
    reset() { undoRewrite.hidden = true; },
    lock(locked) {
      undoRewrite.disabled = discardDraft.disabled = locked;
    }
  };
}
