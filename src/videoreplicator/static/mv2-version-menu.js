import {$, esc, shotNumber} from "./ui.js";
import {api} from "./http.js";
import {badge, source, thumbnail} from "./app.js";
// 拍摄 · switch a shot's version from the timeline. The "N 版" badge on a shot block (or a
// right-click on the block) opens a menu of that shot's versions: picking one shows it in
// the viewer, 设为成片 adopts it. The shot's [data-history] select stays the source of truth.
const pinnedOf = select => [...select.options].find(option => option.hasAttribute("data-adopted"))?.value;

export function mountVersionMenu(desk, {recordId}, signal) {
  const rail = desk.querySelector(".mv-directory"), nav = rail?.querySelector("nav");
  const cards = [...desk.querySelectorAll("#mv-output > article")];
  if (!nav || !cards.length) return;
  const menu = document.createElement("div");
  menu.className = "studio-version-menu";
  menu.popover = "auto";
  menu.setAttribute("role", "dialog");
  document.body.append(menu);
  let open = -1, anchor = null;
  const rows = () => [...nav.querySelectorAll("button")];
  const thumb = id => "/api/mv/records/" + encodeURIComponent(recordId) + "/frame-sources/" + encodeURIComponent(id) + "/first_frame?thumbnail=true";

  function paint() {
    const select = cards[open]?.querySelector("[data-history]");
    if (!select) return menu.hidePopover();
    const options = [...select.options], pinned = pinnedOf(select), used = pinned || options[0]?.value;
    menu.setAttribute("aria-label", "镜 " + shotNumber(open) + " 的版本");
    menu.innerHTML = `<header><b>镜 ${shotNumber(open)} · ${options.length} 个版本</b><small>点选切换预览</small></header>` + (options.length
      ? `<ul>${options.map((option, k) => {
          const id = option.value, version = "V" + (options.length - k);
          const notes = [id === used ? (pinned ? "成片用" : "成片用 · 默认") : k === 0 ? "最新" : ""].filter(Boolean).join(" · ");
          return `<li${id === select.value ? " aria-current=\"true\"" : ""}><button type="button" class="studio-version-pick" data-version="${esc(id)}">
              <img alt="" loading="lazy" src="${esc(thumb(id))}"><b>${version}</b><small>${notes}</small>${id === select.value ? '<em>正在看</em>' : ""}</button>
            <button type="button" class="secondary" data-version-adopt="${esc(id)}" ${id === pinned ? "disabled" : ""}>设为成片</button></li>`;
        }).join("")}</ul>`
      : `<p>还没有版本。在右侧生成后会列在这里。</p>`);
  }
  function place() {
    if (!anchor?.isConnected) return;
    const rect = anchor.getBoundingClientRect(), width = menu.offsetWidth, height = menu.offsetHeight;
    // Above the block when there is room (the timeline sits at the bottom), else below.
    const top = rect.top - height - 6 >= 8 ? rect.top - height - 6 : Math.min(innerHeight - height - 8, rect.bottom + 6);
    menu.style.left = Math.max(8, Math.min(innerWidth - width - 8, rect.left)) + "px";
    menu.style.top = Math.max(8, top) + "px";
  }
  function show(i, at) {
    open = i;
    anchor = at;
    paint();
    if (!menu.matches(":popover-open")) menu.showPopover();
    place();
    menu.querySelector("[aria-current] .studio-version-pick, .studio-version-pick")?.focus();
  }

  // The badge opens the menu on top of selecting the shot (the block's own click does that).
  nav.addEventListener("click", event => {
    const badge = event.target.closest(".studio-take-count");
    if (!badge) return;
    const row = badge.closest("button"), i = rows().indexOf(row);
    if (i >= 0) queueMicrotask(() => show(i, row));
  }, {signal});
  nav.addEventListener("contextmenu", event => {
    const row = event.target.closest("button"), i = rows().indexOf(row);
    if (i < 0) return;
    event.preventDefault();
    if (!row.matches("[aria-current=true]")) row.click();
    show(i, row);
  }, {signal});
  menu.addEventListener("click", event => {
    const select = cards[open]?.querySelector("[data-history]");
    const pick = event.target.closest("[data-version]"), adopt = event.target.closest("[data-version-adopt]");
    if (!select || !(pick || adopt)) return;
    const id = pick?.dataset.version || adopt.dataset.versionAdopt;
    if (select.value !== id) { select.value = id; select.dispatchEvent(new Event("change")); }
    if (adopt) cards[open].querySelector("[data-adopt]")?.click();
    else menu.hidePopover();
  });
  menu.addEventListener("keydown", event => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    const picks = [...menu.querySelectorAll(".studio-version-pick")], at = picks.indexOf(document.activeElement);
    picks[Math.min(picks.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
    event.preventDefault();
  });
  // Versions arriving, adoption and the viewed version change while the menu is open.
  const observer = new MutationObserver(() => { if (menu.matches(":popover-open")) { paint(); place(); } });
  for (const card of cards) {
    const select = card.querySelector("[data-history]");
    if (select) observer.observe(select, {childList: true, subtree: true, attributes: true, attributeFilter: ["data-adopted"]});
  }
  desk.addEventListener("change", event => { if (event.target.matches?.("[data-history]") && menu.matches(":popover-open")) paint(); }, {signal});
  addEventListener("resize", () => menu.matches(":popover-open") && place(), {signal});
  signal.addEventListener("abort", () => { observer.disconnect(); menu.remove(); });
}
