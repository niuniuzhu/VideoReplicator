
export function positionPhoto(card,i) {
  card.style.setProperty("--col", i);
  card.style.setProperty("--layer", 10 - i);
  card.dataset.number = i + 1;
}

export function bindPhotoStack(group,gallery,stack,close,showImages) {
  close.onclick = () => {
    showImages(false);
    stack.focus();
  };
  stack.onclick = () => {
    showImages(true);
    gallery.querySelector(".mv-photo:not([hidden]) button")?.focus();
  };
  group.onpointerenter = event => {
    if (event.pointerType === "mouse") showImages(true);
  };
  group.onpointermove = event => {
    const replacement = gallery.querySelector(".mv-replacement");
    if (replacement && !replacement.contains(event.target)) replacement.classList.remove("mv-replacement");
  };
  group.onpointerleave = () => {
    if (!group.querySelector(":focus-visible")) showImages(false);
  };
  group.onfocusout = event => {
    if (event.relatedTarget && !group.contains(event.relatedTarget)) showImages(false);
  };
  group.onkeydown = event => {
    if (event.key === "Escape" && group.classList.contains("expanded")) {
      event.preventDefault();
      showImages(false);
      stack.focus();
    }
  };
}

export function asDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("素材读取失败"));
    reader.readAsDataURL(blob);
  });
}

export async function readReference(file) {
  const data = await asDataURL(file);
  if (!/^data:image\/(png|jpeg|webp);base64,/.test(data)) {
    throw new Error("请选择 PNG、JPEG 或 WebP 参考图。");
  }
  const preview = new Image();
  preview.src = data;
  try { await preview.decode(); }
  catch { throw new Error("无法读取参考图：" + file.name); }
  return {name:file.name, data};
}

export async function storedBlob(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("读取已保存的素材失败，请重新打开记录。");
  return response.blob();
}

export const effectivePrompt = clip => clip.revisions?.at(-1) ?? clip.prompt;

