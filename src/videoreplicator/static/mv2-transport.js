import {$, clock, esc, shotNumber, time} from "./ui.js";
import {icon, notice, noticeTimer, source} from "./app.js";
import {spaceBelongsToControl} from "./mv2-forms.js";

// 拍摄 transport, in the timeline header. The playhead is a position on the
// song's time axis and this module owns it. Only takes play, each with its own
// sound: a shot without a take (or whose take will not load) stops playback
// there. Each shot lasts as long as the storyboard says, as the export does: a
// short take holds its last frame, a long one is cut.
// 播放方式 is one choice over two remembered flags: chain (go on to the next shot) and loop
// (repeat the shot, or with chain the whole run): 本镜一次 / 本镜循环 / 连播 / 全片循环.
// The timeline holds at most one selection: a junction diamond (1 s either side), a lyric
// line, Shift+click / Shift+drag, or I / O. Making one never plays it; 播放 plays it across
// shots regardless of 连播, stopping at its end, or looping while 循环 is on.
const END = 0.04;
const prefsKey = "mv2-shoot-playback";
const stamp = seconds => {
  const s = Math.max(0, seconds || 0);
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + (s % 60).toFixed(1).padStart(4, "0");
};
function readPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(prefsKey));
    return {loop: saved?.loop === true, chain: saved?.chain === true, snap: saved?.snap !== false};
  } catch { return {loop: false, chain: false, snap: true}; }
}

