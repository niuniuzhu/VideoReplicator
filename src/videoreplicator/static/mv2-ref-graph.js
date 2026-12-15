import {$} from "./ui.js";
/**
 * Reference dependency graph analysis, FLIP layout animation,
 * SVG Bezier edge rendering, and interactive pan/zoom canvas controller.
 */

export function buildDependencyGraph(references = []) {
  const byName = new Map();
  references.forEach((ref, idx) => {
    if (ref?.name && !byName.has(ref.name)) byName.set(ref.name, idx);
  });

  const parents = new Map();
  const children = new Map();
  const edges = [];
  references.forEach((_, idx) => {
    parents.set(idx, []);
    children.set(idx, []);
  });

  references.forEach((ref, idx) => {
    const seen = new Set();
    for (const depName of ref.depends_on || []) {
      const pIdx = byName.get(depName);
      if (pIdx === undefined || pIdx === idx || seen.has(pIdx)) continue;
      seen.add(pIdx);
      parents.get(idx).push(pIdx);
      children.get(pIdx).push(idx);
      edges.push({from: pIdx, to: idx});
    }
  });

  function ancestors(idx) {
    const out = new Set();
    const stack = [...(parents.get(idx) || [])];
    while (stack.length) {
      const cur = stack.pop();
      if (out.has(cur)) continue;
      out.add(cur);
      for (const p of parents.get(cur) || []) stack.push(p);
    }
    return out;
  }

  function descendants(idx) {
    const out = new Set();
    const stack = [...(children.get(idx) || [])];
    while (stack.length) {
      const cur = stack.pop();
      if (out.has(cur)) continue;
      out.add(cur);
      for (const c of children.get(cur) || []) stack.push(c);
    }
    return out;
  }

  function topoSort(indices) {
    const target = new Set(indices);
    const ordered = [];
    const emitted = new Set();
    const all = [...target].sort((a, b) => a - b);
    while (ordered.length < all.length) {
      const ready = all.filter(i => !emitted.has(i) && (parents.get(i) || []).every(p => !target.has(p) || emitted.has(p)));
      if (!ready.length) {
        for (const i of all) if (!emitted.has(i)) ordered.push(i);
        break;
      }
      emitted.add(ready[0]);
      ordered.push(ready[0]);
    }
    return ordered;
  }

  function cascadeIndices(rootIndices) {
    const affected = new Set();
    for (const r of rootIndices) {
      if (r < 0 || r >= references.length) continue;
      affected.add(r);
      for (const d of descendants(r)) affected.add(d);
    }
    return topoSort(affected);
  }

  function prereqIndices(rootIndices, slots, referenceSlotFn) {
    const needed = new Set();
    for (const r of rootIndices) {
      if (r < 0 || r >= references.length) continue;
      needed.add(r);
      for (const a of ancestors(r)) {
        if (!referenceSlotFn(slots, references[a], a + 1).hasImage) needed.add(a);
      }
    }
    return topoSort(needed);
  }

  // Partition into connected DAG nodes (layered top-down) and standalone nodes.
  const connected = [];
  const standalone = [];
  references.forEach((_, idx) => {
    if ((parents.get(idx) || []).length || (children.get(idx) || []).length) connected.push(idx);
    else standalone.push(idx);
  });

  const depth = new Map();
  const calcDepth = (idx, visiting = new Set()) => {
    if (depth.has(idx)) return depth.get(idx);
    if (visiting.has(idx)) return 0;
    visiting.add(idx);
    const ps = parents.get(idx) || [];
    const d = ps.length ? Math.max(...ps.map(p => calcDepth(p, visiting) + 1)) : 0;
    depth.set(idx, d);
    return d;
  };
  connected.forEach(idx => calcDepth(idx));

  const layers = [];
  for (const idx of connected) {
    const d = depth.get(idx) || 0;
    while (layers.length <= d) layers.push([]);
    layers[d].push(idx);
  }
  for (let d = 1; d < layers.length; d++) {
    const prevOrder = new Map(layers[d - 1].map((idx, pos) => [idx, pos]));
    layers[d].sort((a, b) => {
      const avg = idx => {
        const ps = (parents.get(idx) || []).filter(p => prevOrder.has(p));
        return ps.length ? ps.reduce((sum, p) => sum + prevOrder.get(p), 0) / ps.length : idx;
      };
      return avg(a) - avg(b) || a - b;
    });
  }

  return {
    parents,
    children,
    edges,
    layers,
    standalone,
    hasDependencies: edges.length > 0,
    ancestors,
    descendants,
    topoSort,
    cascadeIndices,
    prereqIndices
  };
}

