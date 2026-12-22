import {clock, esc, narrowerThan, shotNumber, time} from "./ui.js";
import {badge, icon, shell, source, state, thumbnail} from "./app.js";
import {formatClipTime} from "./media-player.js";
import {BARS, peakPath, readPeaks} from "./mv2-wave.js";

const get = id => document.getElementById("mv-" + id);
const marks = {
  ready:'<path fill="currentColor" stroke="none" d="M6 3l14 9-14 9z"/>',
  idle:'<circle cx="12" cy="12" r="8"/>', queued:'<use href="#i-clock"/>',
  running:'<path d="M12 3a9 9 0 1 1-9 9"/>', failed:'<use href="#i-close"/>',
  interrupted:'<path d="M12 3 2 21h20z M12 9v5m0 2v2"/>', cancelled:'<path d="M5 12h14"/>'
};
function mark(kind, text = "") {
  return `<i data-mark="${kind}"${kind === "ready" && !text ? " data-single" : ""}><svg aria-hidden="true" viewBox="0 0 24 24">${marks[kind]}</svg>${text}</i>`;
}

const upscaleStates = ["running","queued","failed","interrupted","succeeded","cancelled"];
const upscaleLabels = {running:"进行中",queued:"排队中",failed:"失败",interrupted:"已中断",succeeded:"已完成",cancelled:"已取消"};
function upscaleStatus(takes) {
  const details = [];
  let state, percent, running = 0;
  for (const [index, option] of Array.from(takes.options).entries()) {
    const take = takes.takes?.get(option.value);
    for (const job of take?.upscales || (take?.upscale ? [take.upscale] : [])) {
      const meta = job.request.remote_metadata;
      let kind = job.status;
      if (job.can_resume_query) kind = "interrupted";
      else if (kind === "running" && (meta?.remote_status === "queued" || job.progress === "远端排队中")) kind = "queued";
      if (!upscaleStates.includes(kind)) continue;
      const progress = meta?.progress_percent;
      let label = upscaleLabels[kind];
      if (kind === "running") {
        running++;
        percent = Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : null;
        if (percent != null) label += " " + percent + "%";
      }
      details.push(`V${takes.length-index} · ${Number(job.request.scale.toFixed(4))}× 超分${label}`);
      if (!state || upscaleStates.indexOf(kind) < upscaleStates.indexOf(state)) state = kind;
    }
  }
  if (!state) return {icon:"", details:""};
  let badge = "";
  if (state === "running") {
    const known = running === 1 && percent != null;
    const arc = known ? percent + " 100" : "12 21.333";
    badge = `<circle class="upscale-ring-track" cx="18.5" cy="17.5" r="4.5"/><circle cx="18.5" cy="17.5" r="4.5" fill="none" pathLength="100" stroke-dasharray="${arc}" transform="rotate(-90 18.5 17.5)"/>`;
  } else if (state !== "succeeded") {
    const glyph = {queued:"M18.5 14.5v3l2 1",failed:"M18.5 14.5v3.5m0 2v.1",
      interrupted:"M17 15.5v4m3-4v4",cancelled:"M16.5 17.5h4"}[state];
    badge = `<circle class="upscale-badge" cx="18.5" cy="17.5" r="5"/><path d="${glyph}"/>`;
  }
  return {state, icon:`<i data-mark="upscale" data-upscale-state="${state}"><svg aria-hidden="true" viewBox="0 0 24 24"><use href="#i-upscale"/>${badge}</svg></i>`,
    details:details.join("\n")};
}

