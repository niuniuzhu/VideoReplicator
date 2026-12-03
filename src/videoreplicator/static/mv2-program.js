// 成片 program monitor: plays the whole cut against the song, exactly as it will
// export. Each shot shows its chosen take (upscaled when the export prefers it);
// a shot without footage shows the stand-in the export uses, or is skipped.
// The song is the clock: takes are muted and follow it, two video elements take
// turns so the next shot is already loaded at the cut.
const song = () => document.querySelector("#studio-track audio");
const stamp = seconds => {
  const s = Math.max(0, seconds || 0);
  return clock(s) + "." + Math.floor(s % 1 * 10);
};

export function mountProgram(desk, {clips, total, hasSong, initialShot, onShot}, delivery, signal) {
  const section = document.createElement("section");
  section.className = "studio-program";
  section.setAttribute("aria-label", "全片预览");
  section.innerHTML = `<div class="studio-program-frame" data-state="still">
      <img alt="" data-program-still hidden>
      <video data-follows-track muted playsinline preload="auto" hidden></video>
      <video data-follows-track muted playsinline preload="auto" hidden></video>
      <span class="studio-program-standin" hidden><svg aria-hidden="true"><use href="#i-image"/></svg><span></span></span>
      <span class="studio-program-slate"><b></b><span></span></span>
      <span class="studio-program-tc"></span></div>
    <div class="studio-program-bar" role="group" aria-label="全片播放">
      <button type="button" class="icon-button" data-program-step="-1" aria-label="上一镜开头（[）" title="上一镜 ["><svg aria-hidden="true"><use href="#i-prev"/></svg></button>
      <button type="button" class="icon-button studio-program-play" data-program-play aria-label="播放全片"${hasSong ? "" : " disabled"}><svg aria-hidden="true"><use href="#i-play"/></svg></button>
      <button type="button" class="icon-button" data-program-step="1" aria-label="下一镜开头（]）" title="下一镜 ]"><svg aria-hidden="true"><use href="#i-next"/></svg></button>
      <span class="studio-program-time"><span data-program-now></span> / ${stamp(total)}</span>
      <span class="studio-program-shot" data-program-shot></span>
      <span class="studio-program-spacer"></span>
      <button type="button" class="text-button" data-program-seek="0">从头看</button>
      <button type="button" class="text-button" data-program-gap hidden></button></div>`;
  desk.querySelector("#mv-output").before(section);
  const frame = section.querySelector(".studio-program-frame"), still = frame.querySelector("img");
  const videos = [...frame.querySelectorAll("video")], standin = frame.querySelector(".studio-program-standin");
  let shown = -1, active = null, raf = 0, last = 0;

  const shotAt = t => {
    let i = 0;
    while (i < clips.length - 1 && t >= clips[i + 1].start) i++;
    return i;
  };
  const urlOf = take => "/api/jobs/" + encodeURIComponent(delivery.media(take).id) + "/video?preview=true";
  const now = () => song()?.currentTime || 0;
  const playing = () => hasSong && !song()?.paused;
  function versionOf(i, take) {
    const select = desk.querySelectorAll("#mv-output > article")[i]?.querySelector("[data-history]");
    const index = [...(select?.options || [])].findIndex(option => option.value === take.id);
    return (index < 0 ? "" : "V" + (select.length - index)) + (delivery.media(take) !== take ? " · 超分" : "");
  }
  function quiet(video) {
    if (!video.paused) video.pause();
    video.hidden = true;
  }

  function show(t) {
    last = t;
    const i = shotAt(t), clip = clips[i], list = delivery.takes(), take = list[i], mode = delivery.gaps();
    if (i !== shown) { shown = i; onShot(i); }
    const live = playing();
    if (!take && mode === "skip" && live) {
      // The export leaves this shot out, so playback jumps to the next shot with footage.
      const next = list.findIndex((item, k) => k > i && item);
      if (next < 0) song().pause(); else song().currentTime = clips[next].start;
    }
    frame.dataset.state = take ? "footage" : mode;
    if (take) {
      const url = urlOf(take);
      const target = videos.find(video => video.getAttribute("src") === url) || videos.find(video => video !== active) || videos[0];
      if (target.getAttribute("src") !== url) target.src = url;
      if (active !== target) { if (active) quiet(active); active = target; }
      target.hidden = false;
      const local = t - clip.start, end = Number.isFinite(target.duration) ? target.duration : Infinity;
      if (target.readyState >= 1 && Math.abs(target.currentTime - Math.min(local, end)) > 0.3) target.currentTime = Math.min(local, end);
      if (live && target.paused && local < end - 0.05) target.play().catch(() => {});
      if (!live && !target.paused) target.pause();
    } else if (active) { quiet(active); active = null; }
    // Load the next shot's take into the other element before the cut.
    const upcoming = list[i + 1];
    if (upcoming) {
      const spare = videos.find(video => video !== active), url = urlOf(upcoming);
      if (spare.getAttribute("src") !== url) { spare.src = url; spare.preload = "auto"; }
    }
    still.hidden = take || mode !== "still";
    const image = delivery.imageOf(clip);
    if (!still.hidden && image && still.getAttribute("src") !== image) still.src = image;
    still.alt = "镜 " + shotNumber(i) + (take ? " 成片" : " 参考图静帧");
    standin.hidden = !!take;
    if (!take) {
      standin.querySelector("use").setAttribute("href", mode === "still" ? "#i-image" : mode === "black" ? "#i-film" : "#i-next");
      standin.lastElementChild.textContent = mode === "still" ? "缺片 · 导出时用参考图静帧代替"
        : mode === "black" ? "缺片 · 导出时这 " + (clip.end - clip.start).toFixed(1) + " 秒是黑场"
        : "缺片 · 导出时跳过这一镜，全片短 " + (clip.end - clip.start).toFixed(1) + " 秒";
    }
    const slate = frame.querySelector(".studio-program-slate");
    slate.firstElementChild.textContent = "镜 " + shotNumber(i);
    slate.lastElementChild.textContent = delivery.title(i) + (take ? " · " + versionOf(i, take) : "");
    frame.querySelector(".studio-program-tc").textContent = stamp(t);
    section.querySelector("[data-program-now]").textContent = stamp(t);
    section.querySelector("[data-program-shot]").textContent = "镜 " + shotNumber(i) + " / " + shotNumber(clips.length - 1);
    const play = section.querySelector("[data-program-play]");
    play.querySelector("use").setAttribute("href", live ? "#i-pause" : "#i-play");
    play.setAttribute("aria-label", live ? "暂停" : "播放全片");
    section.querySelector("[data-program-step='-1']").disabled = i === 0 && t - clip.start < 1;
    section.querySelector("[data-program-step='1']").disabled = i === clips.length - 1;
    // 下一处缺片 only helps while some shots have footage and some do not.
    const gap = section.querySelector("[data-program-gap]");
    const ready = list.filter(Boolean).length;
    const nextGap = clips.findIndex((item, k) => !list[k] && item.start > t + 0.05);
    const gapShot = nextGap >= 0 ? nextGap : list.findIndex(item => !item);
    gap.hidden = !ready || ready === clips.length || gapShot < 0;
    if (!gap.hidden) {
      gap.textContent = "下一处缺片 · 镜 " + shotNumber(gapShot) + " ›";
      gap.dataset.programSeek = clips[gapShot].start;
    }
  }

  function loop() {
    raf = 0;
    if (!section.isConnected) return;
    show(now());
    if (playing()) raf = requestAnimationFrame(loop);
  }
  const wake = () => { if (!raf) raf = requestAnimationFrame(loop); };
  const seek = seconds => {
    const audio = song();
    if (!audio) return;
    audio.currentTime = Math.min(Math.max(0, seconds), total);
    show(audio.currentTime);
  };

  section.addEventListener("click", event => {
    const button = event.target.closest("[data-program-play],[data-program-step],[data-program-seek]");
    if (!button) return;
    if (button.hasAttribute("data-program-play")) {
      const audio = song();
      if (!audio) return;
      if (!audio.paused) { audio.pause(); return; }
      if (audio.currentTime >= total - 0.1) audio.currentTime = 0;
      audio.play().catch(() => {});
    } else if (button.dataset.programStep) {
      const i = shotAt(last), step = Number(button.dataset.programStep);
      seek(step < 0 && last - clips[i].start >= 1 ? clips[i].start : clips[Math.min(Math.max(i + step, 0), clips.length - 1)].start);
    } else seek(Number(button.dataset.programSeek));
  }, {signal});
  document.addEventListener("studio-track-time", event => { show(event.detail.time); if (playing()) wake(); }, {signal});
  const audio = song();
  for (const name of ["play", "pause", "seeked"]) audio?.addEventListener(name, () => { show(now()); wake(); }, {signal});
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !["[", "]"].includes(event.key)) return;
    if (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable=true],dialog") || desk.closest("[hidden]")) return;
    event.preventDefault();
    section.querySelector(`[data-program-step="${event.key === "[" ? -1 : 1}"]`).click();
  }, {signal});
  signal.addEventListener("abort", () => {
    cancelAnimationFrame(raf);
    for (const video of videos) { video.pause(); video.removeAttribute("src"); video.load(); }
  });
  // A link to a shot opens the cut at that shot unless the song is already inside it.
  const start = clips[initialShot];
  if (start && audio && !(audio.currentTime >= start.start && audio.currentTime < start.end)) audio.currentTime = start.start;
  show(now());
  return {
    refresh: () => show(now()),
    snapshot(next) { clips = next.clips; show(now()); }
  };
}