export function animateFlip(elements, mutate, {duration = 320} = {}) {
  const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const targets = elements.filter(Boolean);
  if (reduced || !targets.length || typeof targets[0].animate !== "function") {
    mutate();
    return Promise.resolve();
  }
  const first = new Map();
  for (const el of targets) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) first.set(el, rect);
  }
  mutate();
  const animations = [];
  for (const el of targets) {
    const before = first.get(el);
    if (!before || !el.isConnected) continue;
    const after = el.getBoundingClientRect();
    if (!after.width || !after.height) continue;
    // Account for an ancestor CSS transform scale (e.g., zoomed dependency canvas).
    const localScale = el.offsetWidth ? after.width / el.offsetWidth : 1;
    const dx = (before.left - after.left) / (localScale || 1);
    const dy = (before.top - after.top) / (localScale || 1);
    const sx = before.width / after.width;
    const sy = before.height / after.height;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sx - 1) < 0.02 && Math.abs(sy - 1) < 0.02) continue;
    const anim = el.animate(
      [
        {transformOrigin: "top left", transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`},
        {transformOrigin: "top left", transform: "none"}
      ],
      {duration, easing: "cubic-bezier(0.22, 1, 0.36, 1)"}
    );
    animations.push(anim.finished.catch(() => {}));
  }
  return animations.length ? Promise.all(animations) : Promise.resolve();
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function drawTreeEdges(worldEl, svgEl, edges) {
  if (!worldEl || !svgEl) return;
  const width = Math.max(1, Math.ceil(worldEl.offsetWidth));
  const height = Math.max(1, Math.ceil(worldEl.offsetHeight));
  const worldRect = worldEl.getBoundingClientRect();
  const scale = worldEl.offsetWidth ? worldRect.width / worldEl.offsetWidth : 1;
  svgEl.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svgEl.setAttribute("width", String(width));
  svgEl.setAttribute("height", String(height));
  svgEl.style.width = `${width}px`;
  svgEl.style.height = `${height}px`;
  svgEl.replaceChildren();
  if (!edges.length || !scale) return;

  const defs = document.createElementNS(SVG_NS, "defs");
  const makeMarker = (id, cls) => {
    const marker = document.createElementNS(SVG_NS, "marker");
    marker.setAttribute("id", id);
    marker.setAttribute("viewBox", "0 0 10 10");
    marker.setAttribute("refX", "8");
    marker.setAttribute("refY", "5");
    marker.setAttribute("markerWidth", "6");
    marker.setAttribute("markerHeight", "6");
    marker.setAttribute("orient", "auto");
    const poly = document.createElementNS(SVG_NS, "path");
    poly.setAttribute("d", "M 1 1.5 L 8.5 5 L 1 8.5 z");
    poly.setAttribute("class", cls);
    marker.append(poly);
    return marker;
  };
  defs.append(
    makeMarker("v2-edge-arrow", "v2-dep-arrow"),
    makeMarker("v2-edge-arrow-active", "v2-dep-arrow is-active")
  );
  svgEl.append(defs);

  const outGroups = new Map();
  const inGroups = new Map();
  edges.forEach((edge, i) => {
    if (!outGroups.has(edge.from)) outGroups.set(edge.from, []);
    if (!inGroups.has(edge.to)) inGroups.set(edge.to, []);
    outGroups.get(edge.from).push(i);
    inGroups.get(edge.to).push(i);
  });

  const rects = new Map();
  edges.forEach(edge => {
    for (const idx of [edge.from, edge.to]) {
      if (rects.has(idx)) continue;
      const node = worldEl.querySelector(`[data-ref-index="${idx}"]`);
      if (!node) continue;
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      rects.set(idx, {
        left: (r.left - worldRect.left) / scale,
        top: (r.top - worldRect.top) / scale,
        width: r.width / scale,
        height: r.height / scale
      });
    }
  });

  // Sort outgoing ports by child X and incoming ports by parent X so sibling curves never cross.
  for (const list of outGroups.values()) {
    list.sort((a, b) => (rects.get(edges[a].to)?.left ?? 0) - (rects.get(edges[b].to)?.left ?? 0));
  }
  for (const list of inGroups.values()) {
    list.sort((a, b) => (rects.get(edges[a].from)?.left ?? 0) - (rects.get(edges[b].from)?.left ?? 0));
  }

  const portX = (rect, group, edgeIndex) => {
    const count = group.length;
    if (count <= 1) return rect.left + rect.width / 2;
    const pos = group.indexOf(edgeIndex);
    const span = Math.min(rect.width * 0.42, (count - 1) * 28);
    return rect.left + rect.width / 2 - span / 2 + (span * pos) / (count - 1);
  };

  edges.forEach((edge, i) => {
    const fromRect = rects.get(edge.from);
    const toRect = rects.get(edge.to);
    if (!fromRect || !toRect) return;
    const x1 = portX(fromRect, outGroups.get(edge.from), i);
    const y1 = fromRect.top + fromRect.height;
    const x2 = portX(toRect, inGroups.get(edge.to), i);
    const y2 = toRect.top - 4;
    const bend = Math.max(24, Math.abs(y2 - y1) * 0.5);
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("class", "v2-dep-edge");
    path.dataset.edgeFrom = String(edge.from);
    path.dataset.edgeTo = String(edge.to);
    path.setAttribute("d", `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${(y1 + bend).toFixed(1)}, ${x2.toFixed(1)} ${(y2 - bend).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`);
    path.setAttribute("marker-end", "url(#v2-edge-arrow)");
    svgEl.append(path);
  });
}

export function applyLineageHighlight(rootEl, svgEl, graph, activeRefIndex) {
  if (!rootEl) return;
  const cards = rootEl.querySelectorAll(".v2-slot-card");
  const edges = svgEl ? svgEl.querySelectorAll(".v2-dep-edge") : [];
  if (activeRefIndex === null || activeRefIndex === undefined || Number.isNaN(activeRefIndex)) {
    delete rootEl.dataset.lineageActive;
    cards.forEach(card => { delete card.dataset.lineage; });
    edges.forEach(edge => {
      delete edge.dataset.edgeState;
      edge.setAttribute("marker-end", "url(#v2-edge-arrow)");
    });
    return;
  }
  const up = graph.ancestors(activeRefIndex);
  const down = graph.descendants(activeRefIndex);
  const related = new Set([activeRefIndex, ...up, ...down]);
  rootEl.dataset.lineageActive = "1";
  cards.forEach(card => {
    const idx = card.dataset.refIndex !== undefined ? Number(card.dataset.refIndex) : -1;
    if (idx === activeRefIndex) card.dataset.lineage = "self";
    else if (up.has(idx)) card.dataset.lineage = "ancestor";
    else if (down.has(idx)) card.dataset.lineage = "descendant";
    else card.dataset.lineage = "dim";
  });
  edges.forEach(edge => {
    const from = Number(edge.dataset.edgeFrom);
    const to = Number(edge.dataset.edgeTo);
    const active = related.has(from) && related.has(to);
    edge.dataset.edgeState = active ? "active" : "dim";
    edge.setAttribute("marker-end", active ? "url(#v2-edge-arrow-active)" : "url(#v2-edge-arrow)");
  });
}

export function createCanvasController(viewportEl, worldEl, {zoomLabel, minScale = 0.35, maxScale = 1.8} = {}) {
  let tx = 0;
  let ty = 0;
  let scale = 1;
  let dragging = null;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function apply() {
    worldEl.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${scale.toFixed(4)})`;
    if (zoomLabel) zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  }

  function fitToView(padding = 28) {
    const vw = viewportEl.clientWidth;
    const vh = viewportEl.clientHeight;
    const ww = worldEl.offsetWidth;
    const wh = worldEl.offsetHeight;
    if (!vw || !vh || !ww || !wh) return;
    scale = clamp(Math.min(1, (vw - padding * 2) / ww, (vh - padding * 2) / wh), minScale, 1);
    tx = (vw - ww * scale) / 2;
    ty = (vh - wh * scale) / 2;
    apply();
  }

  function zoomAt(factor, clientX, clientY) {
    const rect = viewportEl.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const next = clamp(scale * factor, minScale, maxScale);
    if (Math.abs(next - scale) < 0.0005) return;
    const ratio = next / scale;
    tx = px - (px - tx) * ratio;
    ty = py - (py - ty) * ratio;
    scale = next;
    apply();
  }

  function zoomBy(factor) {
    const rect = viewportEl.getBoundingClientRect();
    zoomAt(factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  function focusElement(el) {
    if (!el || !worldEl.contains(el)) return;
    const vw = viewportEl.clientWidth;
    const vh = viewportEl.clientHeight;
    const worldRect = worldEl.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (!vw || !vh || !elRect.width) return;
    const cx = (elRect.left + elRect.width / 2 - worldRect.left) / scale;
    const cy = (elRect.top + elRect.height / 2 - worldRect.top) / scale;
    tx = vw / 2 - cx * scale;
    ty = vh / 2 - cy * scale;
    apply();
  }

  const onWheel = event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const factor = Math.exp(-event.deltaY * 0.0014);
    zoomAt(factor, event.clientX, event.clientY);
  };

  const onPointerDown = event => {
    const middle = event.button === 1;
    if (!middle && event.button !== 0) return;
    if (!middle && event.target.closest("a, button, input, textarea, select, [popover], .v2-canvas-hud")) return;
    dragging = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originTx: tx,
      originTy: ty,
      active: middle
    };
    if (middle) {
      event.preventDefault();
      viewportEl.dataset.panning = "1";
      viewportEl.setPointerCapture?.(event.pointerId);
    }
  };

  const onPointerMove = event => {
    if (!dragging || event.pointerId !== dragging.id) return;
    const dx = event.clientX - dragging.startX;
    const dy = event.clientY - dragging.startY;
    if (!dragging.active) {
      if (Math.hypot(dx, dy) < 4) return;
      dragging.active = true;
      viewportEl.dataset.panning = "1";
      viewportEl.setPointerCapture?.(event.pointerId);
    }
    tx = dragging.originTx + dx;
    ty = dragging.originTy + dy;
    apply();
  };

  const onPointerUp = event => {
    if (!dragging || event.pointerId !== dragging.id) return;
    if (dragging.active) {
      delete viewportEl.dataset.panning;
      viewportEl.releasePointerCapture?.(event.pointerId);
    }
    dragging = null;
  };

  const onDblClick = event => {
    if (event.target.closest(".v2-slot-card, .v2-canvas-hud")) return;
    fitToView();
  };

  viewportEl.addEventListener("wheel", onWheel, {passive: false});
  viewportEl.addEventListener("pointerdown", onPointerDown);
  viewportEl.addEventListener("pointermove", onPointerMove);
  viewportEl.addEventListener("pointerup", onPointerUp);
  viewportEl.addEventListener("pointercancel", onPointerUp);
  viewportEl.addEventListener("dblclick", onDblClick);

  return {
    fitToView,
    zoomBy,
    focusElement,
    getScale: () => scale,
    destroy() {
      viewportEl.removeEventListener("wheel", onWheel);
      viewportEl.removeEventListener("pointerdown", onPointerDown);
      viewportEl.removeEventListener("pointermove", onPointerMove);
      viewportEl.removeEventListener("pointerup", onPointerUp);
      viewportEl.removeEventListener("pointercancel", onPointerUp);
      viewportEl.removeEventListener("dblclick", onDblClick);
    }
  };
}