// onExport(range) → Promise<file name> and onReshoot(range, shots) add the selection's actions:
// buttons in its chip and a menu on right-click inside it (off the shot blocks, whose right-click
// is the version menu).
export function mountShotTransport(desk, clips, signal, {total = 0, onExport, onReshoot} = {}) {
  const rail = desk.querySelector(".mv-directory");
  const header = rail?.querySelector(":scope > header");
  const tracks = rail?.querySelector(".studio-tl-tracks");
  if (!rail || !header || !tracks || !clips.length) return {shot() {}, seek() {}, scrub() {}, markRange() {}, range: () => null, time: () => 0, snapping: () => false};
  total = Math.max(total, clips.at(-1).end);
  const percent = seconds => Math.min(100, Math.max(0, seconds / total * 100)).toFixed(3) + "%";
  const prefs = readPrefs();
  let shot = 0, pos = clips[0].start, playing = false, active = null, hold = null, raf = 0, timer = 0, steering = false;
  // mark: the selection, {from, to, kind} with kind seam / lyric / mark.
  let mark = null, notice = null, noticeTone = "stop", noticeTimer = 0, exporting = false;
  const range = () => mark;

  const bar = document.createElement("div");
  bar.className = "studio-tl-transport";
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "播放");
  bar.innerHTML = `<button type="button" class="icon-button" data-shot-step="-1" aria-label="上一镜（[）" title="上一镜 ["><svg aria-hidden="true"><use href="#i-prev"/></svg></button>
    <button type="button" class="icon-button studio-tl-play" data-shot-play aria-label="播放（空格）" title="播放 · 空格"><svg aria-hidden="true"><use href="#i-play"/></svg></button>
    <button type="button" class="icon-button" data-shot-step="1" aria-label="下一镜（]）" title="下一镜 ]"><svg aria-hidden="true"><use href="#i-next"/></svg></button>
    <button type="button" class="icon-button" data-shot-audition aria-label="试听本镜原曲" title="试听本镜原曲" aria-pressed="false"><svg aria-hidden="true"><use href="#i-headphones"/></svg></button>
    <span class="studio-tl-clock"><span data-shot-clock></span><span class="studio-tl-total"> / ${stamp(total)}</span></span>
    <span class="studio-tl-inner" data-shot-inner></span>
    <span class="studio-tl-modes">
      <select data-shot-mode aria-label="播放方式" title="播放方式 · 本镜一次：播完这一镜停下 · 本镜循环：反复播这一镜 · 连播：一镜接一镜播到最后 · 全片循环：播完最后一镜从第一镜重来">
        <option value="once">本镜一次</option><option value="loop">本镜循环</option><option value="chain">连播</option><option value="all">全片循环</option></select>
      <button type="button" class="secondary" data-shot-snap aria-pressed="true" title="吸附开：拖黄线吸到镜头分界，选区两端吸到分界、段落、重音、歌词和节拍 · 按住 Alt 临时关闭"><svg aria-hidden="true"><use href="#i-magnet"/></svg><span class="studio-tl-mode-label">吸附</span></button>
    </span>
    <span class="studio-tl-range-chip" data-range-chip hidden><span></span>${onExport ? `<button type="button" class="text-button" data-range-export title="把选区这一段导出为视频 · 画质和缺片处理沿用成片页的设置"><svg aria-hidden="true"><use href="#i-download"/></svg><span>导出</span></button>` : ""}${onReshoot ? `<button type="button" class="text-button" data-range-reshoot><svg aria-hidden="true"><use href="#i-refresh"/></svg><span></span></button>` : ""}<button type="button" class="icon-button" data-range-clear aria-label="清除选区（Esc）" title="清除选区 · Esc"><svg aria-hidden="true"><use href="#i-close"/></svg></button></span>`;
  header.querySelector("h2").after(bar);
  rail.dataset.clock = "shoot";
  // Junction diamonds on the shot lane, and the marked range over all lanes.
  const seams = document.createElement("div");
  seams.className = "studio-tl-seams";
  seams.innerHTML = clips.slice(0, -1).map((clip, i) => `<button type="button" class="studio-tl-seam" data-seam="${i}"></button>`).join("");
  for (const seam of seams.children) seam.style.left = percent(clips[seam.dataset.seam].end);
  const band = document.createElement("span");
  band.className = "studio-tl-range";
  band.hidden = true;
  band.setAttribute("aria-hidden", "true");
  tracks.append(seams, band);
  const auditionButton = bar.querySelector("[data-shot-audition]");
  const songAudio = () => document.querySelector("#studio-track audio");
  let auditioning = false;
  function stopAudition() {
    if (!auditioning) return;
    auditioning = false;
    const audio = songAudio();
    if (audio && !audio.paused) audio.pause();
    auditionButton?.setAttribute("aria-pressed", "false");
  }
  function toggleAudition() {
    const audio = songAudio();
    if (!audio?.src) return;
    if (auditioning) { stopAudition(); return; }
    if (playing) pause();
    const clip = clips[shot];
    if (!clip) return;
    auditioning = true;
    auditionButton?.setAttribute("aria-pressed", "true");
    audio.currentTime = clip.start;
    audio.play().catch(() => stopAudition());
  }
  if (auditionButton) {
    auditionButton.onclick = toggleAudition;
    const audio = songAudio();
    audio?.addEventListener("timeupdate", () => {
      if (!auditioning) return;
      const clip = clips[shot];
      if (clip && audio.currentTime >= clip.end - 0.05) stopAudition();
    }, {signal});
    audio?.addEventListener("pause", () => {
      if (auditioning) { auditioning = false; auditionButton.setAttribute("aria-pressed", "false"); }
    }, {signal});
  }
  signal.addEventListener("abort", () => {
    stopAudition();
    stopMedia();
    clearInterval(timer);
    clearTimeout(noticeTimer);
    cancelAnimationFrame(raf);
    for (const element of [bar, seams, band, ...desk.querySelectorAll(".studio-stage-overlay")]) element.remove();
    delete rail.dataset.clock;
  });

  const cards = () => desk.querySelectorAll("#mv-output > article");
  const playerOf = i => cards()[i]?.querySelector(".mv-desk-player video");
  // A take that failed to load counts as missing.
  const take = i => {
    const video = cards()[i]?.dataset.hasVideo === "true" ? playerOf(i) : null;
    return video && !video.error ? video : null;
  };
  const failed = i => cards()[i]?.dataset.hasVideo === "true" && !!playerOf(i)?.error;
  const shotAt = t => {
    let i = 0;
    while (i < clips.length - 1 && t >= clips[i + 1].start - END) i++;
    return i;
  };
  const versionOf = i => {
    const select = cards()[i]?.querySelector("[data-history]");
    return select?.options.length ? "V" + (select.length - select.selectedIndex) : "";
  };
  const say = (text, seconds = 3, tone = "stop") => {
    notice = text;
    noticeTone = tone;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice = null; paint(); }, seconds * 1000);
  };

  // The picture's own labels: the shot and version, the timecode, and why it is not playing.
  function overlayOf(i) {
    const stage = cards()[i]?.querySelector(".studio-stage");
    if (!stage) return null;
    let overlay = stage.querySelector(":scope > .studio-stage-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "studio-stage-overlay";
      overlay.setAttribute("aria-hidden", "true");
      overlay.innerHTML = `<span class="studio-stage-status" hidden></span><span class="studio-stage-slate"></span><span class="studio-stage-tc"></span>`;
      stage.append(overlay);
    }
    return overlay;
  }
  function paintStage() {
    const overlay = overlayOf(shot), stage = overlay?.parentElement;
    if (!overlay) return;
    const media = [stage.querySelector(".mv-desk-player .video-player"), stage.querySelector(":scope > [data-stage-image]")]
      .find(element => element?.offsetHeight && element.checkVisibility());
    overlay.hidden = !media;
    if (!media) return;
    // Laid over whichever is showing: the take or the still. (CSSOM, not inline style attributes.)
    const box = {top: media.offsetTop + "px", left: media.offsetLeft + "px", width: media.offsetWidth + "px",
      height: (media.querySelector("video")?.offsetHeight || media.offsetHeight) + "px"};
    for (const [key, value] of Object.entries(box)) if (overlay.style[key] !== value) overlay.style[key] = value;
    const video = take(shot), clip = clips[shot];
    const waiting = playing && active === video && video && video.readyState < 3 && !video.ended;
    const statusNode = cards[shot]?.querySelector("[data-clip-status]");
    const jobRunning = ["running", "queued"].includes(statusNode?.dataset.state);
    const jobText = statusNode?.textContent?.trim() || "";
    const status = notice || (waiting ? "缓冲中…"
      : playing && hold && video ? "成片已播完 · 定格到本镜结束"
      : failed(shot) ? "成片无法播放"
      : !video && jobRunning ? (jobText || "正在生成视频…")
      : !video ? "本镜还没有成片 · 无法播放" : "");
    const pill = overlay.querySelector(".studio-stage-status");
    pill.hidden = !status;
    if (pill.textContent !== status) pill.textContent = status;
    pill.dataset.kind = notice ? noticeTone : !video && jobRunning ? "running" : failed(shot) || !video ? "stop" : "info";
    const slate = "<b>镜 " + shotNumber(shot) + "</b>" + (video ? " · 成片 " + versionOf(shot) : clip.first_frame?.planned ? " · 首帧" : " · 参考图");
    const slateNode = overlay.querySelector(".studio-stage-slate");
    if (slateNode.innerHTML !== slate) slateNode.innerHTML = slate;
    overlay.querySelector(".studio-stage-tc").textContent = stamp(pos) + "  " + Math.min(Math.max(pos - clip.start, 0), clip.end - clip.start).toFixed(1) + "s";
  }

  function paintSeams() {
    for (const seam of seams.children) {
      const i = Number(seam.dataset.seam), ok = !!take(i) && !!take(i + 1), continued = clips[i + 1].plan?.entry === "同镜续段";
      const label = `接点 ${shotNumber(i)} → ${shotNumber(i + 1)}${continued ? " · 同镜续段" : ""} · 点击选中前后各 1 秒${ok ? "" : " · 两边都有成片后才能播完"}`;
      if (seam.title !== label) {
        seam.title = label;
        seam.setAttribute("aria-label", label);
        seam.classList.toggle("is-ok", ok);
        seam.classList.toggle("is-continued", continued);
        seam.dataset.ready = String(ok);
      }
    }
  }
  function paintRange() {
    const chip = bar.querySelector("[data-range-chip]");
    band.hidden = chip.hidden = !mark;
    if (!mark) return;
    band.style.left = percent(mark.from);
    band.style.width = "calc(" + percent(mark.to) + " - " + percent(mark.from) + ")";
    const what = {seam: "接点", lyric: "歌词"}[mark.kind] || "选区";
    // The start–end stamps are the first thing to go on a narrow header; the length always stays.
    const label = chip.firstElementChild, span = stamp(mark.from) + "–" + stamp(mark.to);
    label.innerHTML = esc(what) + ' <span class="studio-tl-range-span">' + span + ' · </span>' + (mark.to - mark.from).toFixed(1) + " 秒" + (prefs.loop ? " · 循环" : "");
    label.title = what + " " + span;
    const exportButton = chip.querySelector("[data-range-export]"), reshoot = chip.querySelector("[data-range-reshoot]");
    if (exportButton) {
      exportButton.disabled = !!exporting;
      exportButton.toggleAttribute("data-busy", !!exporting);
      exportButton.lastElementChild.textContent = !exporting ? "导出"
        : exporting.share == null ? "合成中 " + Math.round((performance.now() - exporting.began) / 1000) + " 秒"
        : "下载 " + Math.round(exporting.share * 100) + "%";
    }
    if (reshoot) {
      const shots = shotsIn(mark);
      reshoot.lastElementChild.textContent = "重拍 " + shots.length + " 镜";
      reshoot.title = "打开批量生成，只勾选" + shotList(shots);
    }
  }
  const shotsIn = r => clips.flatMap((clip, i) => clip.end > r.from + END && clip.start < r.to - END ? [i] : []);
  const shotList = shots => shots.length > 1 ? "镜 " + shotNumber(shots[0]) + "–" + shotNumber(shots.at(-1)) : "镜 " + shotNumber(shots[0]);
  async function exportMark() {
    if (exporting || !mark || !onExport) return;
    // The server cuts and joins first (no measurable share), then the file downloads with a percentage.
    exporting = {share: null, began: performance.now()};
    const tick = setInterval(paintRange, 1000);
    paint();
    try {
      say("已导出「" + await onExport({...mark}, share => { exporting.share = share; paintRange(); }) + "」", 5, "done");
    }
    catch (error) { say("导出失败：" + error.message, 6); }
    finally { clearInterval(tick); exporting = false; paint(); }
  }
  function reshootMark() {
    if (mark && onReshoot) onReshoot({...mark}, shotsIn(mark));
  }
  function playMark() {
    if (!mark) return;
    pos = mark.from;
    steer(shotAt(pos));
    start();
  }

  function paint() {
    const clip = clips[shot];
    const inner = Math.min(Math.max(pos - clip.start, 0), clip.end - clip.start);
    bar.querySelector("[data-shot-clock]").textContent = stamp(pos);
    bar.querySelector("[data-shot-inner]").textContent = "镜 " + (shot + 1) + " · " + inner.toFixed(1) + " / " + (clip.end - clip.start).toFixed(1) + " 秒";
    const play = bar.querySelector("[data-shot-play]"), playable = playing || !!take(shot) || !!range();
    play.querySelector("use").setAttribute("href", playing ? "#i-pause" : "#i-play");
    play.disabled = !playable;
    const label = playing ? "暂停" : !playable ? (failed(shot) ? "本镜成片无法播放" : "本镜还没有成片") : "播放";
    play.setAttribute("aria-label", label + (playable ? "（空格）" : ""));
    play.title = label + (playable ? " · 空格" : "");
    bar.querySelector("[data-shot-mode]").value = prefs.chain ? (prefs.loop ? "all" : "chain") : (prefs.loop ? "loop" : "once");
    bar.querySelector("[data-shot-snap]").setAttribute("aria-pressed", String(prefs.snap));
    bar.querySelector('[data-shot-step="-1"]').disabled = shot === 0 && pos - clip.start < 0.05;
    bar.querySelector('[data-shot-step="1"]').disabled = shot === clips.length - 1;
    paintStage();
    paintSeams();
    paintRange();
    document.dispatchEvent(new CustomEvent("studio-track-time", {detail: {time: pos, source: "shoot", playing, shot}}));
  }

  function stopMedia() {
    for (const card of cards()) card.querySelectorAll(".mv-desk-player video").forEach(video => { if (!video.paused) video.pause(); });
    active = null;
    hold = null;
  }
  // Show the frame at the playhead without playing.
  function cue() {
    const clip = clips[shot], video = take(shot), offset = pos - clip.start;
    if (video) {
      const length = Number.isFinite(video.duration) ? video.duration : Infinity;
      video.preload = "auto";
      const at = Math.min(offset, Math.max(0, length - 0.05));
      if (Math.abs(video.currentTime - at) > 0.03) video.currentTime = at;
    }
  }
  // Playback ends at a shot it cannot play: the playhead waits at that shot's start.
  function refuse(i) {
    if (i !== shot) steer(i);
    if (playing) pause();
    pos = Math.max(pos, clips[shot].start);
    say((failed(shot) ? "镜 " + shotNumber(shot) + " 的成片无法播放" : "镜 " + shotNumber(shot) + " 还没有成片") + "，已停止");
    cue();
    paint();
  }
  function start() {
    stopMedia();
    const r = range();
    if (r && (pos < r.from - END || pos >= r.to - END)) { pos = r.from; steer(shotAt(pos)); }
    const clip = clips[shot];
    if (!r && pos >= clip.end - END) pos = clip.start;
    const video = take(shot);
    if (!video) return refuse(shot);
    playing = true;
    notice = null;
    const offset = pos - clip.start, length = Number.isFinite(video.duration) ? video.duration : Infinity;
    if (offset < length - 0.05) {
      video.currentTime = offset;
      active = video;
      video.play().catch(error => {
        if (error.name === "AbortError" || active !== video) return;
        pause();
        say("浏览器拒绝播放，请再点一次播放");
      });
    } else hold = {wall: performance.now(), at: pos};
    // The next shot's take loads while this one plays, so 连播 cuts cleanly.
    const next = (prefs.chain || r) && playerOf(shot + 1);
    if (next) next.preload = "auto";
    // Frames keep the playhead smooth; the timer keeps shots advancing in a
    // background tab, where frames stop.
    clearInterval(timer);
    timer = setInterval(tick, 200);
    if (!raf) raf = requestAnimationFrame(frame);
    paint();
  }
  function pause() {
    if (playing) measure();
    playing = false;
    stopMedia();
    clearInterval(timer);
    cancelAnimationFrame(raf);
    raf = 0;
    paint();
  }
  function frame() {
    raf = 0;
    tick();
    if (playing && !raf) raf = requestAnimationFrame(frame);
  }
  // Read the playhead from the take, or from the clock while holding its last frame.
  function measure() {
    const clip = clips[shot];
    if (hold) pos = hold.at + (performance.now() - hold.wall) / 1000;
    else if (active) {
      if (active.ended) hold = {wall: performance.now(), at: clip.start + active.currentTime};
      else pos = clip.start + active.currentTime;
    }
    pos = Math.min(pos, clip.end);
  }
  function tick() {
    if (!playing) return;
    measure();
    const r = range();
    if (r && pos >= r.to - END) return finishRange();
    if (pos >= clips[shot].end - END) return advance();
    paint();
  }
  function finishRange() {
    const r = range();
    if (prefs.loop) { pos = r.from; steer(shotAt(pos)); return start(); }
    pause();
    pos = r.to;
    cue();
    paint();
  }
  function advance() {
    const clip = clips[shot];
    const onward = range() || prefs.chain;
    if (onward && (shot < clips.length - 1 || prefs.loop && !range())) {
      const next = shot < clips.length - 1 ? shot + 1 : 0;
      steer(next);
      pos = clips[shot].start;
      return take(shot) ? start() : refuse(shot);
    }
    if (!onward && prefs.loop) { pos = clip.start; return start(); }
    // Stopped at the end of the shot (or of the last shot); 播放 starts that shot again.
    pause();
    pos = clip.end;
    cue();
    paint();
  }
  // Moving the playhead into another shot selects it in the timeline and the inspector.
  function steer(i) {
    if (i === shot) return;
    // Selecting a shot pauses the previous card's video; that is not a stop.
    if (playing) stopMedia();
    steering = true;
    document.dispatchEvent(new CustomEvent("studio-select-shot", {detail: {index: i}}));
    steering = false;
    shot = i;
  }
  // index: the shot the user aimed at (a shot block, [ / ]), when known.
  function seek(t, index) {
    pos = Math.min(Math.max(0, t), clips.at(-1).end);
    steer(clips[index] ? index : shotAt(pos));
    pos = Math.max(pos, clips[shot].start);
    if (playing) start();
    else { cue(); paint(); }
  }
  // Scrubbing is silent: playback pauses while the playhead is dragged and resumes after.
  let resume = false;
  function scrub(t, phase) {
    if (phase === "start") { resume = playing; if (playing) pause(); }
    pos = Math.min(Math.max(0, t), clips.at(-1).end);
    const i = shotAt(pos);
    if (i !== shot) steer(i);
    cue();
    paint();
    if (phase === "end" && resume) { resume = false; start(); }
  }
  // Set (or with from == null clear) the one selection. Drawing it pauses playback; 播放
  // then starts at its start. Under 0.2 s it is no selection.
  function markRange(from, to, kind = "mark") {
    if (from == null) { if (mark) { mark = null; paint(); } return; }
    if (playing) pause();
    const a = Math.max(0, Math.min(from, to)), b = Math.min(clips.at(-1).end, Math.max(from, to));
    mark = b - a >= 0.2 ? {from: a, to: b, kind} : null;
    paint();
  }
  function toggle() { if (playing) pause(); else start(); }
  function step(delta) {
    const clip = clips[shot];
    if (delta < 0 && pos - clip.start >= 1) return seek(clip.start, shot);
    const target = Math.min(Math.max(shot + delta, 0), clips.length - 1);
    seek(clips[target].start, target);
  }
  function save() { try { localStorage.setItem(prefsKey, JSON.stringify(prefs)); } catch {} }

  bar.querySelector("[data-shot-mode]").addEventListener("change", event => {
    const mode = event.target.value;
    prefs.chain = mode === "chain" || mode === "all";
    prefs.loop = mode === "loop" || mode === "all";
    save(); paint();
  }, {signal});
  bar.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.shotStep) step(Number(button.dataset.shotStep));
    else if (button.hasAttribute("data-shot-play")) toggle();
    else if (button.hasAttribute("data-shot-snap")) { prefs.snap = !prefs.snap; save(); paint(); }
    else if (button.hasAttribute("data-range-clear")) {
      // The chip goes away with the selection; focus stays in the transport.
      markRange(null);
      bar.querySelector("[data-shot-play]").focus({preventScroll: true});
    }
    else if (button.hasAttribute("data-range-export")) exportMark();
    else if (button.hasAttribute("data-range-reshoot")) reshootMark();
  }, {signal});
  // Right-click inside the selection, on the ruler, lyric or audio lane: the same actions.
  const menu = document.createElement("div");
  menu.className = "studio-range-menu";
  menu.popover = "auto";
  menu.setAttribute("role", "menu");
  document.body.append(menu);
  signal.addEventListener("abort", () => menu.remove());
  // Closing the menu (a choice, Esc or a click elsewhere) returns focus to where it was, or to Play;
  // 重拍 opens the batch dialog, which takes focus itself.
  let opener = null;
  menu.addEventListener("toggle", event => {
    if (event.newState !== "closed") return;
    const back = opener;
    opener = null;
    requestAnimationFrame(() => {
      if (document.querySelector("dialog:modal")) return;
      if (document.activeElement && document.activeElement !== document.body && !menu.contains(document.activeElement)) return;
      (back?.isConnected && back.checkVisibility?.() ? back : bar.querySelector("[data-shot-play]")).focus({preventScroll: true});
    });
  }, {signal});
  tracks.addEventListener("contextmenu", event => {
    if (!mark || event.target.closest("nav, .studio-tl-seam")) return;
    const rect = tracks.getBoundingClientRect(), t = (event.clientX - rect.left) / rect.width * total;
    if (t < mark.from || t > mark.to) return;
    event.preventDefault();
    const shots = shotsIn(mark);
    menu.innerHTML = `<button type="button" role="menuitem" data-menu="play"><svg aria-hidden="true"><use href="#i-play"/></svg>播放选区</button>`
      + (onExport ? `<button type="button" role="menuitem" data-menu="export" ${exporting ? "disabled" : ""}><svg aria-hidden="true"><use href="#i-download"/></svg>导出选区</button>` : "")
      + (onReshoot ? `<button type="button" role="menuitem" data-menu="reshoot"><svg aria-hidden="true"><use href="#i-refresh"/></svg>重拍${esc(shotList(shots))}</button>` : "")
      + `<hr><button type="button" role="menuitem" data-menu="clear"><svg aria-hidden="true"><use href="#i-close"/></svg>清除选区<kbd>Esc</kbd></button>`;
    opener = document.activeElement;
    menu.showPopover();
    menu.style.left = Math.min(event.clientX, innerWidth - menu.offsetWidth - 8) + "px";
    menu.style.top = Math.max(8, Math.min(event.clientY, innerHeight - menu.offsetHeight - 8)) + "px";
    menu.querySelector("button")?.focus();
  }, {signal});
  menu.addEventListener("click", event => {
    const item = event.target.closest("[data-menu]")?.dataset.menu;
    if (!item) return;
    menu.hidePopover();
    ({play: playMark, export: exportMark, reshoot: reshootMark, clear: () => markRange(null)})[item]();
  });
  menu.addEventListener("keydown", event => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    const items = [...menu.querySelectorAll("button:not(:disabled)")], at = items.indexOf(document.activeElement);
    items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    event.preventDefault();
  });
  seams.addEventListener("click", event => {
    const seam = event.target.closest("[data-seam]");
    if (!seam) return;
    event.stopPropagation();
    const at = clips[Number(seam.dataset.seam)].end;
    markRange(at - 1, at + 1, "seam");
  }, {signal});
  // Clicking the picture plays or pauses, as in an editor's viewer.
  desk.addEventListener("click", event => {
    if (event.target.matches?.(".studio-stage .mv-desk-player video, .studio-stage > [data-stage-image]")) toggle();
  }, {signal});
  // Something else stopping our media (another player, an error) stops the transport.
  // Media events arrive after the fact, so a pause counts only if the media is
  // still paused: the transport's own restart (a loop, a seek) has already resumed it.
  for (const name of ["pause", "error"]) desk.addEventListener(name, event => {
    if (playing && event.target === active && active.paused && !active.ended) {
      if (name === "error") refuse(shot);
      else pause();
    }
  }, {capture: true, signal});
  for (const name of ["waiting", "playing", "loadeddata", "loadedmetadata", "error", "emptied"]) desk.addEventListener(name, event => {
    if (event.target !== playerOf(shot)) return;
    if (playing && name !== "waiting" && name !== "playing") return;
    // Another version loaded into the viewer: show it at the playhead, not at its first frame.
    if (event.type === "loadedmetadata" && !playing) cue();
    paint();
  }, {capture: true, signal});
  // A take finishing or being deleted changes what can play.
  const observer = new MutationObserver(() => { if (!playing) paint(); });
  for (const card of cards()) observer.observe(card, {attributes: true, attributeFilter: ["data-has-video"]});
  signal.addEventListener("abort", () => observer.disconnect());
  window.addEventListener("resize", () => paintStage(), {signal});
  // The stage and its picture also change size without the window: the versions rail appears or
  // steps aside, a warning above takes height from the picture.
  const stageSize = new ResizeObserver(() => paintStage());
  for (const element of desk.querySelectorAll("#mv-output > article .studio-stage, #mv-output > article .studio-stage > [data-stage-image], #mv-output > article .mv-desk-player .video-player"))
    stageSize.observe(element);
  signal.addEventListener("abort", () => stageSize.disconnect());

  const keys = event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || desk.closest("[hidden]")) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input,textarea,select,[contenteditable=true],dialog")) return;
    if (event.key === "[" || event.key === "]") {
      event.preventDefault();
      return step(event.key === "[" ? -1 : 1);
    }
    // Space, arrows and range keys belong to the transport across the whole shooting desk
    // (including the left version rail and inspector), except when focused on an interactive form control.
    const ours = !target || target === document.body || target.closest(".mv-directory, .studio-stage, .studio-takes, .mv-desk");
    if (!ours) return;
    const key = event.key.toLowerCase();
    if (key === " ") {
      if (spaceBelongsToControl(target)) return;
      event.preventDefault();
      if (!event.repeat) { stopAudition(); toggle(); }
    }
    else if (key === "arrowleft" || key === "arrowright") {
      event.preventDefault();
      const delta = (event.shiftKey ? 1 : 0.1) * (key === "arrowleft" ? -1 : 1);
      if (playing) seek(pos + delta); else scrub(pos + delta);
    } else if (key === "i" || key === "o") {
      event.preventDefault();
      const other = mark ? (key === "i" ? mark.to : mark.from) : (key === "i" ? clips[shot].end : clips[shot].start);
      markRange(key === "i" ? pos : other, key === "i" ? other : pos);
    } else if (key === "escape" && mark) markRange(null);
  };
  document.addEventListener("keydown", keys, {signal});
  paint();

  return {
    seek,
    scrub,
    markRange,
    range: () => mark && {...mark},
    time: () => pos,
    snapping: () => prefs.snap,
    // The selection changed from outside the transport (the shot list, the
    // narrow-screen pager): the playhead goes to that shot's start.
    shot(i) {
      if (steering || i < 0 || i === shot) return;
      seek(clips[i].start, i);
    }
  };
}
