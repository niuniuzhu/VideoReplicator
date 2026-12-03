// 拍摄 versions strip under each shot's viewer. Every take is a tile: clicking one
// previews it in the viewer, the tile marked 成片用 is the one 成片 and the export
// use (the adopted take, or the latest while none is adopted), and a take being
// generated shows as a pending tile. 选用, upscale and the take's details sit on
// the strip's header line. The shot's [data-history] select stays the source of
// truth; the strip only draws it and writes the preview choice back to it.
function upscaleLabel(take) {
  const jobs = take?.upscales || (take?.upscale ? [take.upscale] : []);
  if (jobs.some(job => job.status === "succeeded")) return "超分";
  if (jobs.some(job => ["running", "queued"].includes(job.status))) return "超分中";
  return "";
}

export function mountTakeStrips(desk, {recordId, clips, images}, signal) {
  const strips = [];
  desk.querySelectorAll("#mv-output > article").forEach((card, i) => {
    const stage = card.querySelector(".studio-stage"), select = card.querySelector("[data-history]");
    if (!stage || !select || stage.querySelector(".studio-takes")) return;
    const strip = document.createElement("div");
    strip.className = "studio-takes";
    strip.innerHTML = `<div class="studio-takes-head"><h4>版本</h4><small data-takes-note></small></div>
      <div class="studio-takes-actions"></div>
      <div class="studio-take-list" role="radiogroup" aria-label="镜 ${shotNumber(i)} 的版本"></div>
      <p class="studio-takes-empty" hidden></p>`;
    const actions = strip.querySelector(".studio-takes-actions");
    const old = card.querySelector("[data-old-images]");
    if (old) strip.querySelector(".studio-takes-head").append(old);
    for (const part of [card.querySelector("[data-adopt]"), card.querySelector(".mv-history-actions"), card.querySelector(".mv-result-info")])
      if (part) actions.append(part);
    (stage.querySelector(".clip-output-row") || stage.lastElementChild).after(strip);
    const list = strip.querySelector(".studio-take-list"), empty = strip.querySelector(".studio-takes-empty");
    const reference = () => { const clip = clips[i]; return (clip.image_overrides?.[clip.picture] || images[clip.picture - 1])?.url || ""; };

    function paint() {
      const options = [...select.options], status = card.querySelector("[data-clip-status]");
      const state = status?.dataset.state;
      const pending = ["running", "queued", "loading"].includes(state);
      const adopted = options.find(option => option.hasAttribute("data-adopted"));
      const used = adopted || options[0];
      const tiles = options.map((option, k) => {
        const version = "V" + (options.length - k), take = select.takes?.get(option.value);
        const notes = [option === used ? (adopted ? "成片用这版" : "成片用 · 默认") : k === 0 ? "最新" : "", upscaleLabel(take)].filter(Boolean);
        return `<button type="button" class="studio-take${option === used ? " is-used" : ""}" role="radio" aria-checked="${option.value === select.value}"
          data-take="${esc(option.value)}" title="预览 ${version}"><img alt="" loading="lazy" decoding="async"
          src="/api/mv/records/${encodeURIComponent(recordId)}/frame-sources/${encodeURIComponent(option.value)}/first_frame?thumbnail=true">
          <b>${version}</b><small>${notes.join(" · ") || "&nbsp;"}</small></button>`;
      });
      if (pending) tiles.unshift(`<span class="studio-take is-pending"><span class="studio-take-spin" aria-hidden="true"></span>
        <b>V${options.length + 1}</b><small>${state === "queued" || status?.dataset.queued === "true" ? "排队中" : "生成中"}</small></span>`);
      const html = tiles.join("");
      if (list.dataset.html !== html) {
        list.dataset.html = html;
        list.innerHTML = html;
        for (const image of list.querySelectorAll("img")) image.onerror = () => {
          const fallback = reference();
          if (fallback && image.getAttribute("src") !== fallback) image.src = fallback;
        };
      }
      list.hidden = !tiles.length;
      const failed = ["failed", "error"].includes(state);
      empty.hidden = tiles.length > 0;
      empty.classList.toggle("is-failed", failed);
      empty.textContent = failed ? "上次生成失败" + (status.textContent.trim() ? "：" + status.textContent.trim() : "") + "。调整后在右侧重新生成。"
        : "还没有版本。在右侧生成后，版本会排在这里。";
      strip.querySelector("[data-takes-note]").textContent = options.length ? "成片按标着「成片用」的版本合成" : "";
      actions.hidden = !options.length;
    }
    list.addEventListener("click", event => {
      const tile = event.target.closest("[data-take]");
      if (!tile || tile.dataset.take === select.value) return;
      select.value = tile.dataset.take;
      select.dispatchEvent(new Event("change"));
      paint();
    }, {signal});
    list.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      const tiles = [...list.querySelectorAll("[data-take]")], at = tiles.indexOf(document.activeElement);
      const next = tiles[at + (event.key === "ArrowRight" ? 1 : -1)];
      if (at < 0 || !next) return;
      event.preventDefault();
      next.click();
      list.querySelector(`[data-take="${CSS.escape(next.dataset.take)}"]`)?.focus();
    }, {signal});
    let queued = false;
    const schedule = () => { if (queued) return; queued = true; queueMicrotask(() => { queued = false; if (strip.isConnected) paint(); }); };
    const observer = new MutationObserver(schedule);
    observer.observe(select, {childList: true, subtree: true, attributes: true, attributeFilter: ["data-adopted"]});
    const status = card.querySelector("[data-clip-status]");
    if (status) observer.observe(status, {attributes: true, attributeFilter: ["data-state", "data-queued"], childList: true, characterData: true, subtree: true});
    select.addEventListener("change", schedule, {signal});
    signal.addEventListener("abort", () => observer.disconnect());
    paint();
    strips.push(strip);
  });
  // The viewer takes whatever height the strip and the shot bar leave on the stage.
  const fit = stage => {
    const media = [...stage.querySelectorAll(":scope > [data-stage-image], .mv-desk-player video")].find(element => element.offsetHeight);
    const parts = [...stage.children].filter(child => child.offsetHeight);
    if (!media || !parts.length) return;
    const style = getComputedStyle(stage), top = parts[0].getBoundingClientRect().top;
    const bottom = Math.max(...parts.map(part => part.getBoundingClientRect().bottom));
    const chrome = Math.ceil(bottom - top - media.offsetHeight + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom));
    if (stage.style.getPropertyValue("--stage-chrome") !== chrome + "px") stage.style.setProperty("--stage-chrome", chrome + "px");
  };
  const resize = new ResizeObserver(entries => {
    for (const stage of new Set(entries.map(entry => entry.target.closest(".studio-stage")))) if (stage) fit(stage);
  });
  for (const strip of strips) {
    const stage = strip.parentElement;
    for (const child of [stage, ...stage.children]) resize.observe(child);
  }
  signal.addEventListener("abort", () => resize.disconnect());
}
