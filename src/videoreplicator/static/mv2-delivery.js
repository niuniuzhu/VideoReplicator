import {clock, esc, shotNumber} from "./ui.js";
import {apiResponse} from "./http.js";
import {state} from "./app.js";
import {cutName, holdPage} from "./mv2-forms.js";
// 成片 delivery column: how much of the song has footage, which shots are still
// missing (each links back to 拍摄), and the export. It owns the export settings, so
// the program monitor shows exactly what the export will contain. Junctions are
// checked in 拍摄, on its timeline.
export function takeOf(card, clip) {
  if (card?.dataset.hasVideo !== "true") return null;
  const history = card.querySelector("[data-history]");
  const takes = history?.takes;
  if (!takes?.size) return null;
  const id = takes.has(clip.selected_video) ? clip.selected_video : history.options[0]?.value;
  return takes.get(id) || null;
}

export function bestUpscale(take) {
  const jobs = (take.upscales || (take.upscale ? [take.upscale] : [])).filter(job => job.status === "succeeded");
  return jobs.sort((a, b) => Math.min(b.request.target_width, b.request.target_height) -
    Math.min(a.request.target_width, a.request.target_height))[0] || null;
}

// onProgress, if given, hears the download's share (0–1) once the server has the file ready.
// signal aborts the request and the download.
export async function postVideo(path, body, onProgress, signal) {
  const response = await apiResponse(path.replace(/^\/api/, ""), {method: "POST", notify: false, signal,
    headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
  const size = Number(response.headers.get("Content-Length"));
  if (!onProgress || !size || !response.body) return response.blob();
  const reader = response.body.getReader(), chunks = [];
  let received = 0;
  onProgress(0);
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(Math.min(1, received / size));
  }
  return new Blob(chunks, {type: response.headers.get("Content-Type") || "video/mp4"});
}

const span = clip => Math.max(0, clip.end - clip.start);
// Repaints run on every card mutation; unchanged markup is left alone so focus stays put.
const drawn = new WeakMap();
function draw(element, html) {
  if (drawn.get(element) === html) return;
  drawn.set(element, html);
  element.innerHTML = html;
}
const FILL = {still: "用参考图静帧", black: "用黑场", skip: "跳过"};

export function mountDelivery(desk, p, v, snapshot, {url}, signal, onChange = () => {}) {
  let clips = snapshot.clips, images = snapshot.images, exporting = false, list = [];
  const total = () => Math.max(p.song?.duration || 0, clips.at(-1)?.end || 0) || 1;
  const panel = document.createElement("aside");
  panel.className = "studio-delivery-panel";
  panel.setAttribute("aria-label", "交付");
  panel.innerHTML = `<section class="studio-progress" aria-labelledby="studio-progress-title">
      <h2 id="studio-progress-title">完成度<small data-coverage></small></h2>
      <p class="studio-count"><b data-ready></b><span data-of></span></p>
      <div class="studio-meter" role="img"><i></i></div>
      <div data-missing></div></section>
    <section class="studio-export" aria-labelledby="studio-export-title"><h2 id="studio-export-title">导出全片</h2>
      <label class="studio-export-field">画质<select data-export-quality><option value="upscale">优先超分</option><option value="original">全部原片</option></select></label>
      <fieldset class="studio-export-field" data-gap-field><legend>缺片处理</legend><div class="studio-seg">
        ${Object.entries({still: "参考图静帧", black: "黑场", skip: "跳过"}).map(([value, label]) =>
          `<label><input type="radio" name="mv2-export-gaps" value="${value}"><span>${label}</span></label>`).join("")}</div></fieldset>
      <p class="studio-export-summary" data-export-summary></p>
      <div class="studio-export-actions"><button type="button" class="primary" data-export-board><svg aria-hidden="true"><use href="#i-download"/></svg><span>合并导出全片</span></button>
        <button type="button" class="secondary" data-export-cancel hidden>取消</button></div>
      <p role="status" data-export-status></p></section>`;
  desk.append(panel);
  const quality = panel.querySelector("[data-export-quality]"), radios = [...panel.querySelectorAll("[name=mv2-export-gaps]")];
  const exportButton = panel.querySelector("[data-export-board]"), status = panel.querySelector("[data-export-status]");
  const cancelButton = panel.querySelector("[data-export-cancel]");
  let saved = {};
  try { saved = {quality: localStorage.getItem("mv2-export-quality"), gaps: localStorage.getItem("mv2-export-gaps")}; }
  catch { /* Defaults stay selected. */ }
  quality.value = saved.quality === "original" ? "original" : "upscale";
  (radios.find(radio => radio.value === saved.gaps) || radios[0]).checked = true;
  const gaps = () => radios.find(radio => radio.checked)?.value || "still";

  const cards = () => [...desk.querySelectorAll("#mv-output > article")];
  const read = () => { const all = cards(); list = clips.map((clip, i) => takeOf(all[i], clip)); };
  const media = take => (quality.value === "upscale" && bestUpscale(take)) || take;
  const imageOf = clip => (clip.image_overrides?.[clip.picture] || images[clip.picture - 1])?.url || "";
  const title = i => desk.querySelectorAll(".mv-directory nav button")[i]?.querySelector(".mv-shot-caption")?.textContent || "参考图 " + clips[i].picture;
  function stateOf(i) {
    const card = cards()[i];
    if (card && !card.querySelector("[data-recovery-toggle]")?.hidden) return ["interrupted", "已中断"];
    const state = card?.querySelector("[data-clip-status]")?.dataset.state;
    if (["running", "loading"].includes(state)) return ["running", "生成中"];
    if (state === "queued") return ["running", "排队中"];
    if (["failed", "error"].includes(state)) return ["failed", "生成失败"];
    return ["idle", "待生成"];
  }
  function paint() {
    read();
    const n = clips.length, ready = list.filter(Boolean).length, length = total();
    const missing = clips.flatMap((clip, i) => list[i] ? [] : [i]);
    const covered = clips.reduce((sum, clip, i) => sum + (list[i] ? span(clip) : 0), 0);
    panel.querySelector("[data-coverage]").textContent = "成片覆盖 " + clock(covered) + " / " + clock(length);
    panel.querySelector("[data-ready]").textContent = ready;
    panel.querySelector("[data-of]").textContent = "/ " + n + " 镜有成片";
    const meter = panel.querySelector(".studio-meter");
    meter.setAttribute("aria-label", "成片覆盖 " + covered.toFixed(1) + " / " + length.toFixed(1) + " 秒");
    // One segment per shot, as long as the shot: the meter reads like the reel under the monitor.
    // (Set through the style property: the page's CSP refuses inline style attributes.)
    if (meter.children.length !== n) meter.replaceChildren(...clips.map(() => document.createElement("i")));
    [...meter.children].forEach((segment, i) => {
      const state = list[i] ? "ready" : stateOf(i)[0];
      if (segment.dataset.state !== state) segment.dataset.state = state;
      segment.style.flexGrow = span(clips[i]).toFixed(2);
    });
    const mode = gaps();
    const fresh = !ready ? `<p class="studio-join-rest">${mode === "black" ? "还没有镜头拍出成片。现在导出，得到的是一整段黑场。"
      : mode === "skip" ? "还没有镜头拍出成片，跳过缺片时没有可导出的画面。" : "还没有镜头拍出成片。现在导出，得到的是一段按歌曲剪好的参考图动态分镜。"}</p>` : "";
    draw(panel.querySelector("[data-missing]"), fresh + (missing.length
      ? `<h3>待补 · ${missing.length} 镜</h3><ul class="studio-gaps">${missing.map(i => {
          const [state, label] = stateOf(i);
          return `<li data-state="${state}"><button type="button" class="studio-gap-row" data-seek="${clips[i].start}" title="从镜 ${shotNumber(i)} 播放 · ${span(clips[i]).toFixed(1)} 秒">
            <img alt="" src="${esc(imageOf(clips[i]))}"><b>${shotNumber(i)}</b><span>${esc(title(i))}</span><small>${label}</small></button>
            <a href="${esc(url("board/" + v + "/" + (i + 1)))}" aria-label="去拍摄镜 ${shotNumber(i)}">去拍摄<svg aria-hidden="true"><use href="#i-next"/></svg></a></li>`;
        }).join("")}</ul>`
      : `<p class="studio-allgood"><svg aria-hidden="true"><use href="#i-check"/></svg>${n} 镜都有成片，导出的全片不含代替画面。</p>`));

    // With every shot taken there is nothing to fill, so the choice steps aside (it is kept).
    panel.querySelector("[data-gap-field]").hidden = !missing.length;
    const skipped = mode === "skip" ? missing.reduce((sum, i) => sum + span(clips[i]), 0) : 0;
    panel.querySelector("[data-export-summary]").textContent = (missing.length
      ? missing.length + " 镜缺片" + FILL[mode] + "，预览窗里看到的就是导出效果" : n + " 镜都用成片") + " · 时长 " + clock(length - skipped);
    exportButton.disabled = exporting || (mode === "skip" && !ready);
    onChange();
  }

  async function exportBoard() {
    if (exporting) return;
    read();
    const mode = gaps();
    const items = clips.flatMap((clip, i) => {
      if (list[i]) return [{job: media(list[i]).id}];
      if (mode === "skip") return [];
      const duration = Math.max(0.1, span(clip));
      return [mode === "still" && imageOf(clip) ? {image: imageOf(clip), duration} : {duration}];
    });
    exporting = true;
    paint();
    const abort = new AbortController();
    cancelButton.hidden = false;
    cancelButton.onclick = () => abort.abort();
    const release = holdPage();
    const label = exportButton.querySelector("span");
    const started = Date.now();
    label.textContent = "正在合并 " + items.length + " 个镜头…";
    status.dataset.tone = "";
    status.textContent = "正在服务端合成视频，请稍候…";
    const tick = setInterval(() => {
      const sec = Math.floor((Date.now() - started) / 1000);
      label.textContent = `正在合并 ${items.length} 个镜头（${sec}s）…`;
    }, 1000);
    try {
      const blob = await postVideo("/api/videos/export-board", items, share => {
        clearInterval(tick);
        label.textContent = `正在下载成片 ${Math.round(share * 100)}%…`;
      }, abort.signal);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      // Named like the desk names the cut (第 s 稿 · 第 k 次切镜), without spaces.
      link.download = p.name + "_第" + p.boards[v - 1].script + "稿_" + cutName(p, v, null).replace(/ /g, "") + ".mp4";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      status.dataset.tone = "success";
      status.textContent = "已导出「" + link.download + "」· " + items.length + " 个镜头";
    } catch (error) {
      // A cancelled export only drops the download; the server may still finish its merge in the background.
      status.dataset.tone = abort.signal.aborted ? "" : "danger";
      status.textContent = abort.signal.aborted ? "已取消导出。" : "导出失败：" + error.message;
    } finally {
      clearInterval(tick);
      cancelButton.hidden = true;
      release();
      exporting = false;
      label.textContent = "合并导出全片";
      if (panel.isConnected) paint();
    }
  }

  const seek = seconds => document.dispatchEvent(new CustomEvent("studio-seek", {detail: {time: seconds}}));
  panel.addEventListener("change", () => {
    try {
      localStorage.setItem("mv2-export-quality", quality.value);
      localStorage.setItem("mv2-export-gaps", gaps());
    } catch { /* Preference is optional. */ }
    status.textContent = "";
    paint();
  }, {signal});
  panel.addEventListener("click", event => {
    const target = event.target.closest("[data-export-board],[data-seek]");
    if (!target) return;
    if (target.hasAttribute("data-export-board")) exportBoard();
    else seek(Number(target.dataset.seek));
  }, {signal});
  // Takes, their states and the chosen version change while the page is open.
  let pending = 0;
  const schedule = () => { clearTimeout(pending); pending = setTimeout(() => panel.isConnected && paint(), 60); };
  const observer = new MutationObserver(schedule);
  observer.observe(desk.querySelector("#mv-output"), {subtree: true, childList: true, attributes: true,
    attributeFilter: ["data-has-video", "data-state", "hidden"]});
  signal.addEventListener("abort", () => { observer.disconnect(); clearTimeout(pending); });
  paint();
  return {
    snapshot(next) { clips = next.clips; images = next.images; paint(); },
    takes: () => list, media, gaps, imageOf, title
  };
}
