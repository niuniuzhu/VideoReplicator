// Per-shot transport under the shooting stage: previous / next shot, play the
// shot (its rendered take, or the song span while no take exists), the
// position inside the shot, and looping. "[" and "]" step between shots.
const song = () => document.querySelector("#studio-track audio");
const stamp = seconds => {
  const s = Math.max(0, seconds || 0);
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + (s % 60).toFixed(1).padStart(4, "0");
};

export function mountShotTransport(desk, clips, signal) {
  let shot = 0, loop = false, songShot = -1;
  const rows = () => desk.querySelectorAll(".mv-directory nav button");
  const cards = () => desk.querySelectorAll("#mv-output > article");
  const video = i => cards()[i]?.dataset.hasVideo === "true" ? cards()[i].querySelector(".mv-desk-player video") : null;

  cards().forEach((card, i) => {
    const clip = clips[i], stage = card.querySelector(".studio-stage");
    if (!clip || !stage || stage.querySelector(".studio-shotbar")) return;
    const bar = document.createElement("div");
    bar.className = "studio-shotbar";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "镜 " + (i + 1) + " 播放");
    bar.innerHTML = `<button type="button" class="icon-button" data-shot-step="-1" aria-label="上一镜（[）" title="上一镜 [" ${i ? "" : "disabled"}><svg aria-hidden="true"><use href="#i-prev"/></svg></button>
      <button type="button" class="icon-button studio-shotbar-play" data-shot-play aria-label="播放本镜"><svg aria-hidden="true"><use href="#i-play"/></svg></button>
      <button type="button" class="icon-button" data-shot-step="1" aria-label="下一镜（]）" title="下一镜 ]" ${i < clips.length - 1 ? "" : "disabled"}><svg aria-hidden="true"><use href="#i-next"/></svg></button>
      <span class="studio-shotbar-time"><span data-shot-clock>${stamp(clip.start)}</span> / ${stamp(clip.end)}</span>
      <span class="studio-shotbar-inner">镜内 <span data-shot-inner>0.0</span> / ${(clip.end - clip.start).toFixed(1)} 秒</span>
      <span class="studio-shotbar-source" data-shot-source></span>
      <button type="button" class="secondary studio-shotbar-loop" data-shot-loop aria-pressed="false"><svg aria-hidden="true"><use href="#i-refresh"/></svg>循环本镜</button>`;
    (stage.querySelector(".clip-output-row") || stage.lastElementChild).after(bar);
  });

  function paint(time, playing) {
    const clip = clips[shot], bar = cards()[shot]?.querySelector(".studio-shotbar");
    if (!clip || !bar) return;
    const take = video(shot);
    const inner = take ? take.currentTime : Math.min(Math.max(time - clip.start, 0), clip.end - clip.start);
    bar.querySelector("[data-shot-inner]").textContent = inner.toFixed(1);
    bar.querySelector("[data-shot-clock]").textContent = stamp(clip.start + inner);
    bar.querySelector("[data-shot-source]").textContent = take ? "成片" : "原曲";
    const play = bar.querySelector("[data-shot-play]");
    play.querySelector("use").setAttribute("href", playing ? "#i-pause" : "#i-play");
    play.setAttribute("aria-label", playing ? "暂停" : "播放本镜");
    for (const button of desk.querySelectorAll("[data-shot-loop]")) button.setAttribute("aria-pressed", String(loop));
  }
  const songPlaying = () => songShot === shot && !song()?.paused;
  const refresh = () => {
    const take = video(shot);
    paint(song()?.currentTime || 0, take ? !take.paused : songPlaying());
  };

  function step(delta) {
    const target = rows()[shot + delta];
    if (!target) return;
    target.click();
    target.focus({preventScroll: true});
  }
  function toggle() {
    const clip = clips[shot], take = video(shot), audio = song();
    if (take) {
      take.loop = loop;
      if (take.paused) take.play().catch(() => {}); else take.pause();
      return;
    }
    if (!audio) return;
    if (songPlaying()) { audio.pause(); return; }
    const resume = audio.currentTime >= clip.start && audio.currentTime < clip.end - 0.1;
    songShot = shot;
    document.dispatchEvent(new CustomEvent("studio-seek", {detail: {time: resume ? audio.currentTime : clip.start, play: true}}));
  }

  desk.addEventListener("click", event => {
    const button = event.target.closest("[data-shot-step],[data-shot-play],[data-shot-loop]");
    if (!button || !desk.contains(button)) return;
    if (button.dataset.shotStep) step(Number(button.dataset.shotStep));
    else if (button.hasAttribute("data-shot-play")) toggle();
    else {
      loop = !loop;
      const take = video(shot);
      if (take) take.loop = loop;
      refresh();
    }
  }, {signal});
  // Song playback started from the bar stops (or loops) at the shot's end.
  const follow = event => {
    const time = event.detail.time, clip = clips[songShot];
    if (clip && !song()?.paused) {
      if (time >= clip.end - 0.05) {
        if (loop && songShot === shot) document.dispatchEvent(new CustomEvent("studio-seek", {detail: {time: clip.start, play: true}}));
        else { song().pause(); songShot = -1; }
      } else if (time < clip.start - 0.3) songShot = -1;
    }
    if (!video(shot)) paint(time, songPlaying());
  };
  document.addEventListener("studio-track-time", follow, {signal});
  for (const name of ["play", "pause", "timeupdate", "seeked"]) desk.addEventListener(name, event => {
    if (event.target === video(shot)) refresh();
  }, {capture: true, signal});
  const keys = event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !["[", "]"].includes(event.key)) return;
    if (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable=true],dialog") || desk.closest("[hidden]")) return;
    event.preventDefault();
    step(event.key === "[" ? -1 : 1);
  };
  document.addEventListener("keydown", keys, {signal});
  refresh();

  return {
    shot(i) {
      if (i === shot) return;
      const previous = video(shot);
      previous?.pause();
      if (songShot === shot && !song()?.paused) song().pause();
      shot = i;
      const take = video(shot);
      if (take) take.loop = loop;
      refresh();
    }
  };
}
