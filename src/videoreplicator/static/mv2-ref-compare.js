import {esc} from "./ui.js";
import {stamp} from "./app.js";
/**
 * Lightweight Before/After curtain & side-by-side compare modal for reference slot history.
 * Right side is always the active image; left side switches across historical versions.
 */

function formatStamp(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = n => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function findMatchedDownstream(slots, references, rootSlot, chosenHistory) {
  if (!references?.length || !rootSlot?.name || !chosenHistory?.id) return {matched: [], unmatched: []};
  const byName = new Map(slots.map(s => [s.name, s]));
  const simulated = new Map();
  slots.forEach(s => {
    if (s.asset && !s.asset.missing) simulated.set(s.name, s.asset.id);
  });
  simulated.set(rootSlot.name, chosenHistory.id);

  const changed = new Set([rootSlot.name]);
  const matched = [];
  const unmatched = [];

  for (const ref of references) {
    const deps = ref.depends_on || [];
    if (!deps.length || !deps.some(d => changed.has(d))) continue;
    const target = byName.get(ref.name);
    if (!target || !target.asset || target.asset.missing) continue;
    const wanted = {};
    let ready = true;
    for (const d of deps) {
      if (!simulated.has(d)) { ready = false; break; }
      wanted[d] = simulated.get(d);
    }
    const found = ready && (target.history || []).find(h => {
      const rec = h.dep_assets || {};
      const keys = Object.keys(wanted);
      return keys.length === Object.keys(rec).length && keys.every(k => rec[k] === wanted[k]);
    });
    if (found) {
      matched.push(target.name);
      simulated.set(target.name, found.id);
      changed.add(target.name);
    } else {
      unmatched.push(target.name);
    }
  }
  return {matched, unmatched};
}

export function openReferenceCompare(slot, number, {slots = [], references = [], onRestore}) {
  const history = (slot?.history || []).filter(h => h && h.id && h.id !== slot.asset?.id);
  if (!slot?.asset || !history.length) return;

  let mode = sessionStorage.getItem("mv2-ref-compare-mode") === "side" ? "side" : "curtain";
  let selectedIdx = 0;
  let split = 50;
  let busy = false;

  const dialog = document.createElement("dialog");
  dialog.className = "v2-ref-compare-dialog";
  dialog.setAttribute("aria-labelledby", "v2-compare-title");
  dialog.innerHTML = `
    <header class="v2-compare-head">
      <h2 id="v2-compare-title">对比 · ${number} · ${esc(slot.name)}</h2>
      <div class="v2-compare-head-tools">
        <div class="segmented tab-strip v2-compare-mode" role="tablist" aria-label="对比方式">
          <button type="button" role="tab" data-cmp-mode="curtain" aria-selected="${mode === "curtain"}">拉帘</button>
          <button type="button" role="tab" data-cmp-mode="side" aria-selected="${mode === "side"}">并排</button>
        </div>
        <button type="button" class="icon-button" data-cmp-close title="关闭" aria-label="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button>
      </div>
    </header>
    <div class="v2-compare-body">
      <div class="v2-curtain-stage" data-curtain-stage tabindex="0" aria-label="左右拖动拉帘对比历史版本与当前版本" ${mode === "curtain" ? "" : "hidden"}>
        <img class="v2-curtain-img is-right" data-curtain-right alt="${esc(slot.name)}（当前版本）">
        <img class="v2-curtain-img is-left" data-curtain-left alt="${esc(slot.name)}（历史版本）">
        <span class="v2-compare-pill is-left" data-left-label></span>
        <span class="v2-compare-pill is-right">当前使用</span>
        <div class="v2-curtain-divider" data-curtain-divider aria-hidden="true">
          <span class="v2-curtain-knob"><svg aria-hidden="true"><use href="#i-prev"/></svg><svg aria-hidden="true"><use href="#i-next"/></svg></span>
        </div>
      </div>
      <div class="v2-side-stage" data-side-stage ${mode === "side" ? "" : "hidden"}>
        <figure class="v2-side-pane">
          <figcaption data-side-left-label></figcaption>
          <div class="v2-side-frame"><img data-side-left alt="${esc(slot.name)}（历史版本）"></div>
        </figure>
        <figure class="v2-side-pane is-current">
          <figcaption><span>当前使用</span></figcaption>
          <div class="v2-side-frame"><img data-side-right alt="${esc(slot.name)}（当前版本）"></div>
        </figure>
      </div>
    </div>
    <footer class="v2-compare-foot">
      <div class="v2-compare-strip" data-compare-strip role="listbox" aria-label="历史版本"></div>
      <div class="v2-compare-actions">
        <span class="v2-compare-note" data-compare-note></span>
        <button type="button" class="primary" data-cmp-restore>用回左图这版</button>
      </div>
    </footer>`;

  document.body.append(dialog);

  const curtainStage = dialog.querySelector("[data-curtain-stage]");
  const curtainLeft = dialog.querySelector("[data-curtain-left]");
  const curtainRight = dialog.querySelector("[data-curtain-right]");
  const curtainDivider = dialog.querySelector("[data-curtain-divider]");
  const leftLabel = dialog.querySelector("[data-left-label]");
  const sideStage = dialog.querySelector("[data-side-stage]");
  const sideLeft = dialog.querySelector("[data-side-left]");
  const sideRight = dialog.querySelector("[data-side-right]");
  const sideLeftLabel = dialog.querySelector("[data-side-left-label]");
  const stripEl = dialog.querySelector("[data-compare-strip]");
  const noteEl = dialog.querySelector("[data-compare-note]");
  const restoreBtn = dialog.querySelector("[data-cmp-restore]");

  const currentUrl = `/api/mv2/assets/${encodeURIComponent(slot.asset.id)}`;
  curtainRight.src = currentUrl;
  sideRight.src = currentUrl;

  function applySplit(pct) {
    split = Math.max(0, Math.min(100, pct));
    curtainLeft.style.clipPath = `inset(0 ${(100 - split).toFixed(2)}% 0 0)`;
    curtainDivider.style.left = `${split.toFixed(2)}%`;
  }

  function labelFor(idx) {
    const h = history[idx];
    const rank = idx === 0 ? "上一版" : `历史 #${idx + 1}`;
    const stamp = formatStamp(h.created);
    return stamp ? `${rank} · ${stamp}` : rank;
  }

  function renderSelected() {
    const chosen = history[selectedIdx];
    const url = `/api/mv2/assets/${encodeURIComponent(chosen.id)}`;
    const text = labelFor(selectedIdx);
    curtainLeft.src = url;
    sideLeft.src = url;
    leftLabel.textContent = text;
    sideLeftLabel.textContent = text;
    stripEl.querySelectorAll("[data-hist-idx]").forEach(btn => {
      btn.setAttribute("aria-selected", String(Number(btn.dataset.histIdx) === selectedIdx));
    });
    const {matched, unmatched} = findMatchedDownstream(slots, references, slot, chosen);
    if (matched.length && !unmatched.length) {
      noteEl.textContent = `将连同匹配的「${matched.join("、")}」一起切回旧版，无需重新生图`;
    } else if (matched.length && unmatched.length) {
      noteEl.textContent = `将连同匹配的「${matched.join("、")}」切回旧版；「${unmatched.join("、")}」将标为待同步`;
    } else if (unmatched.length) {
      noteEl.textContent = `切回后，「${unmatched.join("、")}」将标为待同步`;
    } else {
      noteEl.textContent = "当前版本仍会保留在历史中，可随时切回";
    }
  }

  stripEl.innerHTML = history.map((h, i) => `
    <button type="button" class="v2-compare-thumb" role="option" data-hist-idx="${i}" aria-selected="${i === selectedIdx}">
      <img src="/api/mv2/assets/${esc(h.id)}" alt="${esc(labelFor(i))}" loading="lazy">
      <span>${i === 0 ? "上一版" : `历史 #${i + 1}`}</span>
    </button>`).join("");

  stripEl.onclick = event => {
    const btn = event.target.closest("[data-hist-idx]");
    if (!btn || busy) return;
    selectedIdx = Number(btn.dataset.histIdx);
    renderSelected();
  };

  dialog.querySelectorAll("[data-cmp-mode]").forEach(btn => {
    btn.onclick = () => {
      mode = btn.dataset.cmpMode;
      sessionStorage.setItem("mv2-ref-compare-mode", mode);
      dialog.querySelectorAll("[data-cmp-mode]").forEach(t => t.setAttribute("aria-selected", String(t.dataset.cmpMode === mode)));
      curtainStage.hidden = mode !== "curtain";
      sideStage.hidden = mode !== "side";
    };
  });

  // Curtain drag & keyboard control
  let draggingId = null;
  const updateFromClientX = clientX => {
    const rect = curtainStage.getBoundingClientRect();
    if (!rect.width) return;
    applySplit(((clientX - rect.left) / rect.width) * 100);
  };
  curtainStage.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    draggingId = event.pointerId;
    curtainStage.setPointerCapture?.(event.pointerId);
    updateFromClientX(event.clientX);
  });
  curtainStage.addEventListener("pointermove", event => {
    if (draggingId === null || event.pointerId !== draggingId) return;
    updateFromClientX(event.clientX);
  });
  const endDrag = event => {
    if (draggingId === null || event.pointerId !== draggingId) return;
    curtainStage.releasePointerCapture?.(event.pointerId);
    draggingId = null;
  };
  curtainStage.addEventListener("pointerup", endDrag);
  curtainStage.addEventListener("pointercancel", endDrag);
  curtainStage.addEventListener("keydown", event => {
    const step = event.shiftKey ? 1 : 5;
    if (event.key === "ArrowLeft") { event.preventDefault(); applySplit(split - step); }
    else if (event.key === "ArrowRight") { event.preventDefault(); applySplit(split + step); }
  });

  restoreBtn.onclick = async () => {
    if (busy) return;
    const chosen = history[selectedIdx];
    const {matched} = findMatchedDownstream(slots, references, slot, chosen);
    busy = true;
    restoreBtn.disabled = true;
    restoreBtn.textContent = "正在切换…";
    try {
      await onRestore?.(chosen, {restoreMatched: matched.length > 0});
      dialog.close();
    } catch (error) {
      noteEl.textContent = error.message || "切换失败";
      busy = false;
      restoreBtn.disabled = false;
      restoreBtn.textContent = "用回左图这版";
    }
  };

  dialog.querySelector("[data-cmp-close]").onclick = () => dialog.close();
  dialog.addEventListener("close", () => dialog.remove(), {once: true});

  applySplit(50);
  renderSelected();
  dialog.showModal();
}
