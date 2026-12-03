// Song waveform for the director desk: decoded once per audio URL in the
// browser, drawn as an SVG, clickable to seek and driven by the project transport.
const peakCache = new Map();
export const BARS = 480;
const TICK_STEPS = [15, 30, 60, 120, 300];
const MIN_TICK_GAP = 56; // px between time labels; one "00:00" label is about 33 px wide.

export async function readPeaks(src) {
  if (!peakCache.has(src)) {
    peakCache.set(src, (async () => {
      const response = await fetch(src);
      if (!response.ok) throw Error("无法读取歌曲");
      const decoder = new OfflineAudioContext(1, 1, 44100);
      const audio = await decoder.decodeAudioData(await response.arrayBuffer());
      const channels = Array.from({length: audio.numberOfChannels}, (_, i) => audio.getChannelData(i));
      const step = Math.max(1, Math.floor(audio.length / BARS));
      const peaks = [];
      for (let bar = 0; bar < BARS; bar++) {
        let peak = 0;
        const end = Math.min(audio.length, (bar + 1) * step);
        for (let i = bar * step; i < end; i += 16)
          for (const data of channels) peak = Math.max(peak, Math.abs(data[i]));
        peaks.push(peak);
      }
      const max = Math.max(...peaks, 1e-6);
      return peaks.map(value => value / max);
    })().catch(error => { peakCache.delete(src); throw error; }));
  }
  return peakCache.get(src);
}

export function peakPath(peaks) {
  return peaks.map((v, i) => { const h = Math.max(2, v * 92); return `M${i + .5} ${(50 - h / 2).toFixed(1)}V${(50 + h / 2).toFixed(1)}`; }).join("");
}

export function mountWave(container, src, duration, seek) {
  container.innerHTML = `<div class="studio-wave-sections"></div>
    <svg class="studio-wave-svg" viewBox="0 0 ${BARS} 100" preserveAspectRatio="none" aria-hidden="true"><defs><clipPath id="wave-played"><rect data-played width="0" height="100"/></clipPath></defs><path data-base/><path data-played-path clip-path="url(#wave-played)"/></svg>
    <div class="studio-wave-axis" aria-hidden="true"></div><span class="studio-wave-head" aria-hidden="true"></span>
    <p class="studio-wave-status muted" role="status">正在绘制波形…</p>`;
  container.setAttribute("role", "slider");
  container.setAttribute("aria-label", "歌曲波形，点击定位");
  container.setAttribute("aria-valuemin", "0");
  container.setAttribute("aria-valuemax", String(Math.round(duration || 0)));
  container.tabIndex = 0;
  const axis = container.querySelector(".studio-wave-axis");
  let drawnTick = 0;
  // Positions go through CSSOM: the page's content security policy blocks style attributes.
  function drawAxis(width) {
    // Widen the usual 15 s / 30 s spacing only when labels would sit closer than MIN_TICK_GAP.
    const tick = TICK_STEPS.find(step => step >= (duration > 120 ? 30 : 15) && step / duration * width >= MIN_TICK_GAP)
      ?? TICK_STEPS.at(-1);
    if (!duration || tick === drawnTick) return;
    drawnTick = tick;
    axis.replaceChildren();
    for (let t = 0; t <= duration; t += tick) {
      const label = document.createElement("span");
      label.textContent = clock(t);
      label.style.left = t / duration * 100 + "%";
      // A label too close to the end is right-aligned so it stays inside the waveform.
      if (t > 0 && (duration - t) / duration * width < MIN_TICK_GAP / 2) label.className = "is-end";
      axis.append(label);
    }
  }
  const resize = new ResizeObserver(([entry]) => {
    if (!container.isConnected) { resize.disconnect(); return; }
    if (entry.contentRect.width) drawAxis(entry.contentRect.width);
  });
  resize.observe(container);
  const head = container.querySelector(".studio-wave-head");
  const played = container.querySelector("[data-played]");
  let current = 0;

  readPeaks(src).then(peaks => {
    if (!container.isConnected) return;
    const d = peakPath(peaks);
    container.querySelector("[data-base]").setAttribute("d", d);
    container.querySelector("[data-played-path]").setAttribute("d", d);
    container.querySelector(".studio-wave-status").remove();
  }).catch(() => {
    const status = container.querySelector(".studio-wave-status");
    if (status) status.textContent = "无法绘制波形，仍可使用上方播放器试听。";
  });

  const seekTo = seconds => seek(Math.min(duration, Math.max(0, seconds)));
  container.addEventListener("click", event => {
    if (event.target.closest("button")) return;
    const rect = container.getBoundingClientRect();
    seekTo((event.clientX - rect.left) / rect.width * duration);
  });
  container.addEventListener("keydown", event => {
    const delta = {ArrowLeft: -5, ArrowRight: 5}[event.key];
    if (delta === undefined) return;
    event.preventDefault();
    seekTo(current + delta);
  });
  return {
    setTime(seconds) {
      current = seconds;
      const ratio = duration ? Math.min(1, seconds / duration) : 0;
      head.style.left = ratio * 100 + "%";
      played.setAttribute("width", String(ratio * BARS));
      container.setAttribute("aria-valuenow", String(Math.round(seconds)));
      container.setAttribute("aria-valuetext", clock(seconds));
    },
    setSections(sections) {
      container.querySelector(".studio-wave-sections").replaceChildren(...sections.map(({start, end, title}, i) => {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.time = start;
        button.className = i % 2 ? "alt" : "";
        const range = clock(start) + "–" + clock(end);
        button.title = title ? range + " · " + title + "，点击从这里播放" : "从 " + clock(start) + " 播放";
        button.setAttribute("aria-label", "段落 " + shotNumber(i) + " · " + range + (title ? " · " + title : ""));
        // A section too narrow for its label shows only its number, matching the rows below.
        const number = document.createElement("span");
        number.className = "studio-wave-n";
        number.textContent = shotNumber(i);
        const label = document.createElement("span");
        label.className = "studio-wave-label";
        label.textContent = title || range;
        button.append(number, label);
        button.style.left = start / duration * 100 + "%";
        button.style.width = (end - start) / duration * 100 + "%";
        return button;
      }));
    },
  };
}
