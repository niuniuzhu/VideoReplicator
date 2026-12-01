export function bindPromptDraft(review) {
  const prompt = review.querySelector("[data-run-prompt]");
  const discard = review.querySelector("[data-discard-draft]");
  const label = review.querySelector("[data-prompt-label]");
  const editorStatus = review.querySelector("[data-editor-status]");
  let key;
  let original;
  function restore(draftKey, text) {
    key = draftKey;
    original = text;
    prompt.value = original;
    try { prompt.value = localStorage.getItem(key) ?? original; } catch {}
    discard.hidden = prompt.value === original;
    label.textContent = discard.hidden ? "分镜提示词" : "分镜提示词 · 已恢复草稿";
    return !discard.hidden;
  }
  function save() {
    if (editorStatus.dataset.referenceError) {editorStatus.textContent = ""; delete editorStatus.dataset.referenceError;}
    draft.dirty = true;
    discard.hidden = prompt.value === original;
    try {
      if (discard.hidden) localStorage.removeItem(key);
      else localStorage.setItem(key, prompt.value);
      label.textContent = discard.hidden ? "分镜提示词" : "分镜提示词 · 草稿已存";
    } catch { label.textContent = "分镜提示词 · 草稿未保存"; }
  }
  prompt.oninput = save;
  function clearSubmitted() {
    try { if (localStorage.getItem(key) === prompt.value) localStorage.removeItem(key); } catch {}
  }
  const draft = {restore, save, clearSubmitted, dirty:false, get original() { return original; }};
  return draft;
}

function bindGenerationParameters(review, clip, isLast, defaultSeed, picker, draft) {
  const ending = review.querySelector("[data-ending]");
  const duration = Number(clip.end) - Number(clip.start);
  const maxEnding = Math.max(0, Math.floor((30 - duration) * 10 + 0.000001) / 10);
  ending.max = maxEnding;
  ending.disabled = !isLast || !maxEnding;
  review.querySelector("[data-ending-field]").hidden = !isLast;
  function showEnding() {
    review.querySelector("[data-ending-hint]").textContent = maxEnding ?
      "原曲结束后继续表演 · 总时长 " + (duration + Number(ending.value)).toFixed(2) + " 秒（最多延长 " + maxEnding + " 秒）" :
      "本镜已达 30 秒，需缩短最后分镜后设置延长";
  }
  ending.oninput = showEnding;
  const reuseSeed = review.querySelector("[data-reuse-seed]");
  const resetters = [];
  for (const [key,label] of [["model","生成模型"],["resolution","分辨率"],["ratio","画面比例"],["deflicker","去闪烁"]]) {
    const field = review.querySelector("[data-"+key+"]");
    const undo = document.createElement("button");
    undo.type = "button";
    undo.className = "text-button";
    undo.hidden = true;
    field.parentElement.after(undo);
    const group = document.createElement("div");
    group.className = "mv-parameter";
    undo.before(group);
    group.append(field.parentElement, undo);
    field.addEventListener("change", () => {
      const original = field.dataset.original;
      const display = Array.from(field.options).find(option => option.value === original)?.text || original;
      undo.textContent = "还原为 " + display;
      undo.ariaLabel = "将" + label + "还原为 " + display;
      undo.hidden = field.value === original;
      draft.dirty = true;
    });
    undo.onclick = () => {field.value = field.dataset.original; undo.hidden = true; field.focus();};
    resetters.push(undo);
  }
  review.querySelector("[data-frames]").addEventListener("framechange",() => {draft.dirty = true;});
  function restore(settings, settingsSource, sourceLabel) {
    const seed = String(settings.result_seed ?? settings.seed ?? defaultSeed ?? "");
    const inherit = reuseSeed.options[1];
    inherit.disabled = !seed;
    inherit.value = seed || "inherit";
    const version = sourceLabel.match(/V\d+/)?.[0];
    inherit.textContent = version ? "沿用 " + version + " 的种子" : "沿用来源种子";
    reuseSeed.selectedIndex = seed ? 1 : 0;
    review.querySelector("[data-model]").value = settings.remote_metadata?.effective_params?.model ?? settings.model ?? (settingsSource ? "h3" : "pi-H3");
    review.querySelector("[data-resolution]").value = settings.resolution || "720p";
    review.querySelector("[data-ratio]").value = settings.ratio || "adaptive";
    review.querySelector("[data-deflicker]").value = String(settings.remote_metadata?.effective_params?.deflicker ?? settings.deflicker ?? Boolean(settingsSource));
    for (const field of review.querySelectorAll("[data-model],[data-resolution],[data-ratio],[data-deflicker]")) field.dataset.original = field.value;
    picker.restore(settings);
    ending.value = settings.ending_seconds || 0;
    showEnding();
    resetters.forEach(button => {button.hidden = true;});
  }
  function submission() {
    return {
      ...(reuseSeed.value ? {seed:reuseSeed.value} : {random_seed:true}),
      resolution:review.querySelector("[data-resolution]").value,
      ratio:review.querySelector("[data-ratio]").value,
      model:review.querySelector("[data-model]").value,
      deflicker:review.querySelector("[data-deflicker]").value === "true",
      ...endingParams()
    };
  }
  function endingParams() { return isLast ? {ending_seconds:Number(ending.value)} : {}; }
  return {restore, submission, endingParams, validEnding:() => !isLast || ending.reportValidity()};
}