function setupFramePicker(card, board, index) {
  const panel = card.querySelector("[data-frames]");
  const values = {};
  let motion;
  const roles = {first_frame:"首帧", last_frame:"尾帧"};
  const base = "/mv/records/" + board.record_id + "/frame-sources";
  const refreshers = [];
  const restorers = [];
  let revision = 0;
  let jobs = [];
  function updateSummary() {
    Object.keys(roles).forEach((role,i) => {
      const empty = panel.children[i]?.querySelector("[data-frame-empty]");
      if (empty) empty.hidden = !!values[role];
    });
    const labels = Object.keys(roles).filter(role => values[role]).map(role => roles[role]);
    const hint = card.querySelector("[data-rewrite-frames]");
    hint.textContent = labels.length ? "将参考" + labels.join("、") : "";
    hint.hidden = !labels.length;
  }
  function thumbnail(job, edge) {
    const img = new Image();
    img.alt = "";
    img.loading = "lazy";
    img.src = "/api" + base + "/" + encodeURIComponent(job.id) + "/" + edge;
    return img;
  }
  function sourceName(job, edge) {
    return `V${job.version} · 分镜 ${job.clip_index + 1} · ${date(job.created_at)} · ${roles[edge]}`;
  }
  for (const [role, label] of Object.entries(roles)) {
    const first = role === "first_frame";
    const preferred = first ? "last_frame" : "first_frame";
    const neighbor = index + (first ? -1 : 1);
    const slot = document.createElement("div");
    slot.innerHTML = `<strong>${label}</strong><span class="muted" data-frame-empty>未设置</span>
      <div data-choice></div><div class="mv-frame-actions">
      <button type="button" class="secondary" data-library>从成片取帧</button>
      <button type="button" class="secondary" data-upload>上传图片</button>
      <button type="button" class="icon-button" data-remove hidden aria-label="移除${label}" title="移除${label}">${icon("close")}</button>
      <input type="file" accept="image/png,image/jpeg,image/webp" hidden></div>
      <span role="status"></span>`;
    panel.append(slot);
    const choice = slot.querySelector("[data-choice]");
    const library = slot.querySelector("[data-library]");
    const remove = slot.querySelector("[data-remove]");
    const file = slot.querySelector("input");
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
    function select(value, img, description) {
      panel.dispatchEvent(new Event("framechange"));
      values[role] = value;
      if (first) {
        const eligible = value.edge === "last_frame";
        const plan = board.clips[index].plan;
        motion.checked = eligible && (!plan || plan.entry === "同镜续段");
        motion.parentElement.hidden = !eligible;
      }
      const caption = document.createElement("span");
      caption.dataset.frameCaption = "";
      const match = value.job_id && description.match(/^V(\d+)\s*(?:·\s*)?分镜\s*(\d+)(?:\s*·\s*(.+?)\s*·|\s*·?)\s*(?:首帧|尾帧)$/);
      const sourceVersion = description.match(/^(.*?)[（(](分镜版\s*V\d+)[）)]$/);
      caption.textContent = match ? `取自分镜 ${match[2]} · V${match[1]} 的${roles[value.edge]}` : sourceVersion ? sourceVersion[1].trim() : description;
      if (match?.[3] || sourceVersion) {
        const time = document.createElement("small");
        time.textContent = match?.[3] || sourceVersion[2];
        caption.append(time);
      }
      const preview = document.createElement("span");
      preview.className = "mv-frame-thumb";
      preview.append(img);
      choice.replaceChildren(preview, caption, remove);
      remove.hidden = false;
      status.textContent = "";
      updateSummary();
    }
    function recommend() {
      if (values[role] || panel.hidden) return;
      const incoming = board.clips[first ? index : index + 1]?.plan;
      if (incoming && incoming.entry !== "同镜续段") return;
      const choiceId = board.clips[neighbor]?.selected_video;
      const job = jobs.find(j => j.id === choiceId && j.status === "succeeded")
        || jobs.find(j => j.request.clip_index === neighbor && j.status === "succeeded");
      if (!job) { choice.replaceChildren(); recommendation = null; return; }
      if (recommendation === job.id) return;
      recommendation = job.id;
      const button = document.createElement("button");
      button.type = "button"; button.className = "secondary";
      const img = thumbnail(job, preferred);
      button.disabled = true;
      img.onload = () => { button.disabled = false; };
      img.onerror = () => { status.textContent = "推荐画面读取失败，可从成片重新选取或上传图片。"; };
      const description = `分镜 ${neighbor + 1} 的${roles[preferred]}`;
      button.append(img, "使用" + description);
      button.onclick = () => select({job_id:job.id, edge:preferred}, img,
        sourceName({version:board.number, clip_index:neighbor, created_at:job.created_at}, preferred));
      choice.replaceChildren(button);
    }
    refreshers.push(recommend);
    function clear() {
      panel.dispatchEvent(new Event("framechange"));
      delete values[role];
      if (first) {
        motion.checked = false;
        motion.parentElement.hidden = true;
      }
      choice.replaceChildren();
      recommendation = null;
      remove.hidden = true;
      updateSummary();
      status.textContent = "";
      recommend();
    }
    remove.onclick = clear;
    restorers.push(request => {
      const frame = request[role];
      if (!frame) return clear();
      const fromClip = frame.job_id && frame.edge;
      const img = new Image();
      img.alt = "";
      img.src = frame.url || frame.data || thumbnail({id:frame.job_id}, frame.edge).src;
      select(frame, img, frame.name || label);
      if (first) motion.checked = Boolean(fromClip && frame.edge === "last_frame" && (request.video_url || request.continue_motion));
    });
    slot.querySelector("[data-upload]").onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files[0];
      if (!f) return;
      file.value = "";
      const uploadRevision = revision;
      try {
        if (f.size > 24 * 1024 ** 2) throw new Error("图片编码后超过 32 MiB");
        const url = await asDataURL(f);
        const img = new Image();
        img.alt = ""; img.src = url;
        await img.decode();
        if (img.naturalWidth * img.naturalHeight > 32000000) throw new Error("图片超过 3200 万像素");
        if (uploadRevision !== revision) return;
        select({name:f.name,data:url}, img, f.name);
      } catch (error) { status.textContent = error.message; }
    };
    library.onclick = async () => {
      const dialog = library.closest("dialog");
      const scroll = window.scrollY;
      const body = dialog.querySelector(".mv-regenerate-body");
      const bodyScroll = body.scrollTop;
      const page = document.createElement("section");
      page.className = "mv-frame-picker";
      page.innerHTML = `<header><button type="button" class="secondary" data-back>返回</button>
        <strong>为分镜 ${index+1} 选择${label}</strong></header>
        <div class="mv-picker-list"><label>分镜版本<select></select></label>
        <p role="status">读取成片中…</p><div data-groups></div></div>`;
      dialog.append(page);
      dialog.classList.add("picking-frame");
      const back = page.querySelector("[data-back]");
      const leave = () => {
        dialog.classList.remove("picking-frame");
        dialog.removeEventListener("close",leave);
        dialog.removeEventListener("keydown",escape);
        page.remove();
        if (dialog.open) {
          body.scrollTop = bodyScroll;
          library.focus({preventScroll:true});
          window.scrollTo({top:scroll,behavior:"instant"});
        }
      };
      const escape = event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); leave(); }
      };
      back.onclick = leave;
      dialog.addEventListener("keydown",escape);
      dialog.addEventListener("close",leave);
      back.focus();
      const versions = page.querySelector("select");
      const feedback = page.querySelector("[role=status]");
      const groups = page.querySelector("[data-groups]");
      async function load() {
        feedback.textContent = "读取成片中…";
        try {
          const sources = await api(base);
          if (!page.isConnected) return;
          const numbers = [...new Set([board.number,...sources.map(job => job.version)])].sort((a,b) => b-a);
          versions.replaceChildren(...numbers.map(n => new Option("V"+n,n)));
          versions.value = sources.find(job => job.version === board.number)?.version ?? sources[0]?.version ?? board.number;
          versions.parentElement.hidden = numbers.length === 1;
          function render() {
            groups.replaceChildren();
            const byShot = new Map();
            for (const job of sources.filter(j => j.version === Number(versions.value))) {
              if (!byShot.has(job.clip_index)) byShot.set(job.clip_index,[]);
              byShot.get(job.clip_index).push(job);
            }
            const adjacent = Number(versions.value) === board.number ? neighbor : -1;
            const order = [...byShot.keys()].sort((a,b) => Number(b===adjacent)-Number(a===adjacent) || a-b);
            feedback.textContent = order.length ? "" : "此版本暂无成片";
            for (const shot of order) {
              const group = document.createElement("details");
              const summary = document.createElement("summary");
              const takes = byShot.get(shot);
              summary.textContent = "分镜 " + (shot+1) + (shot===adjacent ? (first ? " · 上一镜" : " · 下一镜") : "");
              group.append(summary);
              group.open = shot === order[0];
              takes.forEach((job,i) => {
                const row = document.createElement("div");
                row.className = "mv-frame-pair";
                const take = "成片 V"+(takes.length-i);
                const adopted = job.version===board.number && board.clips[shot]?.selected_video===job.id;
                const title = document.createElement("strong");
                title.textContent = take + (adopted ? " · 已选用" : "");
                row.append(title);
                for (const edge of Object.keys(roles)) {
                  const img = thumbnail(job,edge);
                  const pick = document.createElement("button");
                  pick.type = "button"; pick.className = "secondary";
                  const caption = document.createElement("span");
                  caption.textContent = "读取"+roles[edge]+"…";
                  pick.disabled = true;
                  img.onload = () => { pick.disabled = false; caption.textContent = "取"+roles[edge]; };
                  img.onerror = () => { pick.disabled = false; caption.textContent = "重试读取"+roles[edge]; };
                  pick.append(img,caption);
                  pick.onclick = () => {
                    if (!img.naturalWidth) {
                      pick.disabled = true; caption.textContent = "读取"+roles[edge]+"…"; img.src = img.src; return;
                    }
                    select({job_id:job.id,edge},img,`分镜 ${shot+1} · ${take} · ${roles[edge]}（分镜版 V${job.version}）`);
                    leave();
                  };
                  row.append(pick);
                }
                group.append(row);
              });
              groups.append(group);
            }
          }
          versions.onchange = render;
          render();
        } catch (error) {
          feedback.textContent = error.message;
          const retry = document.createElement("button");
          retry.type = "button"; retry.textContent = "重试"; retry.onclick = load; feedback.append(retry);
        }
      }
      await load();
    };
  }
  return {updateSummary,
    rewriteFrames() {
      return Object.fromEntries(Object.entries(values).map(([role, frame]) => [
        role, frame.url ? {media_digest:frame.url.split("/").pop()} : frame
      ]));
    },
    restore(request) {
      revision++;
      restorers.forEach(restore => restore(request));
    },
    async submission() {
      const frames = {...values};
      if (motion.checked) frames.continue_motion = true;
      for (const role of Object.keys(roles)) {
        const frame = frames[role];
        if (frame?.job_id) {
          frames[role] = {job_id:frame.job_id, edge:frame.edge};
        } else if (frame?.url) {
          frames[role] = {name:frame.name, data:await asDataURL(await storedBlob(frame.url))};
        }
      }
      return frames;
    },
    update(history) { jobs = history; if (!panel.hidden) refreshers.forEach(fn => fn()); }};
}

