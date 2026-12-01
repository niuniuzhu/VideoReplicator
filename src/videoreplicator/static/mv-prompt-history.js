export function bindPromptHistory(review, clip, promptDraft, forgetEntry) {
  const prompt = review.querySelector("[data-run-prompt]");
  const promptEditor = review.querySelector("[data-prompt-editor]");
  const discardDraft = review.querySelector("[data-discard-draft]");
  const revisions = review.querySelector("[data-revisions]");
  const history = revisions.querySelector("select");
  function updateRevisions() {
    revisions.hidden = !clip.revisions?.length;
    history.replaceChildren(...[clip.prompt,...(clip.revisions || [])].map((_,i) => new Option("提示词 R" + (i+1),i)));
    history.selectedIndex = history.options.length - 1;
  }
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
  revisions.querySelector("[data-restore]").onclick = () => applyText([clip.prompt,...(clip.revisions || [])][history.selectedIndex]);
  discardDraft.onclick = () => { applyText(promptDraft.original); undoRewrite.hidden = true; forgetEntry(); };
  return {loadRewrite, updateRevisions,
    reset() { undoRewrite.hidden = true; updateRevisions(); },
    lock(locked) {
      history.disabled = undoRewrite.disabled = discardDraft.disabled = locked;
      revisions.querySelector("[data-restore]").disabled = locked;
    }
  };
}

export function bindSaveDefault(review, clip, clipPath, versions, references, onSaved) {
  const prompt = review.querySelector("[data-run-prompt]");
  const saveDefault = review.querySelector("[data-save-default]");
  saveDefault.onclick = async () => {
    saveDefault.parentElement.hidePopover();
    if (!references.checkReferences(prompt)) return;
    review.inert = true;
    try {
      const edited = await api(clipPath, {method:"PUT", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({expected:versions.expectedEdit,prompt:prompt.value,...await references.requestInputs({includeBaseline:true})})});
      Object.assign(clip, edited);
      versions.expectedEdit = edited.edit_number;
      onSaved();
      notice("已保存为本镜默认内容。");
    } catch (error) { notice(error.message,true); }
    finally { review.inert = false; }
  };
}
