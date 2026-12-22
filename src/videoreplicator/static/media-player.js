import {$, narrowerThan, pad2, shotNumber, time} from "./ui.js";
import {apiResponse} from "./http.js";
import {badge, browserTasks, notice, source, syncBrowserTasks, withBrowserTask} from "./app.js";
export function formatClipTime(value) {
  const centiseconds = Math.max(0, Math.round(Number(value) * 100));
  const minutes = Math.floor(centiseconds / 6000);
  const seconds = Math.floor(centiseconds / 100) % 60;
  const fraction = centiseconds % 100;
  const suffix = fraction ? "." + String(fraction).padStart(2, "0").replace(/0$/, "") : "";
  return pad2(minutes) + ":" + pad2(seconds) + suffix;
}
const mediaVolumeKey = "vr-media-volume";
export let mediaVolume = {level:1, muted:false};
try {
  const saved = JSON.parse(localStorage.getItem(mediaVolumeKey));
  if (Number.isFinite(saved?.level) && saved.level > 0 && saved.level <= 1 && typeof saved.muted === "boolean")
    mediaVolume = saved;
} catch {}

function applyMediaVolume(track) {
  track.volume = mediaVolume.level;
  track.muted = mediaVolume.muted;
}

export function saveMediaVolume(level, muted) {
  mediaVolume = {level, muted};
  try { localStorage.setItem(mediaVolumeKey, JSON.stringify(mediaVolume)); } catch {}
  document.querySelectorAll("[data-managed-volume]").forEach(track => {
    if (!track.hidden) applyMediaVolume(track);
  });
}