export function bindClipEditor(card, board, index, {path, refresh, updateJumpStatus, updatePrompt}, tasks) {
  const clip = board.clips[index];
  const heading = card.querySelector("h3").textContent;
  const picker = setupFramePicker(card, board, index);
  const button = card.querySelector("[data-generate]");
  const status = card.querySelector("[data-clip-status]");
  const select = card.querySelector("[data-history]");
  const review = card.querySelector(".mv-regenerate-dialog");
  const confirmVersion = review.querySelector("[data-confirm-version]");
  const ending = review.querySelector("[data-ending]");
  const isLast = index === board.clips.length - 1;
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
  const dismiss = review.querySelector("[data-dismiss]");
  dismiss.onclick = () => review.close();
  review.onclick = event => {
    if (event.target !== review || event.detail > 1) return;
    const rect = review.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) review.close();
  };
  const source = review.querySelector("[data-source]");
  const prompt = review.querySelector("[data-run-prompt]");
  const saveDefault = review.querySelector("[data-save-default]");
  const discardDraft = review.querySelector("[data-discard-draft]");
  const promptLabel = review.querySelector("[data-prompt-label]");
  let draftKey;
  let baseline, referencePhotos, replacements, activeSource, settingsSource, dirty, expectedEdit, excluded = new Set();
  let readingPhotos = false;
  const scope = "rewrite/" + board.number + "/" + index;
  const rewrite = review.querySelector("[data-rewrite]");
  const draft = review.querySelector("[data-draft]");
  const editorStatus = review.querySelector("[data-editor-status]");
  const revisions = review.querySelector("[data-revisions]");
  const history = revisions.querySelector("select");
  function updateRevisions() {
    revisions.hidden = !clip.revisions?.length;
    history.replaceChildren(...[clip.prompt,...(clip.revisions || [])].map((_,i) => new Option("提示词 R" + (i+1),i)));
    history.selectedIndex = history.options.length - 1;
  }
  const requirements = review.querySelector("[data-requirements]");
  const undoRewrite = review.querySelector("[data-undo-rewrite]");
  let previousPrompt;
  function loadRewrite(value) {
    previousPrompt = prompt.value;
    applyText(value);
    undoRewrite.hidden = false;
  }
  undoRewrite.onclick = () => { applyText(previousPrompt); undoRewrite.hidden = true; draftEntry = null; };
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
  }
  function syncEditor() {
    const task = tasks.states[scope];
    if (waitingTrace && task?.trace === waitingTrace && task.status !== "running") {
      waitingTrace = null;
      if (task.result?.prompt && !dirty) {
        draftEntry = select.value;
        loadRewrite(task.result.prompt);
        editorStatus.textContent = "已载入新草稿。";
      }
    }
    syncRewriteFeedback();
    const busy = drafting || task?.status === "running";
    const locked = busy || readingPhotos;
    const stale = expectedEdit !== (clip.edit_number || 0);
    review.querySelector("[data-frames]").inert = busy;
    rewrite.disabled = locked || stale;
    rewrite.textContent = busy ? "正在改写…" : "改写";
    review.querySelector("[data-rewrite-wait]").hidden = !busy;
    editorStatus.hidden = busy;
    prompt.readOnly = requirements.readOnly = busy;
    source.disabled = history.disabled = undoRewrite.disabled = discardDraft.disabled = draft.disabled = confirmVersion.disabled = locked;
    for (const control of review.querySelectorAll("[data-restore], .mv-photo-change, .mv-photo-remove, [data-run-images] input")) {
      control.disabled = locked;
    }
    updateReferenceSelection();
    dismiss.textContent = busy ? "关闭" : "取消";
    draft.hidden = !task?.result?.prompt;
    saveDefault.disabled = stale || locked;
    if (stale) {
      editorStatus.textContent = "本镜默认内容已更新。请重新打开后再保存。";
    } else if (task?.error) editorStatus.textContent = task.error;
  }
  function applyText(value) {
    prompt.value = value;
    prompt.dispatchEvent(new Event("input", {bubbles:true}));
    if (promptEditor.open) prompt.focus();
  }
  draft.onclick = () => {
    draftEntry = select.value;
    loadRewrite(tasks.states[scope].result.prompt);
  };
  revisions.querySelector("[data-restore]").onclick = () => applyText([clip.prompt,...(clip.revisions || [])][history.selectedIndex]);
  rewrite.onclick = async () => {
    if (rewrite.disabled || drafting) return;
    if (isLast && !ending.reportValidity()) return;
    const instructions = requirements.value.trim() || (excluded.size ? "移除对已移除参考图的引用和相关描述，保留其余表演与运镜要求。" : "");
    if (!instructions) { requirements.focus(); editorStatus.textContent = "请填写改写要求。"; return; }
    promptEditor.open = true;
    const initialPrompt = prompt.value;
    draftEntry = select.value;
    rewriteError = "";
    drafting = true;
    syncEditor();
    try {
      const result = await tasks.submit(path + "/clips/" + index + "/rewrite", {
        expected:expectedEdit, prompt:initialPrompt, requirements:instructions,
        ...(isLast ? {ending_seconds:Number(ending.value)} : {}),
        ...picker.rewriteFrames(), images:await imageChanges(true), image_count:referencePhotos.length, excluded_images:[...excluded]
      }, tasks.states[scope]?.trace || "");
      if (prompt.value === initialPrompt) {
        loadRewrite(result.prompt);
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
  review.addEventListener("close",() => { if (!review.open && tasks.refreshEditor === syncEditor) tasks.refreshEditor = null; });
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
      dirty = true;
    });
    undo.onclick = () => {field.value = field.dataset.original; undo.hidden = true; field.focus();};
    resetters.push(undo);
  }
  review.querySelector("[data-frames]").addEventListener("framechange",() => {dirty = true;});
  const promptEditor = review.querySelector("[data-prompt-editor]");
  const photos = review.querySelector("[data-review-photos]");
  const photoGroup = photos.querySelector(".mv-images");
  const photoStack = photos.querySelector(".mv-stack");
  const gallery = photos.querySelector(".mv-gallery");
  const addPhoto = photos.querySelector(".mv-add-photo");
  const addMore = photos.querySelector(".mv-add-photo-more");
  const addFile = photos.querySelector("[data-add-reference-file]");
  function showReviewPhotos(open) {
    const remaining = gallery.querySelectorAll(".mv-photo:not([hidden])").length;
    open = open && remaining > 0;
    photoGroup.classList.toggle("expanded", open);
    photoGroup.classList.toggle("populated", remaining > 0);
    photoStack.hidden = open || !remaining;
    photoStack.setAttribute("aria-expanded", String(open));
    gallery.inert = !open;
    const canAdd = remaining < 9;
    addPhoto.hidden = !canAdd;
    addPhoto.inert = !open && remaining > 0;
    addMore.hidden = open || !remaining || !canAdd;
    photoGroup.style.setProperty("--cols", remaining + Number(canAdd));
    addPhoto.style.setProperty("--col", remaining);
    const available = Math.max(0, photos.clientWidth - photoGroup.parentElement.offsetWidth);
    photoGroup.style.setProperty("--available-step", available / Math.max(1, remaining + Number(canAdd) - 1) + "px");
  }
  bindPhotoStack(photoGroup,gallery,photoStack,photos.querySelector(".mv-close-images"),showReviewPhotos);
  function updateReferenceSelection() {
    if (!baseline) return;
    const remaining = referencePhotos.length - excluded.size;
    photos.querySelector(".mv-image-count").textContent = remaining + " / 9";
    photoStack.setAttribute("aria-label", "展开 " + remaining + " 张参考图");
    addFile.disabled = addMore.disabled = addPhoto.disabled = confirmVersion.disabled;
    let col = 0;
    for (const row of gallery.children) {
      row.hidden = excluded.has(Number(row.dataset.number));
      if (!row.hidden) {
        row.style.setProperty("--col", col++);
        const remove = row.querySelector("[data-remove-reference]");
        remove.disabled = remaining <= 1 || confirmVersion.disabled;
        remove.title = remaining <= 1 ? "至少保留一张普通参考图" : remove.ariaLabel;
      }
    }
    showReviewPhotos(photoGroup.classList.contains("expanded"));
  }
  async function readPhotos(files, apply) {
    if (!files.length || readingPhotos) return;
    const active = referencePhotos;
    readingPhotos = true;
    syncEditor();
    try {
      const selected = await Promise.all(files.map(readReference));
      if (referencePhotos !== active || !review.open || !review.isConnected) return;
      apply(selected);
      prompt.oninput();
      editorStatus.textContent = "";
    } catch (error) {
      if (referencePhotos === active && review.open) editorStatus.textContent = error.message;
    } finally {
      readingPhotos = false;
      syncEditor();
    }
  }
  addPhoto.onclick = addMore.onclick = () => addFile.click();
  addFile.onchange = () => {
    const files = [...addFile.files];
    addFile.value = "";
    if (files.length > 9 - referencePhotos.length + excluded.size) {
      editorStatus.textContent = "最多可添加 9 张参考图。";
      return;
    }
    void readPhotos(files, selected => {
      let added;
      for (const image of selected) {
        const slot = excluded.size ? Math.min(...excluded) : referencePhotos.length + 1;
        excluded.delete(slot);
        if (slot > referencePhotos.length) referencePhotos.push(image);
        replacements[slot] = image;
        added = createReviewPhoto(image, slot, true);
        const existing = gallery.children[slot-1];
        if (existing) existing.replaceWith(added);
        else gallery.append(added);
      }
      showReviewPhotos(true);
      added.querySelector(".mv-image-zoom").focus();
    });
  };
  function defaultPhotos() {
    const images = board.images.map((image,i) => clip.image_overrides?.[i+1] || image);
    while (clip.image_overrides?.[images.length+1]) images.push(clip.image_overrides[images.length+1]);
    return images;
  }
  function loadSource(promptTake = null) {
    activeSource = source.value;
    const request = select.videoRequests?.get(activeSource) || {};
    settingsSource = activeSource || (board.image_history ? select.value : "");
    const settings = select.videoRequests?.get(settingsSource) || {};
    expectedEdit = clip.edit_number || 0;
    baseline = request.clip_inputs || {prompt:clip.revisions?.at(-1) ?? clip.prompt, images:defaultPhotos(), excluded_images:clip.excluded_images};
    if (promptTake?.request.clip_inputs) baseline = {...baseline, prompt:promptTake.request.clip_inputs.prompt};
    draftKey = ["mv-prompt",board.record_id,board.number,index,promptTake?.id || activeSource || "default"].join(":");
    excluded = new Set(baseline.excluded_images || []);
    referencePhotos = [...baseline.images];
    replacements = {};
    dirty = false;
    requirements.value = ""; undoRewrite.hidden = true;
    prompt.value = baseline.prompt;
    try { prompt.value = localStorage.getItem(draftKey) ?? baseline.prompt; } catch {}
    discardDraft.hidden = prompt.value === baseline.prompt;
    promptLabel.textContent = discardDraft.hidden ? "分镜提示词" : "分镜提示词 · 已恢复草稿";
    promptEditor.open = true;
    const caption = review.querySelector("[data-source-caption]");
    const fallback = activeSource && !request.clip_inputs ? "提示词与参考图使用本镜默认内容" : "";
    const single = select.options.length === 1;
    caption.textContent = [single ? (activeSource ? "基于" : "") + source.selectedOptions[0].text : "", fallback].filter(Boolean).join(" · ");
    caption.hidden = !caption.textContent || !select.options.length;
    editorStatus.textContent = "";
    updateRevisions();
    gallery.replaceChildren(...referencePhotos.map((image,i) => createReviewPhoto(image, i+1)));
    showReviewPhotos(false);
    const seed = String(settings.result_seed ?? settings.seed ?? board.seed ?? "");
    const inherit = reuseSeed.options[1];
    inherit.disabled = !seed;
    inherit.value = seed || "inherit";
    const version = source.selectedOptions[0].text.match(/V\d+/)?.[0];
    inherit.textContent = version ? "沿用 " + version + " 的种子" : "沿用来源种子";
    reuseSeed.selectedIndex = seed ? 1 : 0;
    review.querySelector("[data-model]").value = settings.remote_metadata?.effective_params?.model ?? settings.model ?? "h3";
    review.querySelector("[data-resolution]").value = settings.resolution || "720p";
    review.querySelector("[data-ratio]").value = settings.ratio || "adaptive";
    review.querySelector("[data-deflicker]").value = String(settings.remote_metadata?.effective_params?.deflicker ?? settings.deflicker ?? true);
    for (const field of review.querySelectorAll("[data-model],[data-resolution],[data-ratio],[data-deflicker]")) field.dataset.original = field.value;
    picker.restore(settings);
    ending.value = settings.ending_seconds || 0;
    showEnding();
    dirty = !discardDraft.hidden;
    resetters.forEach(button => {button.hidden = true;});
    syncEditor();
  }
  function createReviewPhoto(image, slot, replaced = false) {
    const row = document.createElement("div");
    row.className = "mv-photo";
    positionPhoto(row,slot-1);
    const thumb = new Image();
    const showPhoto = asset => {thumb.src = asset.data || asset.url; thumb.alt = asset.name || "";};
    showPhoto(image);
    const zoom = document.createElement("button");
    zoom.type = "button"; zoom.className = "mv-image-zoom";
    zoom.setAttribute("aria-label","查看图 " + slot + " 大图");
    row.title = "图 " + slot;
    zoom.onclick = event => {
      event.preventDefault();
      const large = document.createElement("dialog");
      large.className = "mv-frame-dialog";
      large.innerHTML = '<form method="dialog"><button class="secondary">关闭</button></form>';
      const img = thumb.cloneNode(); img.className = "mv-picture-preview";
      large.append(img); document.body.append(large);
      large.onclose = () => large.remove();
      large.showModal();
    };
    const file = document.createElement("input");
    file.type = "file"; file.accept = "image/png,image/jpeg,image/webp";
    const change = document.createElement("button");
    change.type = "button"; change.className = "mv-photo-change"; change.innerHTML = "<span>替换</span>";
    change.setAttribute("aria-label","更换图 " + slot);
    file.hidden = true;
    change.onclick = () => file.click();
    row.append(thumb,zoom,change,file);
    const remove = document.createElement("button");
    remove.type = "button"; remove.className = "mv-photo-remove"; remove.textContent = "×";
    remove.dataset.removeReference = "";
    remove.title = remove.ariaLabel = "移除图 " + slot;
    remove.onclick = () => {
      excluded.add(slot); updateReferenceSelection(); prompt.oninput();
      gallery.querySelector(".mv-photo:not([hidden]) .mv-image-zoom")?.focus();
    };
    row.append(remove);
    const restore = document.createElement("button");
    restore.type = "button"; restore.className = "mv-photo-remove mv-photo-reset"; restore.textContent = "↶";
    restore.title = restore.ariaLabel = "恢复整版图 " + slot;
    const original = board.images[slot-1];
    restore.hidden = !original || (!replaced && image.url === original.url && !clip.image_overrides?.[slot]);
    file.onchange = () => {
      const selected = [...file.files];
      file.value = "";
      void readPhotos(selected, ([asset]) => {
        replacements[slot] = asset;
        showPhoto(asset);
        restore.hidden = !original;
        row.classList.add("mv-replacement");
      });
    };
    restore.onclick = () => {
      replacements[slot] = null;
      showPhoto(original);
      restore.hidden = true;
      prompt.oninput();
    };
    row.append(restore);
    return row;
  }
  async function imageChanges(includeBaseline) {
    const images = {};
    const defaults = includeBaseline ? defaultPhotos() : [];
    for (const [i,image] of referencePhotos.entries()) {
      const file = replacements[i+1];
      if (file) images[i+1] = file;
      else if (file === null) {
        const original = board.images[i];
        images[i+1] = includeBaseline ? null : {name:original.name, data:original.data || await asDataURL(await storedBlob(original.url))};
      } else if (includeBaseline && image.url !== defaults[i]?.url)
        images[i+1] = {name:image.name, data:image.data || await asDataURL(await storedBlob(image.url))};
    }
    return images;
  }
  prompt.oninput = () => {
    if (editorStatus.dataset.referenceError) {editorStatus.textContent = ""; delete editorStatus.dataset.referenceError;}
    dirty = true;
    discardDraft.hidden = prompt.value === baseline.prompt;
    try {
      if (discardDraft.hidden) localStorage.removeItem(draftKey);
      else localStorage.setItem(draftKey, prompt.value);
      promptLabel.textContent = discardDraft.hidden ? "分镜提示词" : "分镜提示词 · 草稿已存";
    } catch { promptLabel.textContent = "分镜提示词 · 草稿未保存"; }
  };
  discardDraft.onclick = () => { applyText(baseline.prompt); undoRewrite.hidden = true; draftEntry = null; };
  function checkReferences() {
    const slots = [...new Set([...prompt.value.matchAll(/<Picture ([0-9]+)>/g)].map(match => Number(match[1])))];
    const removed = slots.filter(slot => excluded.has(slot));
    const missing = slots.filter(slot => slot < 1 || slot > referencePhotos.length);
    if (!removed.length && !missing.length) return true;
    const labels = (removed.length ? removed : missing).map(slot => "<Picture " + slot + ">").join("、");
    editorStatus.textContent = removed.length ? "提示词仍引用已移除的参考图：" + labels + "。请重新添加图片，或修改提示词中的图号。" :
      "提示词引用了尚未添加的参考图：" + labels + "。请添加参考图或修改提示词。";
    editorStatus.dataset.referenceError = "true";
    showReviewPhotos(false);
    promptEditor.open = true;
    prompt.focus();
    return false;
  }
  saveDefault.onclick = async () => {
    saveDefault.parentElement.hidePopover();
    if (!checkReferences()) return;
    review.inert = true;
    try {
      const edited = await api(path + "/clips/" + index, {method:"PUT", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({expected:expectedEdit,prompt:prompt.value,images:await imageChanges(true),image_count:referencePhotos.length,excluded_images:[...excluded]})});
      Object.assign(clip,edited); expectedEdit = edited.edit_number; updatePrompt(); updateRevisions(); syncEditor();
      draftEntry = null;
      notice("已保存为本镜默认内容。");
    } catch (error) { notice(error.message,true); }
    finally { review.inert = false; }
  };
  review.addEventListener("input",event => { if (event.target !== source) dirty = true; });
  source.onchange = () => {
    if (source.value === activeSource) return;
    const target = source.selectedOptions[0].text;
    const request = select.videoRequests?.get(source.value);
    const lines = [
      "切换参数来源到「" + target + "」？",
      "本次生成的分镜提示词、参考图、分辨率、画面比例、去闪烁、种子设置、首尾帧及延续运镜设置" + (isLast ? "、片尾延长时间" : "") + "都会重新载入。"
    ];
    if (source.value && !request?.clip_inputs) lines.push("该版本未记录提示词和参考图，这两项将使用当前分镜的默认内容。");
    if (dirty) lines.push("继续切换会覆盖本次尚未保存的修改。");
    if (window.confirm(lines.join("\n\n"))) { draftEntry = null; loadSource(); }
    else source.value = activeSource;
  };
  button.onclick = openDraft.onclick = event => {
    if (review.open || event.currentTarget.disabled || card.inert) return;
    const resume = drafting || (draftEntry !== null && expectedEdit === (clip.edit_number || 0) &&
      (event.currentTarget === openDraft || select.value === draftEntry));
    const hasVideo = select.options.length > 0;
    review.querySelector("h3").textContent = hasVideo ? "生成" + heading + " 的新版本" : "生成" + heading + " 的视频";
    confirmVersion.textContent = hasVideo ? "生成新版本" : "确认生成";
    source.replaceChildren(new Option("当前分镜",""), ...Array.from(select.options,o => {
      const parts = (o.dataset.label || o.text).split(" · ");
      return new Option([parts[0], ...parts.filter(p => p.includes(":"))].join(" · "),o.value);
    }));
    source.value = resume ? activeSource : board.image_history ? "" : select.value;
    const sourceField = source.closest("[data-source-field]");
    const changeSource = sourceField.querySelector("details");
    changeSource.open = false;
    changeSource.hidden = select.options.length !== 1;
    (changeSource.hidden ? sourceField : changeSource).append(source.parentElement);
    sourceField.hidden = !hasVideo;
    sourceField.querySelector("[data-source-caption]").hidden = changeSource.hidden;
    if (!resume) {
      draftEntry = null;
      loadSource(select.failedTake || (!source.value && board.image_history ? select.takes?.get(select.value) : null));
      const task = tasks.states[scope];
      waitingTrace = task?.status === "running" ? task.trace : null;
    }
    rewriteError = "";
    syncEditor();
    tasks.refreshEditor = syncEditor;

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
    if (event.currentTarget === openDraft) {
      promptEditor.open = true;
      prompt.focus();
    } else {
      review.querySelector(".mv-regenerate-body").scrollTop = 0;
      review.querySelector("h3").focus({preventScroll:true});
    }
  };
  confirmVersion.onclick = event => {
    if (!review.open || confirmVersion.disabled || event.detail > 1 || button.disabled) return;
    if (isLast && !ending.reportValidity()) return;
    if (!checkReferences()) return;
    review.close();
    void submitVideo();
  };
  async function submitVideo() {
    if (button.disabled || card.dataset.submitting === "true") return;
    button.disabled = true;
    card.dataset.submitting = "true";
    status.dataset.state = "running";
    status.setAttribute("role", "status");
    status.textContent = "正在提交…";
    updateJumpStatus(index, "正在提交", "running");
    try {
      await post(path + "/clips/" + index + "/videos", {
        ...(reuseSeed.value ? {seed:reuseSeed.value} : {random_seed:true}),
        source_job_id:settingsSource || null, ...(settingsSource && !activeSource ? {use_current_clip_inputs:true} : {}),
        images:await imageChanges(false), excluded_images:[...excluded],
        prompt:prompt.value,
        ...await picker.submission(), edit_number:expectedEdit, resolution:review.querySelector("[data-resolution]").value, ratio:review.querySelector("[data-ratio]").value,
        model:review.querySelector("[data-model]").value,
        deflicker:review.querySelector("[data-deflicker]").value === "true",
        ...(isLast ? {ending_seconds:Number(ending.value)} : {})
      });
      delete card.dataset.submitting;
      try { if (localStorage.getItem(draftKey) === prompt.value) localStorage.removeItem(draftKey); } catch {}
      draftEntry = null;
      tasks.notify(board.record_id);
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
  }
  return {...picker, syncRewriteFeedback};
}
