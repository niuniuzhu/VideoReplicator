import {shotNumber, time} from "./ui.js";
import {api, post} from "./http.js";
import {choose, icon, notice, source} from "./app.js";
import {rememberedSequenceQuality, sequenceMediaChoice} from "./media-player.js";
// Preview quality is local to the player. Sequence quality is saved on the original take.
export function bindUpscale(card, video, {path, refresh, sequenceKey}) {
  const history = card.querySelector("[data-history]");
  const entry = card.querySelector("[data-upscale]");
  const download = document.createElement("a");
  download.className = "icon-button";
  download.dataset.download = "";
  download.download = "";
  download.innerHTML = icon("download");
  video.parentElement.querySelector("[data-fullscreen]").before(download);
  const quality = document.createElement("select");
  quality.dataset.playbackQuality = "";
  quality.setAttribute("aria-label", "预览画质");
  quality.innerHTML = '<button type="button"><selectedcontent></selectedcontent></button>';
  download.before(quality);
  const controls = document.createElement("div");
  controls.className = "mv-sequence-quality";
  controls.hidden = true;
  controls.innerHTML = '<span class="muted" role="status"></span><button type="button" class="text-button" data-prefer></button>';
  video.parentElement.append(controls);
  const prefer = controls.querySelector("[data-prefer]");
  const sequenceStatus = controls.querySelector("[role=status]");
  const dialog = document.createElement("dialog");
  dialog.className = "mv-upscale-dialog";
  dialog.setAttribute("aria-label", "成片超分");
  dialog.innerHTML = '<form method="dialog" class="section-heading"><h3></h3><button class="icon-button" title="关闭" aria-label="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></form><label>缩放倍率<select data-scale></select></label><label hidden>自定义倍率（0.5–8）<input data-custom type="number" min="0.5" max="8" step="any" inputmode="decimal"></label><p data-spec aria-live="polite"></p><p role="status"></p><button type="button" class="primary" data-submit>开始超分</button>';
  card.append(dialog);
  const submit = dialog.querySelector("[data-submit]");
  const specLine = dialog.querySelector("[data-spec]");
  const message = dialog.querySelector("[role=status]");
  const scales = dialog.querySelector("[data-scale]");
  const custom = dialog.querySelector("[data-custom]");
  scales.add(new Option("自动", ""));
  for (const scale of [0.5, 1, 1.5, 2, 3, 4, 8]) scales.add(new Option(scale + "×", scale));
  scales.add(new Option("自定义…", "custom"));
  let take, viewingEnhanced = false, restore = null, dialogTake, spec, busy = false, previewRead = 0;
  let variantId, previewTimer, originalPixels, menuKey;
  const measuredSizes = new Map();
  const endpoint = id => path + "/videos/" + encodeURIComponent(id);
  const jobs = () => take?.upscales || (take?.upscale ? [take.upscale] : []);
  const completed = () => jobs().filter(job => job.status === "succeeded");
  const variant = () => completed().find(job => job.id === variantId) || completed()[0];
  const matching = () => spec && jobs().find(job => job.request.scale === spec.scale);
  const query = () => scales.value === "" ? "" : "?scale=" + encodeURIComponent(scales.value === "custom" ? custom.value : scales.value);

  function label(job) {
    if (!job || job.status === "succeeded") return "生成超分";
    if (job.can_resume_query) return "继续查询超分";
    if (job.status === "queued") return "超分排队中";
    if (job.status === "running") {
      const percent = job.request.remote_metadata?.progress_percent;
      return Number.isFinite(percent) ? "超分中 " + Math.round(percent) + "%" : "超分中…";
    }
    return "重试超分";
  }

  function syncDialog() {
    if (!dialog.open || dialogTake !== take?.id) return;
    const job = matching();
    const pending = ["running", "queued"].includes(job?.status);
    message.textContent = job?.status === "succeeded" ? "该倍率已有超分结果。" : job?.error || (pending ? [label(job), job.progress].filter(Boolean).join(" · ") : "");
    submit.textContent = job?.status === "succeeded" ? "预览已有结果" : job?.can_resume_query ? "继续查询" : job ? "重试超分" : "开始超分";
    submit.hidden = pending;
    submit.disabled = busy || !spec;
    scales.disabled = custom.disabled = busy;
  }

  function render() {
    controls.hidden = entry.hidden = download.hidden = quality.hidden = !take;
    if (!take) {
      delete card.dataset.previewResolution;
      delete card.dataset.previewDimensions;
      card.dispatchEvent(new Event("previewresolution"));
      return;
    }
    const job = variant();
    if (!job) viewingEnhanced = false;
    entry.textContent = label(take.upscale);
    const currentId = viewingEnhanced && job ? job.id : take.id;
    const url = "/api/jobs/" + encodeURIComponent(currentId) + "/video";
    if (video.getAttribute("src") !== url + "?preview=true") {
      video.onloadedmetadata = null;
      video.src = url + "?preview=true";
      if (restore) {
        video.onloadedmetadata = () => {
          const position = restore;
          restore = null;
          video.onloadedmetadata = null;
          video.currentTime = Math.min(position.time, video.duration);
          if (position.playing && video.isConnected && !card.hidden && !card.hasAttribute("data-sequencing"))
            video.play().catch(() => {});
        };
        video.load();
      }
    }
    download.href = url;
    download.title = download.ariaLabel = viewingEnhanced ? "下载超分版" : "下载原片";
    const source = job?.request || take.upscale?.request || take.request.remote_metadata?.video;
    const shortSide = Math.min(source?.width, source?.height) || originalPixels;
    const resolution = shortSide > 0 ? shortSide + "p" : "";
    const originalLabel = resolution ? "原片 " + resolution : "原片";
    const enhancedResolution = item => Math.min(item.request.target_width, item.request.target_height) + "p";
    const enhancedLabel = item => "超分 " + enhancedResolution(item);
    const savedId = take.request.sequence_video || take.id;
    const available = completed();
    const candidates = [{id:take.id, label:originalLabel, preferred:savedId},
      ...available.map(item => ({id:item.id, label:enhancedLabel(item), preferred:savedId}))];
    const choice = sequenceMediaChoice(candidates, rememberedSequenceQuality(sequenceKey));
    const status = "从本镜连看 V" + (history.length - history.selectedIndex) + " · " + choice.label;
    if (sequenceStatus.textContent !== status) sequenceStatus.textContent = status;
    prefer.hidden = !job || (choice.id === currentId && savedId === currentId);
    prefer.disabled = busy;
    if (!prefer.hidden) prefer.textContent = "连看改用" + (viewingEnhanced ? enhancedLabel(job) : originalLabel);
    const choices = [[take.id, resolution, "原片"], ...available.map(item => [item.id, enhancedResolution(item), "超分"])];
    const key = JSON.stringify(choices);
    if (menuKey !== key) {
      quality.options.length = 0;
      for (const [id, pixels, kind] of choices) {
        const option = new Option(pixels || kind, id);
        if (pixels) {
          const detail = document.createElement("span");
          detail.textContent = " " + kind;
          option.append(detail);
        }
        quality.add(option);
      }
      menuKey = key;
    }
    quality.value = currentId;
    quality.disabled = !available.length;
    quality.title = "预览画质：" + (viewingEnhanced ? enhancedLabel(job) : originalLabel);
    const recorded = viewingEnhanced ? job.request.remote_metadata?.video : take.request.remote_metadata?.video;
    const dimensions = measuredSizes.get(currentId) || [recorded?.width || (viewingEnhanced ? job.request.target_width : source?.width),
      recorded?.height || (viewingEnhanced ? job.request.target_height : source?.height)];
    const pixels = Math.min(...dimensions);
    card.dataset.previewResolution = pixels > 0 ? pixels + "p" : "";
    card.dataset.previewDimensions = pixels > 0 ? "成片 V" + (history.length - history.selectedIndex) + " · " + dimensions.join(" × ") + " · " + (viewingEnhanced ? "超分" : "原片") : "";
    card.dispatchEvent(new Event("previewresolution"));
    syncDialog();
  }

  function choose(enhance, id = variant()?.id) {
    if (!id) return;
    if (viewingEnhanced !== enhance || (enhance && id !== variant()?.id))
      restore ??= {time: video.currentTime, playing: !video.paused};
    variantId = id;
    viewingEnhanced = enhance;
    render();
  }
  quality.onchange = () => choose(quality.value !== take.id, quality.value);
  video.addEventListener("loadedmetadata", () => {
    if (take && video.videoWidth && video.videoHeight) {
      measuredSizes.set(viewingEnhanced ? variant().id : take.id, [video.videoWidth,video.videoHeight]);
      if (!viewingEnhanced) originalPixels = Math.min(video.videoWidth, video.videoHeight);
      render();
    }
  });
  prefer.onclick = async () => {
    const id = take.id;
    const selected = viewingEnhanced ? variant().id : id;
    busy = true;
    render();
    try {
      await api(endpoint(id) + "/sequence-quality/" + selected, {method:"PUT"});
      // Preserve the remembered take for later shots but let this explicit quality choice win.
      const remembered = rememberedSequenceQuality(sequenceKey);
      if (remembered?.take === id) {
        try { localStorage.setItem(sequenceKey + ":quality", JSON.stringify({take:id,id:selected,preferred:selected})); } catch {}
      }
      await refresh();
    } catch (error) { notice(error.message, true); }
    finally { busy = false; render(); }
  };

  function readSpec(delay = 0) {
    clearTimeout(previewTimer);
    const read = ++previewRead;
    spec = null;
    custom.parentElement.hidden = scales.value !== "custom";
    syncDialog();
    if (!custom.parentElement.hidden && (!custom.value || !custom.validity.valid)) {
      specLine.textContent = "请输入 0.5 至 8 的倍率。";
      return;
    }
    specLine.textContent = "正在读取目标尺寸…";
    previewTimer = setTimeout(async () => {
      try {
        const next = await api(endpoint(dialogTake) + "/upscale" + query());
        if (!dialog.open || read !== previewRead) return;
        spec = next;
        specLine.textContent = "原片 " + spec.width + " × " + spec.height + " → 超分 " + spec.target_width + " × " + spec.target_height +
          "（" + Number(spec.scale.toFixed(4)) + "×）";
        syncDialog();
      } catch (error) { if (read === previewRead) specLine.textContent = error.message; }
    }, delay);
  }
  scales.onchange = () => readSpec();
  custom.oninput = () => readSpec(200);
  dialog.onclose = () => { clearTimeout(previewTimer); previewRead++; };
  function openSettings(initial) {
    dialogTake = take.id;
    dialog.querySelector("h3").textContent = "镜 " + shotNumber(Number(card.dataset.clipIndex)) + " · 成片 V" +
      (history.length - history.selectedIndex) + " · 生成超分";
    const value = initial == null ? "" : String(initial);
    scales.value = Array.from(scales.options).some(o => o.value === value) ? value : "custom";
    custom.value = value;
    dialog.showModal();
    readSpec();
  }
  entry.onclick = () => openSettings(take.upscale?.status === "succeeded" ? null : take.upscale?.request.scale);
  submit.onclick = async () => {
    if (dialogTake !== take?.id || !spec || busy) return;
    const job = matching();
    if (job?.status === "succeeded") { dialog.close(); choose(true, job.id); return; }
    busy = true;
    syncDialog();
    try {
      await post(job?.can_resume_query ? "/jobs/" + job.id + "/resume-query" : endpoint(dialogTake) + "/upscale" + query());
      dialog.close();
      await refresh();
    } catch (error) { specLine.textContent = error.message; }
    finally { busy = false; syncDialog(); }
  };
  return () => {
    const selected = history.takes?.get(history.value);
    if (take?.id !== selected?.id) {
      variantId = null;
      originalPixels = null;
      viewingEnhanced = false;
      restore = null;
      video.onloadedmetadata = null;
      if (dialog.open) dialog.close();
    }
    take = selected;
    render();
  };
}