export function attachTrackControls(media, start = 0, stop = Infinity) {
  const controls = $("mv-track-template").content.firstElementChild.cloneNode(true);
  const playTrack = controls.querySelector("[data-track-play]");
  const seekTrack = controls.querySelector("[data-track-seek]");
  const muteTrack = controls.querySelector("[data-track-mute]");
  const volumePanel = controls.querySelector(".track-volume-panel");
  const volumeSlider = controls.querySelector("[data-track-volume]");
  const volumeValue = controls.querySelector("[data-volume-value]");
  muteTrack.popoverTargetElement = volumePanel;
  muteTrack.popoverTargetAction = "show";
  let hideTimer;
  function showVolume() {
    clearTimeout(hideTimer);
    volumePanel.showPopover({source:muteTrack});
  }
  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!volumeSlider.matches(":focus-visible") && !muteTrack.matches(":focus-visible"))
        volumePanel.hidePopover();
    }, 180);
  }
  for (const element of [muteTrack, volumePanel]) {
    element.addEventListener("pointerenter", event => {
      if (event.pointerType === "mouse") showVolume();
    });
    element.addEventListener("pointerleave", event => {
      if (event.pointerType === "mouse") scheduleHide();
    });
    element.addEventListener("focusout", scheduleHide);
  }
  muteTrack.addEventListener("focus", () => { if (muteTrack.matches(":focus-visible")) showVolume(); });
  const timeLabel = controls.querySelector("[data-track-time]");
  seekTrack.min = start;
  const stage = media.closest(".video-player");
  const tracks = stage ? Array.from(stage.querySelectorAll("video")) : [media];
  const activeTrack = () => tracks.find(track => !track.hidden) || media;
  tracks.at(-1).after(controls);
  if (stage) {
    seekTrack.setAttribute("aria-label", "视频播放进度");
    const fullscreen = controls.querySelector("[data-fullscreen]");
    fullscreen.hidden = !stage.requestFullscreen;
    fullscreen.onclick = async () => {
      try {
        if (document.fullscreenElement === stage) await document.exitFullscreen();
        else await stage.requestFullscreen();
      } catch { notice("当前窗口无法切换全屏。", true); }
    };
    stage.addEventListener("fullscreenchange", () => {
      const label = document.fullscreenElement === stage ? "退出全屏" : "全屏";
      fullscreen.setAttribute("aria-label", label);
      fullscreen.title = label;
    });
  }
  function syncTrack() {
    const track = activeTrack();
    const duration = Number.isFinite(track.duration) ? track.duration : 0;
    const end = Math.min(duration, stop);
    const ready = end > start && !track.error;
    const now = Math.min(end, Math.max(start, track.currentTime));
    seekTrack.disabled = !ready;
    playTrack.disabled = stage ? !!track.error : !ready;
    seekTrack.max = end;
    seekTrack.value = now;
    const playbackTime = Number.isFinite(stop)
      ? formatClipTime(Math.round(now * 10) / 10) + " / " + formatClipTime(end)
      : time(now) + " / " + time(end);
    timeLabel.textContent = playbackTime;
    seekTrack.setAttribute("aria-valuetext", playbackTime);
    const label = (track.paused ? "播放" : "暂停") + (stage ? "视频" : "歌曲");
    playTrack.setAttribute("aria-label", label);
    playTrack.title = label;
    playTrack.querySelector("path").setAttribute("d", track.paused ? "M7 4v16l13-8z" : "M6 4h4v16H6zm8 0h4v16h-4z");
    const level = track.muted ? 0 : Math.round(track.volume * 100);
    volumeSlider.value = level;
    volumeValue.textContent = level;
    volumeSlider.setAttribute("aria-valuetext", level + "%");
    muteTrack.setAttribute("aria-pressed", String(track.muted));
  }
  for (const track of tracks) {
    track.dataset.managedVolume = "";
    applyMediaVolume(track);
    for (const event of ["emptied", "durationchange", "timeupdate", "play", "pause", "ended", "volumechange", "error"])
      track.addEventListener(event, syncTrack);
  }
  playTrack.onclick = async () => {
    const track = activeTrack();
    if (!track.paused) return track.pause();
    if (track.currentTime >= Math.min(track.duration, stop)) track.currentTime = start;
    try { await track.play(); }
    catch (error) { if (error.name !== "AbortError") notice(stage ? "无法播放这段视频。" : "无法播放这首歌曲，请重新选择。", true); }
  };
  seekTrack.oninput = () => { activeTrack().currentTime = Number(seekTrack.value); };
  volumeSlider.oninput = () => {
    const track = activeTrack();
    const level = Number(volumeSlider.value);
    saveMediaVolume(level > 0 ? level / 100 : track.volume, level === 0);
    syncTrack();
  };
  muteTrack.onclick = () => saveMediaVolume(mediaVolume.level, !activeTrack().muted);
  syncTrack();
}
attachTrackControls($("modal-video"));
attachTrackControls($("detail-preview"));
$("close-preview").onclick = () => $("preview-dialog").close();
export function showVideoPreview(title, url, poster = "") {
  $("preview-title").textContent = title;
  $("modal-video").poster = poster;
  $("modal-video").src = url;
  $("preview-dialog").showModal();
}
$("junction-loop").onchange = event => {
  const video = $("junction-video");
  video.loop = event.target.checked;
  if (video.loop && video.ended) video.play().catch(() => {});
};
function sequenceChoices(history) {
  return Array.from(history.options).flatMap((option, index) => {
    const take = history.takes.get(option.value);
    if (!take) return [];
    const version = "V" + (history.length - index);
    const jobs = take.upscales || (take.upscale ? [take.upscale] : []);
    const source = jobs[0]?.request || take.request.remote_metadata?.video;
    const pixels = Math.min(source?.width, source?.height);
    const resolution = pixels > 0 ? pixels + "p" : take.request.resolution || "";
    const base = {take:take.id, version, preferred:take.request.sequence_video || take.id};
    return [{...base, id:take.id, resolution, label:("原片 " + resolution).trim()},
      ...jobs.filter(job => job.status === "succeeded").map(job => {
        const resolution = Math.min(job.request.target_width, job.request.target_height) + "p";
        return {...base, id:job.id, resolution, label:"超分 " + resolution};
      })];
  });
}

export function rememberedSequenceQuality(key) {
  try { return JSON.parse(localStorage.getItem(key + ":quality")); } catch { return null; }
}

export function sequenceMediaChoice(candidates, remembered) {
  return candidates.find(item => item.id === remembered?.id && item.preferred === remembered.preferred)
    || candidates.find(item => item.id === item.preferred) || candidates[0];
}

