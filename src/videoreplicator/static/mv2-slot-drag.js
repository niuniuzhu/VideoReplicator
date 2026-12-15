import {$} from "./ui.js";
// Keep the moving card attached to the pointer while the grid reserves its new cell.
export function enableSlotDrag(list, saveMove) {
  let cards;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let drag = null;
  let frame = 0;

  function cell(card, bounds) {
    return { x: bounds.left + card.offsetLeft, y: bounds.top + card.offsetTop };
  }

  function arrange(order) {
    const before = cards.map(card => card.getBoundingClientRect());
    order.forEach((card, i) => {
      card.style.order = i;
      const pos = card.querySelector("[data-position]");
      if (pos) pos.textContent = i + 1;
    });
    const bounds = list.getBoundingClientRect();
    cards.forEach((card, i) => {
      if (card === drag.card) return;
      card.getAnimations().forEach(animation => animation.cancel());
      const { x, y } = cell(card, bounds);
      const dx = before[i].left - x, dy = before[i].top - y;
      if ((dx || dy) && !reducedMotion.matches)
        card.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }],
          { duration: 170, easing: "ease-out" });
    });
  }

  function update() {
    if (!list.isConnected) { finish(false); return; }
    const { card, x, y, offsetX, offsetY, order } = drag;
    const edge = 56;
    const scroll = y < edge ? -Math.ceil((edge-y)/4) :
      y > innerHeight-edge ? Math.ceil((y-innerHeight+edge)/4) : 0;
    if (scroll) window.scrollBy(0, Math.max(-18, Math.min(18, scroll)));
    const bounds = list.getBoundingClientRect();
    const destination = order.findIndex(candidate => {
      const pos = cell(candidate, bounds);
      return x >= pos.x && x < pos.x + candidate.offsetWidth &&
             y >= pos.y && y < pos.y + candidate.offsetHeight;
    });
    const origin = order.indexOf(card);
    if (destination >= 0 && destination !== origin) {
      order.splice(origin, 1);
      order.splice(destination, 0, card);
      arrange(order);
    }
    const pos = cell(card, bounds);
    const left = Math.max(bounds.left, Math.min(x-offsetX, bounds.right-card.offsetWidth));
    card.style.transform = `translate(${left-pos.x}px,${y-offsetY-pos.y}px)`;
  }

  function tick() {
    update();
    if (drag) frame = requestAnimationFrame(tick);
  }

  function finish(commit) {
    if (!drag) return;
    const {card, id, order} = drag;
    const from = cards.indexOf(card)+1, to = order.indexOf(card)+1;
    cancelAnimationFrame(frame);
    const lifted = card.getBoundingClientRect();
    if (!commit) arrange(cards);
    drag = null;
    card.classList.remove("v2-slot-lifted");
    card.style.removeProperty("transform");
    if (!reducedMotion.matches && list.isConnected) {
      const resting = cell(card, list.getBoundingClientRect());
      card.animate([{ transform: `translate(${lifted.left-resting.x}px,${lifted.top-resting.y}px)` },
        { transform: "none" }], { duration: 150, easing: "ease-out" });
    }
    list.classList.remove("v2-reordering");
    document.removeEventListener("keydown", escape);
    if (list.hasPointerCapture(id)) list.releasePointerCapture(id);
    if (commit && from !== to) void saveMove(from,to);
  }
  function escape(event) {
    if (event.key === "Escape") { event.preventDefault(); finish(false); }
  }

  list.onpointerdown = event => {
    const handle = event.target.closest(".v2-grip");
    if (!handle || !event.isPrimary || event.button !== 0 || drag) return;
    cards = [...list.children].filter(el => el.matches("[data-number]"));
    if (cards.length < 2) return;
    event.preventDefault();
    const card = handle.closest("[data-number]");
    if (!card) return;
    const rect = card.getBoundingClientRect();
    drag = {card, id:event.pointerId, order:[...cards], x:event.clientX, y:event.clientY,
      offsetX:event.clientX-rect.left, offsetY:event.clientY-rect.top};
    list.setPointerCapture(event.pointerId);
    list.classList.add("v2-reordering");
    card.classList.add("v2-slot-lifted");
    document.addEventListener("keydown", escape);
    frame = requestAnimationFrame(tick);
  };
  list.onpointermove = event => {
    if (drag?.id !== event.pointerId) return;
    drag.x=event.clientX; drag.y=event.clientY;
  };
  list.onpointerup = event => {
    if (drag?.id !== event.pointerId) return;
    drag.x=event.clientX; drag.y=event.clientY;
    update();
    finish(true);
  };
  list.onpointercancel = list.onlostpointercapture = event => {
    if (drag?.id === event.pointerId) finish(false);
  };
}
