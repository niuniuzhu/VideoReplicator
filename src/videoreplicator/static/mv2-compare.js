import {$, time} from "./ui.js";
import {api} from "./http.js";
// 拍摄 · compare every take of a shot at once. The take in the viewer stays first; each
// other version gets a cell beside it. All cells follow the transport's playhead, so
// they play the same moment; the sound comes from the cell under the pointer.
// 设为成片 on any cell adopts that take; clicking a take in the strip makes it the viewed one.
const MAX_CELLS = 9;
const urlOf = id => "/api/jobs/" + encodeURIComponent(id) + "/video?preview=true";
const versionOf = (select, id) => {
  const index = [...select.options].findIndex(option => option.value === id);
  return index < 0 ? "" : "V" + (select.length - index);
};
// The take 成片 uses: the one set for it, else the newest by default.
const pinnedOf = select => [...select.options].find(option => option.hasAttribute("data-adopted"))?.value;
const usedOf = select => pinnedOf(select) || select.options[0]?.value;
const noteOf = (select, id) => id !== usedOf(select) ? "" : pinnedOf(select) ? " · 成片用" : " · 成片用 · 默认";

export function mountCompare(desk, clips, signal) {
  const cards = [...desk.querySelectorAll("#mv-output > article")];
  let open = null; // {card, index, select, player, grid, aBar, cells:[{id, cell, video}], a, muted}

  cards.forEach((card, index) => {
    const head = card.querySelector(".studio-takes-head"), select = card.querySelector("[data-history]");
    if (!head || !select) return;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "secondary studio-compare-toggle";
    toggle.dataset.compareToggle = "";
    toggle.setAttribute("aria-pressed", "false");
    toggle.title = "所有版本并排看，同步播放";
    toggle.innerHTML = '<svg aria-hidden="true"><use href="#i-grid"/></svg>对比';
    head.append(toggle);
    const sync = () => {
      toggle.hidden = select.options.length < 2;
      if (open?.card !== card) return;
      if (toggle.hidden) close(); else build();
    };
    new MutationObserver(sync).observe(select, {childList: true});
    new MutationObserver(() => { if (open?.card === card) label(); })
      .observe(select, {subtree: true, attributes: true, attributeFilter: ["data-adopted"]});
    sync();
    toggle.addEventListener("click", () => open?.card === card ? close() : start(card, index), {signal});
    // A new viewed take moves to the first cell; the others follow.
    select.addEventListener("change", () => { if (open?.card === card) build(); }, {signal});
  });

  function start(card, index) {
    close();
    const select = card.querySelector("[data-history]"), player = card.querySelector(".mv-desk-player");
    const a = player?.querySelector("video");
    if (!player || !a || select.options.length < 2) return;
    a.pause();
    const grid = document.createElement("div");
    grid.className = "studio-compare-grid";
    player.before(grid);
    grid.append(player);
    const aBar = document.createElement("div");
    aBar.className = "studio-compare-bar studio-compare-a";
    player.append(aBar);
    card.querySelector(".studio-stage").dataset.comparing = "";
    card.querySelector("[data-compare-toggle]").setAttribute("aria-pressed", "true");
    open = {card, index, select, player, grid, aBar, cells: [], a, muted: a.muted};
    // Sound follows the pointer: the viewer unless the pointer is over another cell.
    grid.addEventListener("pointerover", event => voice(event.target.closest(".studio-compare-cell")));
    grid.addEventListener("pointerleave", () => voice(null));
    build();
  }

  // One cell per take other than the viewed one, newest first, at most MAX_CELLS in all.
  function build() {
    const {select, grid, player} = open;
    for (const {cell, video} of open.cells) { video.pause(); video.removeAttribute("src"); video.load(); cell.remove(); }
    const ids = [...select.options].map(option => option.value).filter(id => id !== select.value).slice(0, MAX_CELLS - 1);
    open.cells = ids.map(id => {
      const cell = document.createElement("div");
      cell.className = "studio-compare-cell";
      cell.dataset.take = id;
      cell.innerHTML = `<div class="studio-compare-frame"><video playsinline preload="auto" muted></video></div>
        <div class="studio-compare-bar"><b></b><button type="button" class="text-button" data-compare-view>看这版</button><button type="button" class="secondary" data-compare-adopt>设为成片</button></div>`;
      const video = cell.querySelector("video");
      video.src = urlOf(id);
      video.currentTime = Math.max(0, open.a.currentTime || 0);
      // Clicking a picture plays or pauses them all, like clicking the viewer.
      video.addEventListener("click", () => desk.querySelector("[data-shot-play]:not(:disabled)")?.click());
      cell.querySelector("[data-compare-view]").onclick = () => view(id);
      cell.querySelector("[data-compare-adopt]").onclick = () => adopt(id);
      grid.append(cell);
      return {id, cell, video};
    });
    const count = open.cells.length + 1;
    const columns = count <= 4 ? 2 : count <= 6 ? 3 : count <= 9 ? 3 : 4;
    // Grid shape goes through CSSOM: the page's policy blocks inline style attributes.
    grid.style.setProperty("--compare-cols", columns);
    grid.style.setProperty("--compare-rows", Math.ceil(count / columns));
    grid.dataset.count = count;
    player.classList.add("studio-compare-cell", "is-viewed");
    voice(null);
    label();
  }

  function label() {
    const {select, aBar, cells} = open, pinned = pinnedOf(select), used = usedOf(select);
    const more = select.options.length - 1 - cells.length;
    aBar.innerHTML = `<b>${versionOf(select, select.value)}${noteOf(select, select.value)} · 正在看</b>` +
      (more > 0 ? `<small>另有 ${more} 个旧版本未列出</small>` : "") +
      `<button type="button" class="secondary" data-compare-adopt>设为成片</button>`;
    const aAdopt = aBar.querySelector("[data-compare-adopt]");
    aAdopt.disabled = select.value === pinned;
    aAdopt.onclick = () => adopt(select.value);
    for (const {id, cell} of cells) {
      cell.querySelector("b").textContent = versionOf(select, id) + noteOf(select, id);
      cell.querySelector("[data-compare-adopt]").disabled = id === pinned;
      cell.toggleAttribute("data-adopted", id === used);
    }
    open.player.toggleAttribute("data-adopted", select.value === used);
  }

  function voice(cell) {
    if (!open) return;
    const other = cell && cell !== open.player ? cell : null;
    for (const item of open.cells) item.video.muted = item.cell !== other;
    open.a.muted = other ? true : open.muted;
  }

  function view(id) {
    const {select} = open;
    if (select.value === id) return;
    select.value = id;
    select.dispatchEvent(new Event("change"));
  }
  // 设为成片 goes through the shot's own adopt control, which adopts the viewed take.
  function adopt(id) {
    view(id);
    open.card.querySelector("[data-adopt]")?.click();
  }

  function close() {
    if (!open) return;
    const {card, grid, player, aBar, cells, a, muted} = open;
    for (const {video} of cells) { video.pause(); video.removeAttribute("src"); video.load(); }
    a.muted = muted;
    grid.before(player);
    grid.remove();
    aBar.remove();
    player.classList.remove("studio-compare-cell", "is-viewed");
    player.removeAttribute("data-adopted");
    delete card.querySelector(".studio-stage").dataset.comparing;
    card.querySelector("[data-compare-toggle]")?.setAttribute("aria-pressed", "false");
    open = null;
  }

  // Every cell keeps to the transport's playhead: same offset into the shot, playing when it plays.
  document.addEventListener("studio-track-time", event => {
    if (!open || event.detail.source !== "shoot") return;
    const {time, playing, shot} = event.detail;
    if (shot !== open.index) return close();
    const offset = time - clips[open.index].start;
    for (const {video} of open.cells) {
      const length = Number.isFinite(video.duration) ? video.duration : Infinity;
      if (playing && offset < length - 0.05) {
        if (Math.abs(video.currentTime - offset) > 0.25) video.currentTime = offset;
        if (video.paused) video.play().catch(() => {});
      } else {
        if (!video.paused) video.pause();
        const at = Math.min(offset, Math.max(0, length - 0.05));
        if (!playing && Math.abs(video.currentTime - at) > 0.03) video.currentTime = at;
      }
    }
  }, {signal});
  signal.addEventListener("abort", close);
}