export function showClipSequence(ids, initial, title = "分镜", histories = [], storageKey = "", inlineHost = null, shotUrl) {
  if (!ids[initial]) return;
  const workspace = inlineHost?.closest(".mv-desk");
  const firstTile = workspace ? 0 : initial;
  let start = initial, limit, end;
  let current = initial;
  let player = $("modal-video");
  let buffer = $("sequence-buffer");
  let pending = null;
  const download = $("sequence-download");
  const exportStatus = $("sequence-export-status");
  let exporting = false;
  const choices = [], selected = [];
  for (let i = firstTile; i < ids.length; i++) {
    if (!ids[i]) continue;
    const key = storageKey + ":" + i;
    let savedTake, remembered;
    if (storageKey) {
      try {
        savedTake = localStorage.getItem(key);
        if (workspace) remembered = rememberedSequenceQuality(key);
      } catch {}
    }
    if (workspace) {
      choices[i] = sequenceChoices(histories[i]);
      const take = remembered?.take || savedTake;
      const useSaved = i !== initial && choices[i].some(item => item.take === take);
      const candidates = choices[i].filter(item => item.take === (useSaved ? take : ids[i]));
      selected[i] = sequenceMediaChoice(candidates, remembered);
    } else if (storageKey) {
      if (Array.from(histories[i]?.options || []).some(option => option.value === savedTake)) ids[i] = savedTake;
      else try { localStorage.setItem(key, ids[i]); } catch {}
    }
  }
  const mediaId = i => selected[i]?.id || ids[i];
  const mediaRange = (first, last) => ids.slice(first, last + 1).map((_, offset) => mediaId(first + offset));
  const exportKey = () => "export:" + mediaRange(start, end).join(",");
  const session = new AbortController();
  const events = {signal: session.signal};
  const dialog = $("preview-dialog");
  if (inlineHost) {
    inlineHost.append(...dialog.children);
    inlineHost.querySelector(".sequence-nav").append(download);
  }
  else dialog.addEventListener("close", () => session.abort(), {once:true});
  download.hidden = false;
  download.disabled = false;
  exportStatus.textContent = "";
  const strip = $("sequence-strip");
  const stage = player.closest(".video-player");
  const menu = document.createElement("div");
  const quality = document.createElement("button");
  const choiceButtons = [];
  if (workspace) {
    menu.className = "sequence-choice-menu";
    menu.popover = "auto";
    menu.setAttribute("role", "dialog");
    quality.className = "secondary";
    quality.type = "button";
    quality.setAttribute("aria-haspopup", "dialog");
    quality.onclick = () => openChoices(current, quality, true);
    stage.append(menu);
    stage.querySelector("[data-fullscreen]").before(quality);
    session.signal.addEventListener("abort", () => { menu.remove(); quality.remove(); });
  }
  function openChoices(index, trigger, qualityOnly) {
    const active = selected[index];
    const heading = document.createElement("strong");
    heading.textContent = "分镜 " + (index + 1) + (qualityOnly ? " · " + active.version + " 画质" : " · 连看使用");
    const header = document.createElement("header");
    const close = document.createElement("button");
    close.className = "text-button";
    close.textContent = "关闭";
    close.onclick = () => { menu.hidePopover(); trigger.focus({preventScroll:true}); };
    menu.onkeydown = event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close.click(); }
    };
    header.append(heading, close);
    menu.replaceChildren(header);
    menu.setAttribute("aria-label", heading.textContent);
    let row, version;
    for (const item of choices[index]) {
      if (qualityOnly && item.take !== active.take) continue;
      if (version !== item.version) {
        version = item.version;
        row = document.createElement("div");
        const name = document.createElement("b");
        name.textContent = version;
        row.append(name);
        menu.append(row);
      }
      const option = document.createElement("button");
      option.className = "secondary";
      option.setAttribute("aria-pressed", String(item === active));
      option.setAttribute("aria-label", version + " " + item.label);
      option.textContent = item.label;
      option.onclick = () => {
        close.click();
        if (selected[index] === item) return;
        const sameTake = selected[index].take === item.take;
        selected[index] = item;
        try {
          localStorage.setItem(storageKey + ":" + index + ":quality", JSON.stringify({take:item.take, id:item.id, preferred:item.preferred}));
        } catch {}
        strip.children[index-firstTile].querySelector("video").src = url(index) + "#t=0.01";
        if (index === current) {
          const position = sameTake ? player.currentTime : 0;
          const paused = player.paused;
          pending = null;
          player.src = url(index);
          if (position) player.onloadedmetadata = () => {
            player.onloadedmetadata = null;
            player.currentTime = Math.min(position, player.duration);
          };
          else player.onloadedmetadata = null;
          if (!paused) resumePlayback();
        }
        prepareNext();
        update();
      };
      row.append(option);
    }
    menu.showPopover({source:trigger});
    menu.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
  }
  const range = $("sequence-end");
  function setPlaybackRange(index) {
    start = index;
    if (workspace) while (start > 0 && ids[start - 1]) start--;
    limit = index;
    while (limit + 1 < ids.length && ids[limit + 1]) limit++;
    end = limit;
    range.replaceChildren(...ids.slice(start, end + 1).map((_, offset) =>
      new Option("分镜 " + (start + offset + 1), start + offset)));
    range.value = String(end);
    const note=$("sequence-limit");
    note.textContent = end < ids.length - 1 ? "分镜 " + (end + 2) + " 尚无成片，连看到上一镜结束。" : "";
    if(shotUrl && end+1<ids.length){
      const link=document.createElement("a");
      link.href=shotUrl(end+1);
      link.textContent="去制作镜 "+(end+2);
      note.append(" ",link);
    }
  }
  setPlaybackRange(initial);
  const optionsDialog = $("sequence-options-dialog");
  const compact = narrowerThan("compact");
  const rangeLabel = range.closest("label");
  const optionsButton = $("sequence-options");
  const junctionControls = $("junction-controls");
  if (workspace) {
    optionsButton.before(junctionControls);
    optionsButton.hidden = true;
  }
  function placeOptions() {
    rangeLabel.hidden = false;
    $("sequence-controls").classList.remove("single-clip");
    if (workspace) {
      $("sequence-range-slot").append(rangeLabel);
      return;
    }
    $(compact.matches ? "sequence-mobile-range" : "sequence-range-slot").append(rangeLabel);
    optionsButton.textContent = compact.matches ? "连看选项" : "预览接点…";
    optionsButton.hidden = end <= start;
    rangeLabel.hidden = end <= start;
    $("sequence-controls").classList.toggle("single-clip", ids.length === 1);
    $("sequence-options-title").textContent = compact.matches ? "连看选项" : "预览接点";
  }
  placeOptions();
  compact.addEventListener("change", placeOptions, events);
  optionsButton.addEventListener("click", () => {
    if (current < end) pairs.value = String(current);
    optionsDialog.showModal();
  }, events);
  $("sequence-prev").addEventListener("click", () => { if (current > start) loadClip(current - 1); }, events);
  $("sequence-next").addEventListener("click", () => { if (current < end) loadClip(current + 1); }, events);
  const pagePrev = $("sequence-page-prev"), pageNext = $("sequence-page-next");
  function updatePaging() {
    pagePrev.disabled = strip.scrollLeft < 1;
    pageNext.disabled = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
  }
  pagePrev.addEventListener("click", () => strip.scrollBy({left:-strip.clientWidth}), events);
  pageNext.addEventListener("click", () => strip.scrollBy({left:strip.clientWidth}), events);
  strip.addEventListener("scroll", updatePaging, events);
  const observer = new ResizeObserver(updatePaging);
  observer.observe(strip);
  session.signal.addEventListener("abort", () => observer.disconnect(), {once:true});
  let visibleIndex = -1;
  let leaveJunction;
  const pairs = $("junction-pair");
  function updatePairs() {
    const previous = pairs.value;
    const options = [];
    for (let i = firstTile; i < (workspace ? ids.length - 1 : end); i++) {
      if (ids[i] && ids[i+1]) options.push(new Option(`分镜 ${i + 1} → ${i + 2}`, i));
    }
    pairs.replaceChildren(...options);
    if (options.some(option => option.value === previous)) pairs.value = previous;
    $("junction-controls").hidden = !options.length;
  }
  pairs.replaceChildren();
  updatePairs();
  $("junction-preview").addEventListener("click", async () => {
    const i = Number(pairs.value);
    if (leaveJunction) return;
    const dialog = $("junction-dialog"), video = workspace ? buffer : $("junction-video"), status = $("junction-status");
    video.loop = !workspace && $("junction-loop").checked;
    const controller = new AbortController();
    let objectUrl;
    pending = null;
    player.pause();
    $("junction-title").textContent = "接点预览 · " + pairs.selectedOptions[0].text;
    status.textContent = "正在准备接点视频…";
    video.hidden = true;
    const release = () => {
      controller.abort();
      video.pause();
      video.removeAttribute("src");
      video.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    if (optionsDialog.open) optionsDialog.close();
    if (workspace) {
      const stage = player.closest(".video-player");
      quality.hidden = true;
      const panel = document.createElement("section");
      panel.className = "mv-desk-junction";
      stage.after(panel);
      panel.append(dialog.querySelector("form"), status);
      $("sequence-controls").inert = true;
      player.hidden = true;
      video.removeAttribute("src");
      video.load();
      video.hidden = false;
      applyMediaVolume(video);
      const back = panel.querySelector("form button");
      const oldLabel = back.textContent;
      back.textContent = "返回连看";
      const restore = () => {
        leaveJunction = null;
        quality.hidden = false;
        video.onended = back.onclick = null;
        release();
        video.hidden = true;
        player.hidden = false;
        applyMediaVolume(player);
        player.dispatchEvent(new Event("timeupdate"));
        back.textContent = oldLabel;
        dialog.prepend(...panel.children);
        panel.remove();
        $("sequence-controls").inert = false;
        if (!session.signal.aborted) {
          prepareNext();
          $("junction-preview").focus({preventScroll:true});
        }
      };
      leaveJunction = restore;
      back.onclick = event => { event.preventDefault(); restore(); };
      video.onended = restore;
      back.focus({preventScroll:true});
    } else {
      dialog.addEventListener("close", release, {once:true});
      dialog.showModal();
    }
    try {
      const response = await apiResponse("/videos/junction-preview", {method:"POST", signal:controller.signal, notify:false,
        headers:{"Content-Type":"application/json"}, body:JSON.stringify(mediaRange(i, i+1))});
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      status.textContent = "切点实际换帧间隔 " + Number(response.headers.get("X-Junction-Gap-Ms")).toFixed(2) + " 毫秒";
      objectUrl = URL.createObjectURL(blob);
      video.src = objectUrl;
      video.hidden = false;
      await video.play().catch(() => {});
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error.message;
    }
  }, events);
  document.addEventListener("vr-task-state", update, events);
  void syncBrowserTasks();
  range.addEventListener("change", () => {
    end = Number(range.value);
    placeOptions();
    updatePairs();
    if (current > end) loadClip(end);
    else if (pending !== null || player.ended) advance();
    else { update(); prepareNext(); }
  }, events);
  const replay = $("sequence-replay");
  const url = i => "/api/jobs/" + encodeURIComponent(mediaId(i)) + "/video?preview=true";
  function update() {
    $("preview-title").textContent = "分镜连看";
    $("sequence-status").textContent = "分镜 " + (current + 1) + " / " + ids.length + (player.ended && current === end ? " · 播放完毕" : "");
    $("sequence-prev").disabled = current <= start;
    $("sequence-next").disabled = current >= end;
    strip.querySelectorAll(":scope > div > button:first-child").forEach((button, offset) => {
      const index = firstTile + offset;
      button.setAttribute("aria-pressed", String(index === current));
      button.toggleAttribute("data-current", index === current);
      button.disabled = !ids[index] || (!workspace && index > end);
      const picker = button.parentElement.querySelector("select");
      if (picker) picker.disabled = button.disabled;
      const item = selected[index];
      if (item) {
        const trigger = choiceButtons[index];
        trigger.textContent = item.version + " · " + item.label + (choices[index].length > 1 ? " ▾" : "");
        trigger.disabled = button.disabled || choices[index].length < 2;
        trigger.setAttribute("aria-label", "分镜 " + (index+1) + " 连看使用 " + item.version + " " + item.label);
      }
    });
    if (selected[current]) {
      const item = selected[current];
      quality.textContent = item.resolution || item.label;
      quality.disabled = choices[current].filter(choice => choice.take === item.take).length < 2;
      quality.setAttribute("aria-label", "分镜 " + (current+1) + " 画质：" + item.label);
      if (!quality.disabled) quality.textContent += " ▾";
    }
    if (visibleIndex !== current) {
      visibleIndex = current;
      if (workspace) {
        if (ids[current + 1]) pairs.value = String(current);
        else if (ids[current - 1]) pairs.value = String(current - 1);
        const rows = workspace.querySelectorAll(".mv-directory nav button");
        rows.forEach((row, index) => row.toggleAttribute("data-playing", index === current));
        const row = rows[current];
        const list = row.parentElement;
        const delta = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
        if (delta < 0 || delta + row.offsetHeight > list.clientHeight) list.scrollTop += delta;
      }
      const cell = strip.children[current - firstTile].getBoundingClientRect();
      const view = strip.getBoundingClientRect();
      if (cell.right > view.right) strip.scrollLeft += cell.right - view.right + 4;
      else if (cell.left < view.left) strip.scrollLeft -= view.left - cell.left + 4;
    }
    updatePaging();
    replay.hidden = !(player.ended && current === end);
    replay.textContent = "重播 " + (start + 1) + (end > start ? "–" + (end + 1) : "");
    download.disabled = exporting || browserTasks.has(exportKey());
    if (download.disabled) download.textContent = "正在合并片段…";
    else download.textContent = "下载分镜 " + (start + 1) + (end > start ? "–" + (end + 1) : "");
  }
  function prepareNext() {
    if (current < end && (buffer.getAttribute("src") !== url(current + 1) || buffer.ended || buffer.error)) {
      buffer.muted = true;
      buffer.preload = "auto";
      buffer.src = url(current + 1);
    }
  }
  function resumePlayback() {
    const index = current;
    player.play().catch(error => {
      if (!session.signal.aborted && error.name === "NotAllowedError" && current === index)
        $("sequence-status").textContent = "点击播放器开始播放片段 " + (index + 1);
    });
  }
  function advance() {
    if (leaveJunction || $("junction-dialog").open) return;
    if (current >= end) { pending = null; update(); return; }
    prepareNext();
    if (buffer.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      pending = current + 1;
      $("sequence-status").textContent = "正在加载片段 " + (pending + 1);
      if (buffer.error) showLoadError(pending);
      return;
    }
    pending = null;
    const previous = player;
    player = buffer;
    buffer = previous;
    player.volume = previous.volume;
    player.muted = previous.muted;
    player.playbackRate = previous.playbackRate;
    previous.pause();
    previous.hidden = true;
    player.hidden = false;
    current++;
    update();
    resumePlayback();
    prepareNext();
  }
  function loadClip(index, autoplay = true) {
    if (workspace && (index < start || index > end)) setPlaybackRange(index);
    pending = null;
    player.onloadedmetadata = null;
    current = index;
    player.src = url(index);
    update();
    if (autoplay) resumePlayback();
    prepareNext();
  }
  function showLoadError(index) {
    $("sequence-status").textContent = "片段 " + (index + 1) + " 加载失败";
    replay.hidden = false;
  }
  for (const video of [player, buffer]) {
    video.addEventListener("ended", () => { if (video === player) advance(); }, events);
    video.addEventListener("loadeddata", () => { if (video === buffer && pending !== null) advance(); }, events);
    video.addEventListener("play", () => {
      if (video === player) { pending = null; update(); }
    }, events);
    video.addEventListener("error", () => {
      if (video === player || pending !== null) showLoadError(video === player ? current : pending);
    }, events);
  }
  const lastTile = workspace ? ids.length - 1 : Math.min(limit + 1, ids.length - 1);
  for (let i = firstTile; i <= lastTile; i++) {
    const button = document.createElement("button");
    button.className = "secondary";
    button.disabled = !ids[i];
    button.textContent = "分镜 " + (i + 1) + (button.disabled ? " · 待生成" : "");
    if (!button.disabled) {
      const frame = document.createElement("video");
      frame.muted = true;
      frame.playsInline = true;
      frame.preload = "metadata";
      frame.setAttribute("aria-hidden", "true");
      frame.poster = "/api/frame-sources/" + encodeURIComponent(ids[i]) + "/first_frame?thumbnail=true";
      frame.src = url(i) + "#t=0.01";
      button.prepend(frame);
      button.setAttribute("aria-label", "播放分镜 " + (i + 1));
      button.onclick = () => loadClip(i);
    }
    const cell = document.createElement("div");
    cell.append(button);
    const history = histories[i];
    if (selected[i]) {
      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "sequence-choice-trigger secondary";
      trigger.setAttribute("aria-haspopup", "dialog");
      trigger.onclick = () => openChoices(i, trigger, false);
      choiceButtons[i] = trigger;
      cell.append(trigger);
    } else if (history?.options.length > 1) {
      const picker = document.createElement("select");
      picker.setAttribute("aria-label", "分镜 " + (i + 1) + " 的成片版本");
      for (const option of history.options) picker.add(new Option(option.text, option.value));
      picker.value = ids[i];
      const badge = document.createElement("label");
      badge.className = "sequence-take";
      const caption = document.createElement("span");
      const takeLabel = () => { caption.textContent = (picker.selectedOptions[0].text.match(/V\d+/)?.[0] || "版本") + " ▾"; };
      takeLabel();
      badge.append(caption, picker);
      picker.onchange = () => {
        takeLabel();
        ids[i] = picker.value;
        if (storageKey) {
          try { localStorage.setItem(storageKey + ":" + i, ids[i]); } catch {}
        }
        button.querySelector("video").src = url(i) + "#t=0.01";
        if (i === current) loadClip(i);
        else { prepareNext(); update(); }
      };
      cell.append(badge);
    }
    strip.append(cell);
  }
  replay.addEventListener("click", () => loadClip(start), events);
  download.addEventListener("click", async () => {
    const selected = mediaRange(start, end);
    const link = document.createElement("a");
    const number = shotNumber;
    link.download = title + "_片段" + number(start) + (end > start ? "-" + number(end) : "") + ".mp4";
    if (selected.length === 1) {
      link.href = url(start).split("?")[0];
      link.click();
      return;
    }
    exporting = download.disabled = true;
    download.textContent = "正在合并 " + selected.length + " 个片段…";
    exportStatus.textContent = "";
    try {
      const blob = await withBrowserTask(exportKey(), async () => {
        const response = await apiResponse("/videos/export-sequence", {
          method:"POST", notify:false, headers:{"Content-Type":"application/json"},
          body:JSON.stringify(selected)
        });
        return response.blob();
      });
      link.href = URL.createObjectURL(blob);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    } catch (error) {
      if (!session.signal.aborted) exportStatus.textContent = "导出失败，可重试。 " + error.message;
      else notice("导出失败：" + error.message, true);
    } finally {
      exporting = false;
      if (!session.signal.aborted) update();
    }
  }, events);
  $("sequence-controls").hidden = false;
  if (!inlineHost) dialog.showModal();
  loadClip(initial, false);
  if (inlineHost) return () => {
    session.abort();
    leaveJunction?.();
    if (workspace) optionsDialog.append(junctionControls);
    workspace?.querySelector("[data-playing]")?.removeAttribute("data-playing");
    for (const id of ["sequence-options-dialog", "junction-dialog"]) {
      if ($(id).open) $(id).close();
    }
    $("sequence-range-slot").append(rangeLabel);
    $("close-preview").before(download);
    dialog.append(...inlineHost.children);
    resetPreviewPlayer();
  };
}
function resetPreviewPlayer() {
  $("sequence-controls").hidden = true;
  $("sequence-download").hidden = true;
  $("sequence-strip").replaceChildren();
  for (const video of [$("modal-video"), $("sequence-buffer")]) {
    video.onloadedmetadata = null;
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.hidden = video.id === "sequence-buffer";
    applyMediaVolume(video);
  }
}
$("preview-dialog").addEventListener("close", resetPreviewPlayer);
