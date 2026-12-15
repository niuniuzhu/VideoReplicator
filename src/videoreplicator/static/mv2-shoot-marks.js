import {$, time} from "./ui.js";
import {state} from "./app.js";
// 拍摄 · what the timeline and the inspector say about each shot's take, beyond its status:
// - fit: the previewed take is shorter than the shot (its last frame holds) or longer
//   (its end is cut), as the export does;
// - stale: the prompt changed after the take 成片 uses was generated, so 成片 still shows
//   the old prompt until the shot is generated again.
import {effectivePrompt} from "./mv-editor.js";

const TOLERANCE = 0.15;
const words = text => String(text || "").replace(/\s+/g, " ").trim();
const lengthOf = take => {
  const meta = take?.request?.remote_metadata;
  const seconds = meta?.video?.duration_seconds ?? meta?.effective_params?.duration;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
};
const versionOf = (select, id) => {
  const index = [...select.options].findIndex(option => option.value === id);
  return index < 0 ? "" : "V" + (select.length - index);
};

export function mountShotMarks(desk, clips, signal) {
  const cards = [...desk.querySelectorAll("#mv-output > article")];
  const rows = () => desk.querySelectorAll(".mv-directory nav button");

  function read(i) {
    const card = cards[i], select = card?.querySelector("[data-history]"), clip = clips[i];
    if (!select || !clip || !select.options.length) return {};
    const span = clip.end - clip.start;
    const shown = select.takes?.get(select.value);
    const length = lengthOf(shown);
    const fit = length == null ? null : span - length > TOLERANCE ? "short" : length - span > TOLERANCE ? "long" : null;
    const usedOption = [...select.options].find(option => option.hasAttribute("data-adopted")) || select.options[0];
    const used = usedOption && (select.videoRequests?.get(usedOption.value) || select.takes?.get(usedOption.value)?.request);
    const before = used?.clip_inputs?.prompt;
    const stale = before != null && words(before) !== words(effectivePrompt(clip));
    return {span, length, fit, shown: versionOf(select, select.value), used: usedOption ? versionOf(select, usedOption.value) : "", stale};
  }

  function paint() {
    const list = rows();
    cards.forEach((card, i) => {
      const row = list[i], state = read(i);
      if (!row) return;
      let fit = row.querySelector(":scope > .studio-tl-fit");
      if (!state.fit) fit?.remove();
      else {
        if (!fit) { fit = document.createElement("span"); fit.className = "studio-tl-fit"; row.append(fit); }
        const gap = Math.abs(state.span - state.length).toFixed(1);
        fit.dataset.fit = state.fit;
        fit.title = state.fit === "short" ? `成片 ${state.length.toFixed(1)} 秒，比本镜短 ${gap} 秒：最后 ${gap} 秒定格`
          : `成片 ${state.length.toFixed(1)} 秒，比本镜长 ${gap} 秒：结尾 ${gap} 秒会被裁掉`;
        // Positions go through CSSOM: the page's policy blocks inline style attributes.
        const width = state.fit === "short" ? (state.span - state.length) / state.span * 100 : 0;
        fit.style.width = state.fit === "short" ? Math.min(100, width).toFixed(1) + "%" : "";
      }
      let stale = row.querySelector(":scope > .studio-tl-stale");
      if (!state.stale) stale?.remove();
      else if (!stale) {
        stale = document.createElement("i");
        stale.className = "studio-tl-stale";
        stale.textContent = "改";
        stale.title = "提示词已改，成片还是旧提示词";
        row.append(stale);
      }
      // The same facts in the inspector, under the shot's time.
      const heading = card.querySelector(".clip-heading");
      if (!heading) return;
      const notes = [];
      if (state.fit === "short") notes.push(`<p data-kind="fit">成片 ${state.shown} 长 ${state.length.toFixed(1)} 秒，本镜 ${state.span.toFixed(1)} 秒：最后 ${(state.span - state.length).toFixed(1)} 秒定格在末帧。</p>`);
      if (state.fit === "long") notes.push(`<p data-kind="fit">成片 ${state.shown} 长 ${state.length.toFixed(1)} 秒，本镜 ${state.span.toFixed(1)} 秒：结尾 ${(state.length - state.span).toFixed(1)} 秒在成片和导出里被裁掉。</p>`);
      if (state.stale) notes.push(`<p data-kind="stale">提示词改过了，成片用的 ${state.used} 还是旧提示词。重新生成后成片才会用上新提示词。</p>`);
      let box = heading.querySelector(":scope > .studio-shot-notes");
      const html = notes.join("");
      if (!html) { box?.remove(); return; }
      if (!box) { box = document.createElement("div"); box.className = "studio-shot-notes"; heading.append(box); }
      if (box.innerHTML !== html) box.innerHTML = html;
    });
  }

  let queued = false;
  const schedule = () => { if (queued) return; queued = true; queueMicrotask(() => { queued = false; if (desk.isConnected) paint(); }); };
  // Takes arriving, 选用, switching the previewed take, and saving a prompt all change the marks.
  const observer = new MutationObserver(schedule);
  for (const card of cards) {
    const select = card.querySelector("[data-history]");
    if (select) observer.observe(select, {childList: true, subtree: true, attributes: true, attributeFilter: ["data-adopted"]});
    observer.observe(card, {attributes: true, attributeFilter: ["data-has-video"]});
    for (const prompt of card.querySelectorAll(".studio-inline-prompt, [id^=mv-read-] pre"))
      observer.observe(prompt, {childList: true, characterData: true, subtree: true});
  }
  desk.addEventListener("change", event => { if (event.target.matches?.("[data-history]")) schedule(); }, {signal});
  signal.addEventListener("abort", () => {
    observer.disconnect();
    desk.querySelectorAll(".studio-tl-fit, .studio-tl-stale, .studio-shot-notes").forEach(element => element.remove());
  });
  paint();
  return {refresh: schedule};
}
