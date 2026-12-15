import {shotNumber} from "./ui.js";
import {api} from "./http.js";
// 拍摄 · export the timeline selection as one video: exactly from..to, each shot cut to its
// part of the take the 成片 uses (设为成片, else the default), with the 成片 page's last
// export settings for quality and missing shots.
import {takeOf, bestUpscale, postVideo} from "./mv2-delivery.js";

const END = 0.04;
const stamp = t => String(Math.floor(t / 60)).padStart(2, "0") + "m" + String(Math.floor(t % 60)).padStart(2, "0") + "s";

export const shotsIn = (clips, {from, to}) => clips.flatMap((clip, i) => clip.end > from + END && clip.start < to - END ? [i] : []);

function settings() {
  try {
    return {quality: localStorage.getItem("mv2-export-quality") === "original" ? "original" : "upscale",
      gaps: ["still", "black", "skip"].includes(localStorage.getItem("mv2-export-gaps")) ? localStorage.getItem("mv2-export-gaps") : "still"};
  } catch { return {quality: "upscale", gaps: "still"}; }
}

export function rangeItems(desk, clips, images, range) {
  const {quality, gaps} = settings();
  const cards = [...desk.querySelectorAll("#mv-output > article")];
  const imageOf = clip => (clip.image_overrides?.[clip.picture] || images[clip.picture - 1])?.url || "";
  return shotsIn(clips, range).flatMap(i => {
    const clip = clips[i], a = Math.max(range.from, clip.start), b = Math.min(range.to, clip.end);
    const duration = Math.round((b - a) * 1000) / 1000, start = Math.round((a - clip.start) * 1000) / 1000;
    const take = takeOf(cards[i], clip);
    if (take) return [{job: ((quality === "upscale" && bestUpscale(take)) || take).id, start, duration}];
    if (gaps === "skip") return [];
    return [gaps === "still" && imageOf(clip) ? {image: imageOf(clip), duration} : {duration}];
  });
}

// Resolves to the downloaded file's name; throws with a message to show.
export async function exportRange(desk, {clips, images, name}, range, onProgress) {
  const items = rangeItems(desk, clips, images, range);
  if (!items.length) throw Error("选区里没有成片，缺片设置为跳过，没有可导出的画面");
  const shots = shotsIn(clips, range);
  const which = shots.length > 1 ? shotNumber(shots[0]) + "-" + shotNumber(shots.at(-1)) : shotNumber(shots[0]);
  const blob = await postVideo("/api/videos/export-board", items, onProgress);
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name + "_镜" + which + "_" + stamp(range.from) + "-" + stamp(range.to) + ".mp4";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  return link.download;
}
