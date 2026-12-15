import {$, clock, shotNumber, time} from "./ui.js";
// The timeline's audio lane, read as music: the song analysis's sections as bands (the listening
// notes' own "00:14–00:29｜…" sections before there is an analysis) and the listening notes'
// accents ("约 00:26｜…") as markers behind the waveform,
// and detected beats as ticks along its foot. snap(t) pulls a time to the nearest of these,
// a lyric line's edge or a cut between shots, within a few pixels; the caller skips it while Alt is held.
import {readBeats} from "./mv2-wave.js";

const SNAP_PX = 7;
// Distance × weight picks the landmark. Lyric edges are aligned to the vocal, so they pull hardest;
// the listening notes give whole seconds ("约 00:08"), so they pull only a little more than a beat.
// A cut between shots pulls hardest of all: a selection usually starts or ends on one.
const WEIGHT = [0.9, 0.7, 1, 0.5];
const seconds = (m, s) => Number(m) * 60 + Number(s);

// "1:05" or "0:02.52" → seconds.
export const clockSeconds = text => {
  const [, m = 0, s] = String(text).match(/(?:(\d+):)?(\d+(?:\.\d+)?)/) || [];
  return s === undefined ? NaN : seconds(m, s);
};

// The project's song analysis ({sections:[{time_range, part, summary}]}) as timed sections.
export function songSections(song) {
  return (song?.sections || []).map(s => {
    const [from, to] = s.time_range.split(/\s*[–—−-]\s*/);
    return {start: clockSeconds(from), end: clockSeconds(to), label: s.part, note: s.summary};
  });
}

export function parseListening(text) {
  const sections = [], accents = [];
  for (const line of String(text || "").split(/\n/)) {
    let match = line.match(/^\s*(\d+):(\d+(?:\.\d+)?)\s*[–—-]\s*(\d+):(\d+(?:\.\d+)?)\s*[｜|]\s*(.+)$/);
    if (match) {
      const note = match[5].trim();
      sections.push({start: seconds(match[1], match[2]), end: seconds(match[3], match[4]), note,
        label: note.split(/[，,。；;]/)[0].slice(0, 16)});
      continue;
    }
    match = line.match(/^\s*约?\s*(\d+):(\d+(?:\.\d+)?)\s*[｜|]\s*(.+)$/);
    if (match) accents.push({time: seconds(match[1], match[2]), note: match[3].trim()});
  }
  return {sections, accents};
}

export function mountMusic(desk, {songUrl, listening, song, lyrics = [], cuts = [], total}, signal) {
  const tracks = desk.querySelector(".mv-directory .studio-tl-tracks"), lane = tracks?.querySelector(".studio-tl-wave");
  if (!lane || !total) return {snap: () => null};
  const heard = parseListening(listening), accents = heard.accents;
  const sections = song?.sections?.length ? songSections(song) : heard.sections;
  const percent = t => Math.min(100, Math.max(0, t / total * 100)).toFixed(3) + "%";
  const layer = document.createElement("div");
  layer.className = "studio-tl-music";
  layer.setAttribute("aria-hidden", "true");
  sections.forEach((section, i) => {
    const band = document.createElement("span");
    band.className = "studio-tl-section";
    if (i % 2) band.dataset.alt = "";
    band.style.left = percent(section.start);
    band.style.width = percent(section.end - section.start);
    band.title = `${clock(section.start)}–${clock(section.end)} · ${section.note}`;
    band.textContent = section.label;
    layer.append(band);
  });
  for (const accent of accents) {
    const mark = document.createElement("i");
    mark.className = "studio-tl-accent";
    mark.style.left = percent(accent.time);
    mark.title = `约 ${clock(accent.time)} · ${accent.note}`;
    layer.append(mark);
  }
  const ticks = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  ticks.classList.add("studio-tl-beats");
  ticks.setAttribute("viewBox", `0 0 ${total} 10`);
  ticks.setAttribute("preserveAspectRatio", "none");
  layer.append(ticks);
  lane.prepend(layer);

  let beats = [];
  if (songUrl) readBeats(songUrl).then(times => {
    if (!layer.isConnected) return;
    beats = times;
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", times.map(t => `M${t.toFixed(3)} 0V10`).join(""));
    path.setAttribute("vector-effect", "non-scaling-stroke");
    ticks.append(path);
    ticks.dataset.bpm = times.length > 2 ? Math.round(60 * (times.length - 1) / (times.at(-1) - times[0])) : "";
  }).catch(() => {});
  signal.addEventListener("abort", () => layer.remove());

  // The nearest landmark wins, after weighting.
  function snap(t, cutsOnly = false) {
    const radius = SNAP_PX / Math.max(1, tracks.getBoundingClientRect().width) * total;
    const candidates = [
      ...sections.flatMap(section => [{time: section.start, label: "段落起点", rank: 0}]),
      ...accents.map(accent => ({time: accent.time, label: "重音", rank: 0})),
      ...lyrics.flatMap(line => [{time: line.start, label: "歌词起点", rank: 1}, {time: line.end, label: "歌词结尾", rank: 1}]),
      ...beats.map(time => ({time, label: "节拍", rank: 2})),
      ...cuts.map((time, i) => ({time, label: "镜 " + shotNumber(i) + "/" + shotNumber(i + 1) + " 分界", rank: 3})),
    ].filter(c => Number.isFinite(c.time) && Math.abs(c.time - t) <= radius && (!cutsOnly || c.rank === 3));
    if (!candidates.length) return null;
    const cost = c => Math.abs(c.time - t) * WEIGHT[c.rank];
    candidates.sort((a, b) => cost(a) - cost(b));
    const hit = candidates[0];
    return {time: Math.round(hit.time * 100) / 100, label: hit.label};
  }
  return {snap};
}