export function bindEditorSource(review, board, index, select, {picker, references, draft, onLoad}) {
  const clip = board.clips[index];
  const fixedImages = !!board.script_version;
  const source = review.querySelector("[data-source]");
  let activeSource, settingsSource;
  const isLast = index === board.clips.length - 1;
  const parameters = bindGenerationParameters(review, clip, isLast, board.seed, picker, draft);
  function loadSource(promptTake = null) {
    activeSource = source.value;
    const request = select.videoRequests?.get(activeSource) || {};
    settingsSource = activeSource || (board.image_history ? select.value : "");
    const settings = select.videoRequests?.get(settingsSource) || {};
    const expectedEdit = clip.edit_number || 0;
    let baseline = (!fixedImages && request.clip_inputs) || {
      prompt:clip.revisions?.at(-1) ?? clip.prompt, images:references.defaultPhotos(), excluded_images:clip.excluded_images
    };
    if (!fixedImages && promptTake?.request.clip_inputs) baseline = {...baseline, prompt:promptTake.request.clip_inputs.prompt};
    const draftKey = ["mv-prompt",board.record_id,board.number,index,promptTake?.id || activeSource || "default",...(fixedImages?[expectedEdit]:[])].join(":");
    const restoredDraft = draft.restore(draftKey, baseline.prompt);
    const caption = review.querySelector("[data-source-caption]");
    const fallback = activeSource && !request.clip_inputs ? "提示词与参考图使用本镜默认内容" : "";
    const single = select.options.length === 1;
    caption.textContent = [single ? (activeSource ? "基于" : "") + source.selectedOptions[0].text : "", fallback].filter(Boolean).join(" · ");
    caption.hidden = !caption.textContent || !select.options.length;
    references.reset(baseline);
    parameters.restore(settings, settingsSource, source.selectedOptions[0].text);
    draft.dirty = restoredDraft;
    versions.expectedEdit = expectedEdit;
    onLoad();
  }
  review.addEventListener("input",event => { if (event.target !== source) draft.dirty = true; });
  source.onchange = () => {
    if (source.value === activeSource) return;
    const target = source.selectedOptions[0].text;
    const request = select.videoRequests?.get(source.value);
    const lines = [
      "切换参数来源到「" + target + "」？",
      fixedImages ? "载入生成参数，使用本镜的图和默认提示词。" : "本次生成的分镜提示词、参考图、分辨率、画面比例、去闪烁、种子设置、首尾帧及延续运镜设置" + (isLast ? "、片尾延长时间" : "") + "都会重新载入。"
    ];
    if (source.value && !request?.clip_inputs) lines.push("该版本未记录提示词和参考图，这两项将使用当前分镜的默认内容。");
    if (draft.dirty) lines.push("继续切换会覆盖本次尚未保存的修改。");
    if (window.confirm(lines.join("\n\n"))) loadSource();
    else source.value = activeSource;
  };
  function prepare(resume) {
    source.replaceChildren(new Option("当前分镜",""), ...Array.from(select.options,o => {
      const parts = (o.dataset.label || o.text).split(" · ");
      return new Option([parts[0], ...parts.filter(p => p.includes(":"))].join(" · "),o.value);
    }));
    source.value = resume ? activeSource : fixedImages || board.image_history ? "" : select.value;
    const sourceField = source.closest("[data-source-field]");
    const changeSource = sourceField.querySelector("details");
    changeSource.open = false;
    changeSource.hidden = select.options.length !== 1;
    (changeSource.hidden ? sourceField : changeSource).append(source.parentElement);
    sourceField.hidden = !select.options.length;
    sourceField.querySelector("[data-source-caption]").hidden = changeSource.hidden;
    if (!resume) loadSource(select.failedTake || (!source.value && board.image_history ? select.takes?.get(select.value) : null));
  }
  function generationSettings() {
    return {
      ...parameters.submission(),
      source_job_id:settingsSource || null,
      ...(settingsSource && (!activeSource || fixedImages) ? {use_current_clip_inputs:true} : {})
    };
  }
  const versions = {prepare, generationSettings, endingParams:parameters.endingParams, validEnding:parameters.validEnding, expectedEdit:undefined};
  return versions;
}