export function createWorkspace(board, cards, studio) {
  const output = get("output");
  let shell = output.closest(".mv-desk");
  if (!shell) {
    shell = document.createElement("div");
    shell.className = "mv-desk";
    output.before(shell);
    shell.append(output);
  }
  shell.querySelector("aside")?.remove();
  const rail = document.createElement("aside");
  rail.className = "mv-directory";
  rail.setAttribute("aria-label", "镜头目录");
  // In the director desk the directory is a song-length timeline: shots, lyrics
  // and the waveform share one time axis with the project transport.
  const total = Math.max(studio?.duration || 0, board.clips.at(-1)?.end || 0) || 1;
  const percent = seconds => Math.min(100, Math.max(0, seconds / total * 100)) + "%";
  rail.innerHTML = `<header><h2>时间线</h2><select aria-label="筛选镜头"></select><p class="muted" data-summary></p>
        ${studio.review
          ? '<span class="studio-tl-hint">点任意位置，从那一刻播放</span><span class="studio-tl-legend" aria-hidden="true"><span data-k="ready">成片</span><span data-k="standin">代替画面</span></span>'
          : '<span class="studio-tl-hint is-fine">Shift + 点击或拖动：选一段 · 单击取消</span><span class="studio-tl-hint is-coarse">点歌词或接缝菱形：选一段 · 点别处取消</span><span class="studio-tl-legend" aria-hidden="true"><span data-k="ready">已有成片</span><span data-k="running">生成中</span><span data-k="failed">生成失败</span><span data-k="idle">待生成</span></span>'}
        <div class="studio-tl-zoom tab-strip segmented" role="group" aria-label="时间线缩放"><button type="button" data-zoom="1" aria-pressed="true">适应</button><button type="button" data-zoom="2" aria-pressed="false">2×</button><button type="button" data-zoom="4" aria-pressed="false">4×</button></div>
        <button type="button" class="icon-button studio-tl-fold" data-tl-fold aria-expanded="true"><svg aria-hidden="true"><use href="#i-down"/></svg></button></header>
      <div class="studio-tl-scroll"><div class="studio-tl-grid"><div class="studio-tl-heads" aria-hidden="true"><span></span><span>镜头</span><span>歌词</span><span>音频</span></div>
        <div class="studio-tl-tracks"><div class="studio-tl-ruler" data-seek-lane></div><nav aria-label="选择镜头"></nav><div class="studio-tl-lyrics" data-seek-lane></div>
        <div class="studio-tl-wave" data-seek-lane><svg viewBox="0 0 ${BARS} 100" preserveAspectRatio="none" aria-hidden="true"><path/></svg></div><span class="studio-tl-head" aria-hidden="true"></span></div></div></div>
      <p data-empty hidden>没有符合条件的镜头</p>`;
  shell.prepend(rail);
  // A touch screen has no Shift: the hint names the long-press instead.
  if (!studio.review && matchMedia("(pointer: coarse)").matches)
    rail.querySelector(".studio-tl-hint").textContent = "长按后拖动：选一段 · 轻点取消";
  rail.querySelector("h2").textContent = "时间线 · " + board.clips.length + " 镜";
  const tracks = rail.querySelector(".studio-tl-tracks");
  const ruler = rail.querySelector(".studio-tl-ruler");
  const step = total > 120 ? 15 : total > 60 ? 10 : 5;
  for (let t = 0; t <= total; t += step / 2) {
    const tick = document.createElement("span");
    // A label needs half a step of room; at the very end it would be cut off.
    if (t % step === 0 && total - t >= step / 2) tick.textContent = clock(t);
    else tick.className = "minor";
    tick.style.left = percent(t);
    ruler.append(tick);
  }
  const lyricLane = rail.querySelector(".studio-tl-lyrics");
  for (const line of studio.lyrics || []) {
    if (!Number.isFinite(line.start) || !Number.isFinite(line.end) || line.timing === "whole_audio") continue;
    const lyric = document.createElement("span");
    lyric.textContent = line.text;
    lyric.title = clock(line.start) + " " + line.text;
    lyric.dataset.start = line.start;
    lyric.dataset.end = line.end;
    lyric.style.left = percent(line.start);
    lyric.style.width = "calc(" + percent(line.end - line.start) + " - 2px)";
    lyricLane.append(lyric);
  }
  if (studio.songUrl) readPeaks(studio.songUrl).then(peaks => {
    if (rail.isConnected) rail.querySelector(".studio-tl-wave path").setAttribute("d", peakPath(peaks));
  }).catch(() => {});
  const head = rail.querySelector(".studio-tl-head");
  const scroller = rail.querySelector(".studio-tl-scroll");
  const follow = event => {
    if (!rail.isConnected) { document.removeEventListener("studio-track-time", follow); return; }
    // When a page owns the playhead (拍摄), the song's own clock does not move it.
    if (rail.dataset.clock && event.detail.source !== rail.dataset.clock) return;
    const time = event.detail.time;
    head.style.left = percent(time);
    for (const lyric of lyricLane.children)
      lyric.classList.toggle("is-current", time >= Number(lyric.dataset.start) && time < Number(lyric.dataset.end));
    // Zoomed in, the timeline scrolls to keep the playhead in view.
    if (scroller.scrollWidth > scroller.clientWidth && !rail.hasAttribute("data-scrubbing")) {
      const x = tracks.offsetLeft + Math.min(time / total, 1) * tracks.clientWidth;
      const left = scroller.scrollLeft + tracks.offsetLeft, right = scroller.scrollLeft + scroller.clientWidth - 24;
      if (x < left || x > right) scroller.scrollLeft = x - tracks.offsetLeft - (scroller.clientWidth - tracks.offsetLeft) * 0.1;
    }
  };
  document.addEventListener("studio-track-time", follow);
  rail.querySelector(".studio-tl-wave").onclick = seekAt;
  // A lyric selects its line where the page has a transport; elsewhere it seeks.
  lyricLane.onclick = event => {
    const lyric = event.target.closest("[data-start]");
    if (lyric && studio?.markRange) studio.markRange(Number(lyric.dataset.start), Number(lyric.dataset.end), "lyric");
    else seekAt(event);
  };
  // Pointer on the timeline, one handler for every lane:
  //  · press and drag anywhere: the playhead follows (on the ruler and the playhead at once);
  //  · a plain click does what the lane does (select a shot, seek) and clears the selection;
  //  · Shift+click or Shift+drag selects from the playhead to the pointer, on either side of it;
  //  · dragging a selection edge adjusts it.
  // Selection edges snap to cuts, sections, accents, lyric edges and beats unless Alt is held.
  const marks = !!studio?.markRange;
  const guide = document.createElement("span");
  guide.className = "studio-tl-snap";
  guide.hidden = true;
  guide.setAttribute("aria-hidden", "true");
  tracks.append(guide);
  const snapped = (e, cutsOnly) => {
    const t = timeAt(e), hit = !e.altKey && studio.snap?.(t, cutsOnly);
    guide.hidden = !hit;
    if (hit) {
      guide.style.left = percent(hit.time);
      guide.dataset.label = hit.label + " " + String(Math.floor(hit.time / 60)).padStart(2, "0") + ":" + (hit.time % 60).toFixed(1).padStart(4, "0");
      guide.toggleAttribute("data-flip", hit.time / total > 0.8);
    }
    return hit ? hit.time : t;
  };
  const EDGE_PX = 6;
  const edgeAt = event => {
    const r = marks && studio.range?.();
    if (!r) return null;
    const rect = tracks.getBoundingClientRect(), x = event.clientX - rect.left, px = t => t / total * rect.width;
    const near = Math.abs(x - px(r.from)) <= EDGE_PX ? "from" : Math.abs(x - px(r.to)) <= EDGE_PX ? "to" : null;
    return near && {r, fixed: near === "from" ? r.to : r.from, dist: Math.abs(x - px(r[near]))};
  };
  tracks.addEventListener("pointermove", event => {
    if (event.buttons) return;
    const edge = edgeAt(event), seam = edge && event.target.closest(".studio-tl-seam")?.getBoundingClientRect();
    rail.toggleAttribute("data-edge", !!edge && !(seam && Math.abs(event.clientX - (seam.left + seam.width / 2)) < edge.dist));
  });
  tracks.addEventListener("pointerleave", () => rail.removeAttribute("data-edge"));
  // A drag ends in a click on whatever is under the pointer (a shot block, a lyric): that one
  // click belongs to the drag and is dropped. The next press forgets it, so a quick click right
  // after a drag still counts, and a keyboard click (detail 0) is never dropped.
  let dragClick = false;
  const swallowClick = () => { dragClick = true; };
  tracks.addEventListener("click", event => {
    if (!dragClick || !event.detail) return;
    dragClick = false;
    event.stopPropagation();
    event.preventDefault();
  }, {capture: true});
  tracks.addEventListener("pointerdown", event => {
    dragClick = false;
    if (event.button !== 0) return;
    // A diamond's hit area can cover the edges of its own 1 s selection: the nearer one wins.
    const seam = event.target.closest(".studio-tl-seam"), seamRect = seam?.getBoundingClientRect();
    let edge = !event.shiftKey && edgeAt(event);
    if (edge && seam && Math.abs(event.clientX - (seamRect.left + seamRect.width / 2)) < edge.dist) edge = null;
    const onSeam = !!seam && !edge;
    // Shift: from the playhead to the pointer. An edge: the other edge stays.
    let anchor = null, kind = "mark";
    if (marks && event.shiftKey) anchor = studio.time?.() ?? 0;
    else if (edge) { anchor = edge.fixed; kind = edge.r.kind; }
    let selecting = anchor != null;
    // The ruler and the playhead move it on press; elsewhere a press stays a click until it moves.
    const instant = !selecting && !!event.target.closest(".studio-tl-ruler, .studio-tl-head");
    if (selecting || instant) event.preventDefault();
    const x0 = event.clientX, onHead = !!event.target.closest(".studio-tl-head");
    let dragging = false, moved = false;
    const begin = () => {
      dragging = true;
      try { tracks.setPointerCapture(event.pointerId); } catch {}
      rail.setAttribute("data-scrubbing", "");
      if (selecting) rail.setAttribute("data-marking", "");
      else scrubTo(marks ? snapped(event, true) : timeAt(event), "start");
    };
    if (instant) begin();
    // Touch has no Shift: hold still for a moment, then drag to select from where the finger is.
    // From then on the page must not scroll or show its long-press menu.
    let hold = 0, holding = false;
    const still = e => { if (holding) e.preventDefault(); };
    const noMenu = e => { e.preventDefault(); e.stopPropagation(); };
    if (marks && !selecting && !instant && event.pointerType !== "mouse") {
      hold = setTimeout(() => {
        if (moved) return;
        holding = selecting = true;
        anchor = snapped(event);
        kind = "mark";
        dragging = true;
        try { tracks.setPointerCapture(event.pointerId); } catch {}
        rail.setAttribute("data-scrubbing", "");
        rail.setAttribute("data-marking", "");
        guide.hidden = false;
        guide.style.left = percent(anchor);
        guide.dataset.label = "拖动选一段";
        guide.removeAttribute("data-flip");
        navigator.vibrate?.(15);
      }, 450);
      tracks.addEventListener("touchmove", still, {passive: false});
      tracks.addEventListener("contextmenu", noMenu, {capture: true});
    }
    const move = e => {
      if (!moved && Math.abs(e.clientX - x0) < 4) return;
      moved = true;
      if (!dragging) begin();
      if (selecting) studio.markRange(anchor, snapped(e), kind);
      else scrubTo(marks ? snapped(e, true) : timeAt(e));
    };
    const up = e => {
      clearTimeout(hold);
      tracks.removeEventListener("touchmove", still);
      setTimeout(() => tracks.removeEventListener("contextmenu", noMenu, {capture: true}), 0);
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
      rail.removeAttribute("data-scrubbing");
      rail.removeAttribute("data-marking");
      guide.hidden = true;
      const done = e.type === "pointerup";
      if (selecting) {
        // Shift+click (no drag) selects from the playhead to here; an edge clicked in place stays;
        // a touch held and let go without dragging selects nothing.
        if (done && (moved || event.shiftKey)) studio.markRange(anchor, snapped(e), kind);
        guide.hidden = true;
        swallowClick();
        return;
      }
      if (dragging) {
        scrubTo(marks ? snapped(e, true) : timeAt(e), "end");
        guide.hidden = true;
        swallowClick();
      }
      // A click in place (the ruler included, the playhead itself not) clears the selection.
      if (done && !moved && marks && !onSeam && !onHead) studio.markRange(null);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  }, {capture: true});
  // The page's transport moves the selection when playback crosses into another shot.
  const steer = event => {
    if (!rail.isConnected) { document.removeEventListener("studio-select-shot", steer); return; }
    select(event.detail.index);
  };
  document.addEventListener("studio-select-shot", steer);
  // Where the page is one column the timeline folds to its header so it does not cover the shot.
  const fold = rail.querySelector("[data-tl-fold]");
  const folded = open => {
    rail.toggleAttribute("data-folded", !open);
    fold.setAttribute("aria-expanded", String(open));
    fold.setAttribute("aria-label", open ? "收起轨道" : "展开轨道");
    fold.title = open ? "收起轨道" : "展开轨道";
  };
  // Follows the window across the shell breakpoint (rotating a tablet, resizing) until the desk is replaced.
  const stacked = narrowerThan("shell");
  folded(!stacked.matches);
  const followWidth = () => {
    if (!rail.isConnected) { stacked.removeEventListener("change", followWidth); return; }
    folded(!stacked.matches);
  };
  stacked.addEventListener("change", followWidth);
  fold.onclick = () => folded(rail.hasAttribute("data-folded"));
  const zoom = rail.querySelector(".studio-tl-zoom");
  zoom.onclick = event => {
    const button = event.target.closest("[data-zoom]");
    if (!button) return;
    rail.querySelector(".studio-tl-grid").style.setProperty("--tl-zoom", button.dataset.zoom);
    for (const option of zoom.children) option.setAttribute("aria-pressed", String(option === button));
  };
  // Any point on the timeline (shots included) moves the playhead there.
  function timeAt(event) {
    const rect = rail.querySelector(".studio-tl-tracks").getBoundingClientRect();
    return Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1) * total;
  }
  function seekTo(time, index) {
    if (studio?.seek) studio.seek(time, index);
    else document.dispatchEvent(new CustomEvent("studio-seek", {detail: {time}}));
  }
  function scrubTo(time, phase) {
    if (studio?.scrub) studio.scrub(time, phase);
    else document.dispatchEvent(new CustomEvent("studio-seek", {detail: {time}}));
  }
  function seekAt(event) { seekTo(timeAt(event)); }
  const filter = rail.querySelector("select");
  // A timeline keeps every shot at its time; 拍摄 shows states in the shot blocks and the legend.
  filter.hidden = !!studio;
  const labels = {idle:"待生成",queued:"排队中",running:"生成中",ready:"已有成片",failed:"生成失败",interrupted:"已中断",cancelled:"已取消"};
  for (const [value,label] of Object.entries({all:"全部",...labels})) filter.add(new Option(label,value));
  const list = rail.querySelector("nav");
  const tip = document.createElement("div");
  tip.className = "mv-directory-tip";
  tip.popover = "manual";
  tip.setAttribute("aria-hidden","true"); // The row's accessible name already includes this detail.
  rail.append(tip);
  function showFocusTip(row) {
    if (!row.querySelector("[data-mark=upscale]") || !row.matches(":focus-visible")) return tip.hidePopover();
    tip.textContent = row.title;
    tip.showPopover({source:row});
  }
  list.addEventListener("focusin", event => showFocusTip(event.target));
  list.addEventListener("focusout", () => tip.hidePopover());
  rail.id = "mv-shot-directory";
  rail.onkeydown = event => { if (event.key === "Escape") tip.hidePopover(); };
  const rows = [];
  const storageKey = "mv-workspace-shot:" + board.record_id + ":" + board.number;
  let current = -1;
  let matches = [];

  function update() {
    let ready = 0, attention = 0;
    matches = [];
    cards.forEach((card, index) => {
      const row = rows[index];
      const takes = card.querySelector("[data-history]");
      const hasVideo = takes.options.length > 0;
      const thumbnail = row.querySelector("img");
      const resolution = row.querySelector("[data-resolution-badge]");
      resolution.textContent = hasVideo ? ["V" + (takes.length - takes.selectedIndex), card.dataset.previewResolution].filter(Boolean).join(" · ") : "";
      resolution.hidden = !hasVideo || !resolution.textContent;
      resolution.title = card.dataset.previewDimensions || "";
      const clip = board.clips[index];
      const reference = (clip.image_overrides?.[clip.picture] || board.images?.[clip.picture - 1])?.url || "";
      if(!studio.review){
        const effective=clip.image_overrides?.[clip.picture] || board.images?.[clip.picture-1];
        const used=card.querySelector("[data-studio-image]");
        const excluded=clip.excluded_images?.includes(clip.picture);
        const label=excluded?"本镜已移除此图":effective?.name || "暂无可用图片";
        if(used && used.textContent!==label)used.textContent=label;
        const original=board.image_history?.[clip.picture]?.[0] || board.images?.[clip.picture-1];
        const originalNote=card.querySelector("[data-original-ref]");
        originalNote.hidden=!original || (!excluded && original.url===reference);
        const notes=originalNote.closest(".studio-inspector");
        notes.hidden=originalNote.hidden && notes.querySelectorAll("p").length===1;
        const stageStill = (clip.first_frame?.planned && clip.first_frame.url) || reference;
        const img=card.querySelector("[data-stage-image], .mv-desk-excerpt img");
        if(img && img.getAttribute("src")!==stageStill && stageStill)img.src=stageStill;
        if(img)img.hidden=!stageStill || (!clip.first_frame?.planned && !!excluded);
      }
      const source = takes.value ? "/api/mv/records/" + encodeURIComponent(board.record_id) +
        "/frame-sources/" + encodeURIComponent(takes.value) + "/first_frame?thumbnail=true" : reference;
      if (thumbnail.dataset.source !== source || thumbnail.dataset.reference !== reference) {
        thumbnail.dataset.source = source;
        thumbnail.dataset.reference = reference;
        thumbnail.hidden = !source;
        row.toggleAttribute("data-reference", !!source && !takes.value);
        if (source) thumbnail.src = source;
        else thumbnail.removeAttribute("src");
      }
      const state = card.querySelector("[data-clip-status]").dataset.state;
      const count = row.querySelector(".studio-take-count");
      // A shot with no takes shows no count; the block's colour already says 待生成.
      count.textContent = hasVideo ? takes.length + " 版" : ["loading","error"].includes(state) ? "— 版" : "";
      const recover = !card.querySelector("[data-recovery-toggle]").hidden;
      const problem = recover || ["failed","error"].includes(state);
      const feedback = card.querySelector("[data-clip-status]");
      const kind = ["running","queued"].includes(state) ? (feedback.dataset.queued === "true" ? "queued" : "running")
        : recover ? "interrupted" : ({failed:"failed",error:"failed",cancelled:"cancelled",loading:"running"})[state] || (hasVideo ? null : "idle");
      const label = labels[kind];
      const status = row.lastElementChild;
      const upscale = upscaleStatus(takes);
      const icons = (kind ? mark(kind) : "") + (upscale.state === "succeeded" ? "" : upscale.icon);
      if (status.dataset.icons !== icons) { status.innerHTML = icons; status.dataset.icons = icons; }
      row.title = [row.dataset.description, formatClipTime(clip.start), hasVideo && takes.length+" 版成片", hasVideo && card.dataset.previewDimensions, kind && (feedback.textContent || label), upscale.details].filter(Boolean).join(" · ");
      row.ariaLabel = "镜 " + shotNumber(index) + "，" + row.title;
      if (row === document.activeElement && tip.matches(":popover-open")) showFocusTip(row);
      row.toggleAttribute("data-gap", !hasVideo);
      row.hidden = filter.value !== "all" && !(filter.value === "ready" && hasVideo)
        && !(filter.value === kind && state !== "loading");
      ready += Number(hasVideo);
      attention += Number(problem);
      if (!row.hidden) matches.push(index);
    });
    rail.querySelector("[data-summary]").textContent = filter.value === "all"
      ? cards.length + " 镜 · " + ready + " 镜有成片" + (attention ? " · " + attention + " 镜待处理" : "")
      : "显示 " + matches.length + " / " + cards.length + " 镜";
    // With every shot shown, the count repeats the step bar; it stays for a filter or shots needing attention.
    rail.querySelector("[data-summary]").hidden = filter.value === "all" && !attention;
    rail.querySelector("[data-empty]").hidden = matches.length > 0;
    if (!matches.includes(current)) select(matches[0] ?? -1);
  }
  filter.onchange = update;

  // Polling filters and playback steer the shot too. While any dialog is open (the shot's editor, a
  // confirmation about this shot, the audition or image dialogs) the switch waits and happens when it closes,
  // so a dialog never ends up acting on a shot that is no longer the one on screen.
  let deferred;
  const resumeDeferred = () => {
    if (!cards[0]?.isConnected) { document.removeEventListener("close", resumeDeferred, true); return; }
    if (deferred === undefined || document.querySelector("dialog[open]")) return;
    const i = deferred;
    deferred = undefined;
    select(i);
  };
  document.addEventListener("close", resumeDeferred, true);
  function select(i) {
    if (i === undefined) return;
    if (current >= 0 && document.querySelector("dialog[open]")) { deferred = i === current ? undefined : i; return; }
    deferred = undefined;
    if (i === current) return;
    if (current >= 0) {
      const previous = cards[current];
      previous.querySelector("[data-sequence][aria-expanded=true]")?.click();
      const tray = trays[current];
      if (!tray.hidden) tray.querySelector("header button").click();
      previous.querySelectorAll("video").forEach(video => video.pause());
    }
    current = i;
    studio?.onSelect(i);
    if (i >= 0 && !studio?.review) {
      const video = cards[i].querySelector(".mv-desk-player video");
      video.preload = "auto";
    }
    cards.forEach((card, index) => {
      card.hidden = index !== i;
      rows[index].setAttribute("aria-current", index === i ? "true" : "false");
    });
    if (i >= 0) {
      rows[i].scrollIntoView({block:"nearest",container:"nearest"});
      try { sessionStorage.setItem(storageKey, String(i)); } catch {}
    }
  }
  const trays = [];
  return {
    mount(index, card, player, tray) {
      trays[index] = tray;
      const row = document.createElement("button");
      row.type = "button";
      row.innerHTML = `<b></b><span class="mv-shot-cover">${icon("video")}<img alt="" width="256" height="144" loading="lazy" decoding="async" hidden><em>参考图</em><span data-resolution-badge hidden></span></span><time></time><small></small>`;
      const thumbnail = row.querySelector("img");
      thumbnail.onerror = () => {
        const reference = thumbnail.dataset.reference;
        if (reference && thumbnail.getAttribute("src") !== reference) {
          row.setAttribute("data-reference", "");
          thumbnail.src = reference;
        } else {
          thumbnail.hidden = true;
          row.removeAttribute("data-reference");
        }
      };
      row.firstElementChild.textContent = shotNumber(index);
      const clip = board.clips[index];
      const opening = clip.plan?.opening || clip.plan?.action || clip.plan?.reason || clip.prompt || "";
      const description = opening.trim().split(/[，。；;\n]/u, 1)[0] || "参考图 " + clip.picture;
      const shotSummary = card.querySelector(".mv-cut-reason summary");
      if (shotSummary) {
        shotSummary.querySelector("span").textContent = description;
        shotSummary.title = description;
      }
      row.dataset.description = description;
      const caption = document.createElement("span");
      caption.className = "mv-shot-caption";
      caption.textContent = description.replace(/^[\d. ––-]+s?:\s*|<Picture \d+>/gi,"").trim() || description;
      row.insertBefore(caption,row.lastElementChild);
      row.querySelector("time").textContent = formatClipTime(clip.start);
      row.querySelector("time").title = formatClipTime(clip.start);
      const count = document.createElement("span");
      count.className = "studio-take-count";
      row.firstElementChild.append(count);
      thumbnail.loading = "eager"; // Lazy images inside the clipped lane may never load.
      row.style.left = percent(clip.start);
      row.style.width = "calc(" + percent(clip.end - clip.start) + " - 2px)";
      row.onclick = event => {
        // A pointer click moves the playhead to that moment; Enter goes to the shot's start.
        seekTo(event.detail ? Math.min(Math.max(timeAt(event), clip.start), clip.end) : clip.start, index);
        // Without its own transport the page still needs the shot selected.
        if (!studio?.review && !studio?.seek) select(index);
      };
      list.append(row);
      rows.push(row);
      player.classList.add("mv-desk-player");
      player.hidden = false;
      const actions = card.querySelector(".mv-history-actions");
      card.querySelector(".mv-inline-sequence").before(player);
      const excerpt = document.createElement("p");
      excerpt.className = "mv-desk-excerpt";
      excerpt.textContent = description.replace(/^#+\s*/,"");
      const reference = (clip.image_overrides?.[clip.picture] || board.images?.[clip.picture-1])?.url;
      if (reference) {
        const image = document.createElement("img");
        image.alt = "本镜参考图";
        image.src = reference;
        excerpt.prepend(image);
      }
      actions.before(excerpt);
      if(!studio.review){
        const sectionNumbers=clip.section_numbers || clip.plan?.section_numbers || [clip.section];
        const sourceNumbers=sectionNumbers.filter(n=>board.sections?.[n-1]);
        const audition=card.querySelector("[data-audition]");
        const main=card.querySelector(".studio-shot-main");
        const heading=card.querySelector(".clip-heading");
        const title=heading.querySelector("h3");
        // The title stays short; what the shot shows reads as its first line below.
        const subline=document.createElement("div");
        subline.className="studio-shot-time";
        const duration=heading.querySelector(".mv-shot-duration");
        duration.prepend(formatClipTime(clip.start)+" – "+formatClipTime(clip.end)+" · ");
        if (clip.plan?.entry) duration.append(" · " + clip.plan.entry);
        audition.remove();
        subline.append(duration);
        heading.append(subline);
        heading.querySelector(".mv-shot-actions").append(card.querySelector("[data-generate]"));
        const statusBar = heading.querySelector(".mv-shot-status");
        const taskBtn = heading.querySelector("[data-task-toggle]");
        const cancelBtn = heading.querySelector("[data-cancel-running]");
        if (statusBar && taskBtn) {
          taskBtn.className = "text-button studio-job-act";
          taskBtn.textContent = "任务详情";
          statusBar.append(taskBtn);
        }
        if (statusBar && cancelBtn) {
          cancelBtn.className = "text-button danger studio-job-act";
          cancelBtn.textContent = "取消生成";
          statusBar.append(cancelBtn);
        }

        const source=card.querySelector(":scope > details.mv-metadata:not([data-task-details])");
        const notes=document.createElement("details");
        notes.className="studio-inspector";
        const openingText = clip.plan?.opening || description;
        notes.innerHTML=`<summary>规划备注</summary>
          ${openingText?`<p><strong>开场画面</strong><br>${esc(openingText)}</p>`:""}
          ${clip.plan?.continuity?`<p><strong>衔接要求</strong><br>${esc(clip.plan.continuity)}</p>`:""}
          <p data-original-ref hidden>原始主参考 · <a href="${esc(studio.refUrl(clip.picture))}">${esc(studio.refs[clip.picture-1]?.name || "参考图 "+clip.picture)}</a></p>`;
        if(source){
          source.querySelectorAll("p").forEach((paragraph,i)=>{
            const n=sourceNumbers[i];
            const label=document.createElement("strong");
            label.textContent=sourceNumbers.length===1?"对应剧本":"对应剧本 · "+(board.sections[n-1].title || "段落 "+n);
            notes.append(label,paragraph);
          });
          source.remove();
        }
        if(shotSummary){
          const reason=shotSummary.parentElement;
          if(clip.plan?.reason){
            const label=document.createElement("strong");
            label.textContent="切镜原因";
            const rationale=document.createElement("p");
            rationale.textContent=clip.plan.reason;
            notes.append(label,rationale);
          }
          reason.remove();
        }
        main.after(notes);
        const still=excerpt.querySelector("img");
        excerpt.remove();
        // Viewer on the left (still or footage), shot inspector on the right.
        const stage=document.createElement("div");
        stage.className="studio-stage";
        if(still){still.dataset.stageImage="";stage.append(still);}
        const outputRow=main.querySelector(".clip-output-row");
        const resultInfo=outputRow.querySelector(".mv-result-info");
        const shotTray=main.querySelector(".mv-shot-tray");
        stage.append(outputRow);
        if(resultInfo)main.append(resultInfo);
        if(shotTray)main.append(shotTray);
        const panel=document.createElement("div");
        panel.className="studio-shot-panel";
        panel.append(heading,main,notes);
        card.prepend(stage,panel);
      }
      card.querySelector("[data-history]").addEventListener("change", update);
      card.addEventListener("previewresolution", update);
    },
    restore(initialShot) {
      let saved = 0;
      try { saved = Number(sessionStorage.getItem(storageKey)); } catch {}
      select(cards[initialShot] ? initialShot : cards[saved] ? saved : cards.length ? 0 : -1);
      update();
      requestAnimationFrame(() => rows[current]?.scrollIntoView({block:"nearest",container:"nearest"}));
    },
    update
  };
}
