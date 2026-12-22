import {esc, shotNumber} from "./ui.js";
import {empty, state} from "./app.js";
import {bind, bindVaryPrompt, cutName, emptyStep, img, link, nextStepAction, refFormatBar, refPromptField, refPromptFooter} from "./mv2-forms.js";
import {openReferenceCompare} from "./mv2-ref-compare.js";
import {animateFlip, applyLineageHighlight, buildDependencyGraph, createCanvasController, drawTreeEdges} from "./mv2-ref-graph.js";
import {referenceSummary, missingReferenceIndices, referenceSlot, renderScript, scriptSlots, staleReferenceIndices} from "./mv2-script.js";
import {bindSlotActions, pickSlot} from "./mv2-slot-actions.js";
import {picturesOf} from "./mv2-materials.js";

function slotVisualState(s, state, batchItem, queuedPos) {
  const isRunning = state?.state === "running" || state?.state === "saving" || batchItem?.state === "running";
  const isQueued = state?.state === "queued" || batchItem?.state === "queued";
  const isFailed = state?.state === "failed" || batchItem?.state === "failed";
  const hasImage = Boolean(s?.asset && !s.asset.missing);
  if (isRunning) {
    return {
      tone: "running",
      badge: state?.state === "saving" ? "保存中" : "生成中",
      sub: "",
      busy: true,
      overlayKind: "running",
      overlayText: state?.message || batchItem?.message || "正在生成参考图…"
    };
  }
  if (isQueued) {
    const pos = state?.queuePosition || queuedPos;
    return {
      tone: "queued",
      badge: pos ? `排队 #${pos}` : "排队中",
      sub: "",
      busy: true,
      overlayKind: "queued",
      overlayText: state?.message || "排队等待生成"
    };
  }
  if (isFailed) {
    return {
      tone: "failed",
      badge: "生成失败",
      sub: state?.message || batchItem?.error || "生成失败",
      busy: false,
      overlayKind: "",
      overlayText: ""
    };
  }
  if (s?.asset?.missing) {
    return {tone: "failed", badge: "图片缺失", sub: "", busy: false, overlayKind: "", overlayText: ""};
  }
  if (hasImage && s.deps_stale) {
    return {tone: "warn", badge: "待同步", sub: "依赖的图已更新 · 需重新生成", busy: false, overlayKind: "", overlayText: ""};
  }
  if (hasImage && s.stale) {
    return {tone: "warn", badge: "设定已改", sub: "设定已改 · 待重新生成", busy: false, overlayKind: "", overlayText: ""};
  }
  if (hasImage) {
    return {
      tone: "done",
      badge: s.asset.source === "上传" ? "已上传" : "已生成",
      sub: s.asset.name !== s.name ? s.asset.name : "",
      busy: false,
      overlayKind: "",
      overlayText: ""
    };
  }
  return {tone: "idle", badge: "待补图", sub: "", busy: false, overlayKind: "", overlayText: ""};
}

function buildBoardEntries(slots, references) {
  const usedRefs = new Set();
  const entries = slots.map((slot, i) => {
    const number = i + 1;
    const refIndex = references.findIndex((r, j) => !usedRefs.has(j) && referenceSlot(slots, r, j + 1).index === i);
    if (refIndex >= 0) usedRefs.add(refIndex);
    return {
      cardKey: refIndex >= 0 ? `ref-${refIndex}` : `slot-${slot.slot_id || number}`,
      number,
      slot,
      refIndex,
      ref: refIndex >= 0 ? references[refIndex] : null
    };
  });
  references.forEach((ref, refIndex) => {
    if (usedRefs.has(refIndex)) return;
    entries.push({
      cardKey: `ref-${refIndex}`,
      number: 0,
      slot: null,
      refIndex,
      ref
    });
  });
  return entries;
}

function refCard(entry, {url, state, batchItem, queuedPos, batchActive, references, graph, slots}) {
  const {cardKey, number, slot, refIndex, ref} = entry;
  const vs = slotVisualState(slot, state, batchItem, queuedPos);
  const locked = vs.busy || !!batchActive;
  const name = slot?.name || ref?.name || "";
  const category = ref?.category || slot?.subject_type || "";
  const ratio = slot?.aspect_ratio || ref?.aspect_ratio || "";
  const menu = "v2-slot-menu-" + cardKey;
  const subClass = vs.tone === "warn" ? "v2-slot-stale" : vs.tone === "failed" ? "v2-slot-error" : "";
  const displayNum = number || (refIndex >= 0 ? `待建` : "");
  const isScriptRef = refIndex >= 0;
  const parents = isScriptRef ? (graph.parents.get(refIndex) || []) : [];
  const children = isScriptRef ? (graph.children.get(refIndex) || []) : [];
  const cascadeCount = isScriptRef ? graph.cascadeIndices([refIndex]).length : 1;
  const hasImage = Boolean(slot?.asset && !slot.asset.missing);

  const labelForRef = idx => {
    const info = referenceSlot(slots, references[idx], idx + 1);
    const numPrefix = info.index >= 0 ? `${info.index + 1} · ` : "";
    return `${numPrefix}${references[idx].name}`;
  };

  const depLines = [];
  if (parents.length) {
    depLines.push(`<span class="v2-dep-row"><span class="v2-dep-tag">基于</span>${
      parents.map(pIdx => `<button type="button" class="v2-dep-chip" data-jump-ref="${pIdx}">${esc(labelForRef(pIdx))}</button>`).join("")
    }</span>`);
  }
  if (children.length) {
    depLines.push(`<span class="v2-dep-row"><span class="v2-dep-tag">影响</span>${
      children.map(cIdx => `<button type="button" class="v2-dep-chip is-down" data-jump-ref="${cIdx}">${esc(labelForRef(cIdx))}</button>`).join("")
    }</span>`);
  }
  const lineageHtml = isScriptRef
    ? (depLines.length
      ? `<div class="v2-slot-lineage">${depLines.join("")}</div>`
      : graph.hasDependencies ? `<div class="v2-slot-lineage"><span class="v2-lineage-none">独立素材</span></div>` : "")
    : "";

  const metaLine = [category, ratio].filter(Boolean).join(" · ");
  const caption = `<span class="v2-slot-label">
    <span class="v2-slot-head">
      <strong>${number ? `<span data-position>${number}</span> · ` : ""}${esc(name)}</strong>
      <span class="v2-ref-badge" data-state="${vs.tone}">${esc(vs.badge)}</span>
    </span>
    ${metaLine ? `<span class="v2-slot-meta">${esc(metaLine)}</span>` : ""}
    ${vs.sub ? `<small${subClass ? ` class="${subClass}"` : ""} aria-live="polite">${esc(vs.sub)}</small>` : ""}
  </span>`;

  const overlayIcon = vs.overlayKind === "running"
    ? '<span class="v2-spinner" aria-hidden="true"></span>'
    : '<svg aria-hidden="true"><use href="#i-clock"/></svg>';
  const thumbInner = hasImage
    ? `${img(slot.asset)}${vs.overlayKind ? `<span class="v2-slot-overlay is-${vs.overlayKind}" aria-live="polite">${overlayIcon}<span>${esc(vs.overlayText)}</span></span>` : ""}`
    : vs.overlayKind
      ? `<span class="v2-slot-state-box is-${vs.overlayKind}" aria-live="polite">${overlayIcon}<span>${esc(vs.overlayText)}</span></span>`
      : `<svg aria-hidden="true"><use href="#i-${slot?.asset ? "eye" : "plus"}"/></svg>`;
  const thumb = `<span class="v2-slot-thumb">${thumbInner}
    <span class="v2-lineage-pill is-up" aria-hidden="true">上游母图</span>
    <span class="v2-lineage-pill is-down" aria-hidden="true">将随之更新</span>
  </span>`;

  const quick = hasImage || vs.busy ? "" : `<div class="v2-slot-quick">
    <button type="button" class="secondary" data-op="generate" ${locked ? "disabled" : ""}>${vs.tone === "failed" ? "重试" : "生成图片"}</button>
    <button type="button" class="secondary" data-op="library" ${locked ? "disabled" : ""}>从资产库选</button>
  </div>`;
  const brief = !hasImage && (slot?.description || ref?.description)
    ? `<p class="v2-slot-brief">${esc((slot?.description || ref?.description).split(/\n\s*\n/)[0])}</p>` : "";

  const historyCount = hasImage ? (slot?.history || []).filter(h => h && h.id && h.id !== slot.asset?.id).length : 0;
  const redoLabel = cascadeCount > 1 ? `重新生成 ${cascadeCount} 张` : "重新生成";
  const footActions = [
    hasImage ? `<button type="button" class="v2-card-act${cascadeCount > 1 ? " is-cascade" : ""}" data-op="generate" ${locked ? "disabled" : ""}>${redoLabel}</button>` : "",
    historyCount > 0 ? `<button type="button" class="v2-card-act" data-op="compare" ${locked ? "disabled" : ""}>对比（${historyCount + 1}）</button>` : "",
    isScriptRef ? `<button type="button" class="studio-need-detail" data-need-detail="${refIndex}">设定</button>` : ""
  ].filter(Boolean).join("");

  const menuItems = [
    `<button data-op="generate">${hasImage ? redoLabel : "生成图片"}</button>`,
    `<button data-op="upload">上传图片</button>`,
    `<button data-op="library">从资产库选</button>`,
    number ? `<button data-op="move">移到指定位置</button>` : "",
    !isScriptRef && slot?.asset ? `<button data-op="remove">移除当前图片</button>` : "",
    !isScriptRef && number ? `<button data-op="delete" class="danger">删除槽位</button>` : ""
  ].filter(Boolean).join("");

  const sig = [
    cardKey, number, name, slot?.asset?.id || "", slot?.asset?.missing ? "1" : "0",
    slot?.asset?.source || "", slot?.stale ? "1" : "0", slot?.deps_stale ? "1" : "0",
    historyCount, slot?.history?.[0]?.id || "",
    vs.tone, vs.badge, vs.sub, vs.overlayText, locked ? "1" : "0",
    refIndex, parents.join(","), children.join(","),
    parents.map(labelForRef).join(","), children.map(labelForRef).join(",")
  ].join("|");

  return `<article class="v2-slot-card${hasImage ? "" : " is-empty"}${isScriptRef ? " is-script-ref" : ""}" data-card-key="${esc(cardKey)}"${number ? ` data-number="${number}"` : ""}${isScriptRef ? ` data-ref-index="${refIndex}"` : ""} data-asset="${esc(slot?.asset?.id || "")}" data-slot-state="${vs.tone}" data-state-sig="${esc(sig)}">
    ${number ? `<button type="button" class="icon-button v2-grip" title="拖动排序" aria-label="移动槽位 ${number} · ${esc(name)}" ${locked ? "disabled" : ""}><svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M8 4h2v3H8zm6 0h2v3h-2zM8 11h2v3H8zm6 0h2v3h-2zM8 18h2v3H8zm6 0h2v3h-2z"/></svg></button>` : ""}
    ${hasImage ? `<a href="${url("refs/" + number)}">${thumb}${caption}</a>`
      : `<button type="button" class="v2-empty-slot" popovertarget="${menu}" ${locked ? "disabled" : ""}>${thumb}${caption}</button>${quick}${brief}`}
    <button type="button" class="icon-button v2-slot-more" popovertarget="${menu}" aria-label="管理 ${displayNum ? displayNum + " · " : ""}${esc(name)}" title="更多操作" ${locked ? "disabled" : ""}><svg aria-hidden="true"><use href="#i-more"/></svg></button>
    ${slot?.asset?.missing ? '<div class="v2-slot-repair"><span>图片缺失</span><button class="secondary" data-repair>重新选图</button></div>' : ""}
    ${lineageHtml}
    ${footActions ? `<div class="v2-slot-foot">${footActions}</div>` : ""}
    <div id="${menu}" popover class="v2-slot-menu">${menuItems}</div>
    <p role="status" hidden></p>
  </article>`;
}

function renderBatchPanel(panel, batch, slots, references, {pendingOnly, go, onStop, onRetry, onDismiss, focusSlot, focusRef}) {
  if (!panel) return;
  if (!batch || batch.dismissed || !batch.items.length) {
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }
  const items = batch.items;
  const total = items.length;
  const done = items.filter(x => x.state === "done").length;
  const running = items.find(x => x.state === "running");
  const queued = items.filter(x => x.state === "queued").length;
  const failed = items.filter(x => x.state === "failed");
  const cancelled = items.filter(x => x.state === "cancelled").length;
  const tone = batch.active ? "running" : failed.length ? "failed" : cancelled ? "warn" : "done";
  const headline = batch.active
    ? (batch.cancelRequested
      ? `正在停止队列 · 等待「${running?.name || "当前项"}」完成后停止`
      : `按依赖顺序生成参考图 · 已完成 ${done}/${total}${running ? ` · 正在生成「${running.name}」` : ""}`)
    : (failed.length || cancelled
      ? `队列已结束 · 已完成 ${done}/${total}`
      : `全部完成 · 已生成 ${done}/${total} 张参考图`);
  const retryable = batch.active ? [] : items.filter(x =>
    (x.state === "failed" || x.state === "cancelled") && references[x.refIndex]
  );
  const stats = [
    done ? `<span class="v2-ref-badge" data-state="done">已完成 ${done}</span>` : "",
    running ? `<span class="v2-ref-badge" data-state="running">生成中 1</span>` : "",
    queued ? `<span class="v2-ref-badge" data-state="queued">排队 ${queued}</span>` : "",
    failed.length ? `<span class="v2-ref-badge" data-state="failed">失败 ${failed.length}</span>` : "",
    cancelled ? `<span class="v2-ref-badge" data-state="warn">已暂停 ${cancelled}</span>` : ""
  ].filter(Boolean).join("");
  const chipIcon = state => state === "done" ? '<svg aria-hidden="true"><use href="#i-check"/></svg>'
    : state === "running" ? '<span class="v2-spinner is-sm" aria-hidden="true"></span>'
    : state === "queued" ? '<svg aria-hidden="true"><use href="#i-clock"/></svg>'
    : '<svg aria-hidden="true"><use href="#i-alert"/></svg>';
  const chipLabel = {done: "已完成", running: "生成中", queued: "排队中", failed: "失败", cancelled: "已暂停"};
  const chips = items.map(x => {
    const resolved = references[x.refIndex] ? referenceSlot(slots, references[x.refIndex], x.refIndex + 1).index + 1 : 0;
    const slotNum = resolved || x.slotNumber;
    const body = `${chipIcon(x.state)}<span class="studio-ref-chip-name">${esc(x.name)}</span><small>${esc(x.message && x.state === "cancelled" ? x.message : (chipLabel[x.state] || x.state))}</small>`;
    if (x.state === "done" && (slotNum || x.refIndex >= 0)) {
      return `<button type="button" class="studio-ref-chip" data-state="done" data-jump-slot="${slotNum || ""}" data-jump-ref-chip="${x.refIndex}" title="定位到 ${esc(x.name)}">${body}</button>`;
    }
    return `<span class="studio-ref-chip" data-state="${esc(x.state)}"${x.error ? ` title="${esc(x.error)}"` : ""}>${body}</span>`;
  }).join("");
  const headIcon = tone === "running" ? '<span class="v2-spinner is-sm" aria-hidden="true"></span>'
    : tone === "done" ? '<svg aria-hidden="true"><use href="#i-check"/></svg>'
    : '<svg aria-hidden="true"><use href="#i-alert"/></svg>';
  const compactDone = !batch.active && !failed.length && !cancelled;
  panel.hidden = false;
  panel.dataset.state = tone;
  panel.dataset.compact = compactDone ? "1" : "0";
  panel.innerHTML = `<div class="studio-ref-batch-head">
      <div class="studio-ref-batch-title">${headIcon}<strong>${esc(headline)}</strong></div>
      <div class="studio-ref-batch-meta">${stats}
        ${batch.active ? `<button type="button" class="secondary" data-batch-stop ${batch.cancelRequested ? "disabled" : ""}>${batch.cancelRequested ? "正在停止…" : "停止队列"}</button>` : ""}
        ${!batch.active && retryable.length ? `<button type="button" class="secondary" data-batch-retry>重试未完成（${retryable.length}）</button>` : ""}
        ${!batch.active ? `<button type="button" class="icon-button" data-batch-dismiss aria-label="关闭进度面板" title="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button>` : ""}
      </div>
    </div>
    ${compactDone ? "" : `<div class="studio-ref-progress" role="progressbar" aria-label="批量生图进度" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}"><div class="studio-ref-progress-fill" data-progress-fill></div></div>
    <div class="studio-ref-batch-items">${chips}</div>`}
    ${failed.length ? `<ul class="studio-ref-batch-errors">${failed.map(x => `<li><strong>${esc(x.name)}</strong>：${esc(x.error || "生成失败")}</li>`).join("")}</ul>` : ""}`;
  const fill = panel.querySelector("[data-progress-fill]");
  if (fill) fill.style.width = (total ? Math.round((done / total) * 100) : 0) + "%";
  const stopBtn = panel.querySelector("[data-batch-stop]");
  if (stopBtn) stopBtn.onclick = onStop;
  const retryBtn = panel.querySelector("[data-batch-retry]");
  if (retryBtn) retryBtn.onclick = () => onRetry(retryable.map(x => x.refIndex));
  const dismissBtn = panel.querySelector("[data-batch-dismiss]");
  if (dismissBtn) dismissBtn.onclick = onDismiss;
  panel.querySelectorAll("[data-jump-slot]").forEach(btn => {
    btn.onclick = () => {
      const num = Number(btn.dataset.jumpSlot);
      const refIdx = Number(btn.dataset.jumpRefChip);
      if (pendingOnly && num) go("refs/" + num);
      else if (refIdx >= 0 && focusRef) focusRef(refIdx);
      else if (num) focusSlot(num);
    };
  });
}

async function showReferenceDetail(view, p, slot, {back, url, go, reload, current, boardNumber, sharedIndex,
  pick, compare, redo, redoLabel, readPrompt, showSharedImage, number, filled, slotRoute,
  ver, slots, referenceState, referenceBatch, onReferenceUpdate}) {
  const asset = slot.asset;
  const historyCount = (slot.history || []).filter(h => h && h.id && h.id !== asset?.id).length;
  const pos = filled.findIndex(item => item.number === number);
  const prev = pos > 0 ? filled[pos - 1] : null;
  const next = pos >= 0 && pos < filled.length - 1 ? filled[pos + 1] : null;
  const pager = filled.length > 1 ? `<nav class="v2-ref-pager" aria-label="切换参考图">
    <button type="button" class="icon-button" data-ref-prev ${prev ? `title="上一张：${esc(prev.slot.name)}（←）" aria-label="上一张：${esc(prev.slot.name)}"` : 'title="已是第一张" aria-label="上一张" disabled'}><svg aria-hidden="true"><use href="#i-prev"/></svg></button>
    <span class="v2-ref-counter">${pos + 1} / ${filled.length}</span>
    <button type="button" class="icon-button" data-ref-next ${next ? `title="下一张：${esc(next.slot.name)}（→）" aria-label="下一张：${esc(next.slot.name)}"` : 'title="已是最后一张" aria-label="下一张" disabled'}><svg aria-hidden="true"><use href="#i-next"/></svg></button>
  </nav>` : "";
  const arrows = filled.length > 1 ? `
    ${prev ? `<button type="button" class="icon-button v2-ref-arrow is-prev" data-ref-prev title="上一张：${esc(prev.slot.name)}（←）" aria-label="上一张：${esc(prev.slot.name)}"><svg aria-hidden="true"><use href="#i-prev"/></svg></button>` : ""}
    ${next ? `<button type="button" class="icon-button v2-ref-arrow is-next" data-ref-next title="下一张：${esc(next.slot.name)}（→）" aria-label="下一张：${esc(next.slot.name)}"><svg aria-hidden="true"><use href="#i-next"/></svg></button>` : ""}` : "";
  view.innerHTML = `<div class="v2-ref-nav">${back}${pager}</div><div class="v2-ref-preview"><section><header class="v2-ref-heading"><h2><span class="v2-ref-slot-num">${number} ·</span> ${esc(asset.name)}</h2><div class="v2-tools"><button type="button" class="secondary" data-redo-detail>${esc(redoLabel || "重新生成")}</button>${historyCount > 0 ? `<button type="button" class="secondary" data-compare-detail>对比（${historyCount + 1}）</button>` : ""}<button type="button" class="icon-button v2-detail-more" popovertarget="ref-detail-menu" aria-label="更多操作" title="更多操作"><svg aria-hidden="true"><use href="#i-more"/></svg></button></div><div id="ref-detail-menu" popover class="v2-slot-menu"><button type="button" data-repick>从资产库选</button></div></header>
    <p class="v2-detail-redo-status" data-redo-status role="status" hidden></p>
    <figure><div class="v2-ref-stage"><a href="/api/mv2/assets/${asset.id}" target="_blank" rel="noopener" aria-label="查看原尺寸图片">${img(asset)}</a>${arrows}</div>
    ${asset.source === "上传" ? "<figcaption>本地上传，无生图提示词</figcaption>" : ""}</figure></section>
    ${asset.source === "生成" ? `<section><header class="v2-ref-heading"><h3>生图提示词</h3>
    <button class="icon-button" id="copy-ref" title="复制完整提示词" aria-label="复制完整提示词" disabled><svg aria-hidden="true"><use href="#i-copy"/></svg></button>
    <small role="status">正在读取…</small></header><div class="v2-prompt-text"></div></section>` : ""}</div>`;
  const syncDetailBusy = () => {
    const own = referenceState?.(number);
    const batch = referenceBatch?.();
    const anyBusy = Boolean(batch?.active) || (slots || []).some((_, i) => ["running", "saving"].includes(referenceState?.(i + 1)?.state));
    const statusEl = view.querySelector("[data-redo-status]");
    const redoBtnEl = view.querySelector("[data-redo-detail]");
    const moreBtnEl = view.querySelector(".v2-detail-more");
    const repickBtnEl = view.querySelector("[data-repick]");
    const cmpBtnEl = view.querySelector("[data-compare-detail]");
    if (redoBtnEl) redoBtnEl.disabled = anyBusy;
    if (moreBtnEl) moreBtnEl.disabled = anyBusy;
    if (repickBtnEl) repickBtnEl.disabled = anyBusy;
    if (cmpBtnEl) cmpBtnEl.disabled = Boolean(own && ["running", "saving"].includes(own.state));
    if (statusEl) {
      if (own && own.message) {
        statusEl.hidden = false;
        statusEl.dataset.state = own.state || "running";
        statusEl.textContent = own.message;
      } else if (batch?.active) {
        const runningItem = batch.items.find(x => x.state === "running");
        statusEl.hidden = false;
        statusEl.dataset.state = "running";
        statusEl.textContent = runningItem ? `正在生成「${runningItem.name}」…` : "参考图任务进行中…";
      } else {
        statusEl.hidden = true;
        statusEl.textContent = "";
        delete statusEl.dataset.state;
      }
    }
  };
  syncDetailBusy();
  onReferenceUpdate?.((version, project) => {
    if (version !== ver || !current()) return;
    syncDetailBusy();
    if (project) {
      p.updated = project.updated;
      const nextSlot = scriptSlots(project, ver)[number - 1];
      if (nextSlot?.asset?.id && nextSlot.asset.id !== asset.id) {
        queueMicrotask(() => {
          if (!current()) return;
          if (reload) void reload(project);
          else void go(slotRoute(number));
        });
      }
    }
  });
  if (filled.length > 1) {
    if (prev) view.querySelectorAll("[data-ref-prev]").forEach(btn => btn.onclick = () => go(slotRoute(prev.number)));
    if (next) view.querySelectorAll("[data-ref-next]").forEach(btn => btn.onclick = () => go(slotRoute(next.number)));
    const onKey = event => {
      if (!view.isConnected || !current()) { document.removeEventListener("keydown", onKey); return; }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (document.querySelector("dialog[open]")) return;
      if (event.target.closest?.("input, textarea, select, [contenteditable]")) return;
      if (event.key === "ArrowLeft" && prev) { event.preventDefault(); go(slotRoute(prev.number)); }
      else if (event.key === "ArrowRight" && next) { event.preventDefault(); go(slotRoute(next.number)); }
    };
    document.addEventListener("keydown", onKey);
  }
  const detailMenu = view.querySelector("#ref-detail-menu");
  const detailMore = view.querySelector(".v2-detail-more");
  if (detailMenu && detailMore) {
    detailMenu.addEventListener("toggle", () => {
      if (!detailMenu.matches(":popover-open")) return;
      const rect = detailMore.getBoundingClientRect();
      detailMenu.style.left = Math.max(4, Math.min(innerWidth - detailMenu.offsetWidth - 4, rect.right - detailMenu.offsetWidth)) + "px";
      detailMenu.style.top = (rect.bottom + detailMenu.offsetHeight < innerHeight ? rect.bottom + 4 : Math.max(4, rect.top - detailMenu.offsetHeight - 4)) + "px";
    });
  }
  view.querySelector("[data-repick]").onclick = () => {
    detailMenu?.hidePopover();
    pick();
  };
  const cmpBtn = view.querySelector("[data-compare-detail]");
  if (cmpBtn && compare) cmpBtn.onclick = compare;
  const redoBtn = view.querySelector("[data-redo-detail]");
  if (redoBtn && redo) redoBtn.onclick = () => redo(view);
  const uses = p.boards.flatMap((board, i) => board.refs.flatMap((ref, j) => {
    if (ref.asset.id !== asset.id) return [];
    return board.clips.flatMap((clip, k) => picturesOf(clip).includes(j + 1)
      ? [link(url("board/" + (i + 1) + "/" + (k + 1)), cutName(p, i + 1, boardNumber) + " · 镜 " + shotNumber(k) + (clip.picture === j + 1 ? " · 主参考" : ""))] : []);
  }));
  view.insertAdjacentHTML("beforeend", `<section class="studio-uses"><h3>提示词用到这张图的镜头 · ${uses.length}</h3><div class="v2-tools">${uses.join("") || "还没有镜头用到这张图"}</div></section>`);
  if (sharedIndex >= 0) {
    const panel = document.createElement("details");
    panel.innerHTML = `<summary>当前分镜使用的图</summary>`;
    const body = document.createElement("div");
    panel.append(body);
    view.append(panel);
    await showSharedImage(boardNumber, sharedIndex + 1, body);
    if (!current()) return;
    const links = p.boards[boardNumber - 1].clips.flatMap((clip, i) => clip.picture === sharedIndex + 1 ? [link(url("board/" + boardNumber + "/" + (i + 1)), "镜 " + (i + 1))] : []);
    body.insertAdjacentHTML("beforeend", `<div class="v2-tools">主参考镜头 · ${links.join(" ") || "暂无"}</div>`);
  }
  if (asset.source === "生成") {
    const status = view.querySelector(".v2-ref-preview small[role=status]");
    try {
      const {prompt} = await readPrompt(asset.id);
      if (!current()) return;
      const text = view.querySelector(".v2-prompt-text");
      const framing = prompt.match(/\r?\n[\t ]*\r?\n(?=\s*\d+:\d+[\s，,]*(?:完整环境设计图|单件道具设计图|横版))/);
      if (framing) {
        text.innerHTML = `<p>${esc(prompt.slice(0, framing.index))}</p><details><summary>构图要求</summary><p>${esc(prompt.slice(framing.index + framing[0].length))}</p></details>`;
      } else text.textContent = prompt;
      status.textContent = "";
      const copy = view.querySelector("#copy-ref");
      copy.disabled = false;
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(prompt);
          status.textContent = "已复制完整提示词";
        } catch {
          let field = text.querySelector("textarea");
          if (!field) {
            field = document.createElement("textarea");
            field.readOnly = true;
            field.setAttribute("aria-label", "完整提示词");
            field.value = prompt;
            text.replaceChildren(field);
          }
          field.focus();
          field.select();
          status.textContent = "已选中全文，请使用系统复制操作";
        }
      };
    } catch (error) { status.textContent = error.message; }
  }
}

export async function renderReferences(view, p, page) {
  const {ver, n, detail, boardNumber, url, go, current, showSharedImage, readPrompt} = page;
  const slots = scriptSlots(p, ver);
  const slot = slots[n - 1];
  const workingBoard = p.boards[boardNumber - 1]?.script === ver ? p.boards[boardNumber - 1] : null;
  const sharedIndex = s => workingBoard?.refs.findIndex(r => r.slot_id ? r.slot_id === s.slot_id :
    r.name === s.name && slots.filter(other => other.name === s.name).length === 1 &&
    workingBoard.refs.filter(other => other.name === s.name).length === 1) ?? -1;
  const back = link(url("refs"), page.backLabel || "‹ 返回准备素材");
  if (slot && detail === "library") {
    view.innerHTML = back;
    return pickSlot(slot, n, page, () => go("refs"));
  }
  if (slot?.asset) {
    const filled = slots.map((s, i) => ({slot: s, number: i + 1})).filter(item => item.slot.asset);
    const fromScript = page.params?.get("from") === "script";
    const slotRoute = num => "refs/" + num + (ver ? "?v=" + ver + (fromScript ? "&from=script" : "") : "");
    const refs = p.scripts[ver - 1]?.document?.references || [];
    const detailGraph = buildDependencyGraph(refs);
    const refIdx = refs.findIndex((r, j) => referenceSlot(slots, r, j + 1).index === n - 1);
    const downstream = refIdx >= 0 ? detailGraph.cascadeIndices([refIdx]).filter(idx => idx !== refIdx) : [];
    const redoLabel = downstream.length ? `重新生成 ${downstream.length + 1} 张` : "重新生成";
    const compare = () => openReferenceCompare(slot, n, {
      slots,
      references: refs,
      onRestore: async (chosen, {restoreMatched}) => {
        await page.post("slots/" + n + page.slotRevision(), {asset: chosen.id, restore_matched: restoreMatched});
        await go(slotRoute(n));
      }
    });
    const redo = hostView => {
      const dialog = document.createElement("dialog");
      dialog.id = "ref-form";
      dialog.setAttribute("aria-labelledby", "ref-detail-redo-title");
      const linkedRef = refIdx >= 0 ? refs[refIdx] : null;
      const effectiveRatio = linkedRef?.aspect_ratio || slot.aspect_ratio || "16:9";
      const draft = (slot.stale && linkedRef?.description)
        ? linkedRef.description
        : (slot.description || (slot.asset?.source === "生成" ? slot.asset.instruction : "") || "");
      const filledDownstream = downstream.filter(dIdx => referenceSlot(slots, refs[dIdx], dIdx + 1).hasImage);
      const cascadeNote = filledDownstream.length
        ? `<p class="v2-cascade-hint">重新生成这张图后，会按依赖顺序接着重新生成：<strong>${esc(filledDownstream.map(i => refs[i].name).join(" → "))}</strong>（旧图保留在历史与资产库）。</p>`
        : "";
      dialog.innerHTML = `<header class="dialog-heading"><h2 id="ref-detail-redo-title">为槽位 ${n} · ${esc(slot.name)} 重新生成</h2>
        <button type="button" class="icon-button" data-close title="关闭" aria-label="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></header>
        <div data-form><form id="generate">${refFormatBar(slot, effectiveRatio)}${cascadeNote}
        ${refPromptField(draft)}
        ${refPromptFooter(filledDownstream.length ? `重新生成 ${filledDownstream.length + 1} 张` : "重新生成")}</form></div>`;
      hostView.append(dialog);
      dialog.querySelector("[data-close]").onclick = () => dialog.close();
      dialog.addEventListener("close", () => dialog.remove(), {once: true});
      const formEl = dialog.querySelector("form");
      bindVaryPrompt(formEl, {post: page.post, ver, target: slot, originalDraft: draft});
      bind(formEl, async fields => {
        const instruction = fields.get("instruction");
        const aspectRatio = fields.get("aspect_ratio") || effectiveRatio;
        dialog.close();
        const startMsg = "正在重新生成参考图…";
        if (!filledDownstream.length) {
          page.referenceProgress?.(p.id, ver, n, slot.name, startMsg, undefined, "running");
          let latest;
          try {
            latest = await page.post("slots/" + n + page.slotRevision(), {script: ver || null, instruction, aspect_ratio: aspectRatio});
          } catch (error) {
            page.referenceProgress?.(p.id, ver, n, slot.name, error.message || "重新生成失败", undefined, "failed");
            return;
          }
          p.updated = latest.updated;
          page.referenceProgress?.(p.id, ver, n, slot.name, "", latest);
          return;
        }
        const queueRefs = [refIdx, ...filledDownstream];
        const batch = {
          active: true,
          cancelRequested: false,
          dismissed: false,
          items: queueRefs.map((rIdx, idx) => {
            const r = refs[rIdx];
            const info = referenceSlot(slots, r, rIdx + 1);
            return {
              refIndex: rIdx,
              name: idx === 0 ? slot.name : r.name,
              slotNumber: idx === 0 ? n : info.index + 1,
              state: idx === 0 ? "running" : "queued",
              message: idx === 0 ? startMsg : "排队中",
              error: ""
            };
          })
        };
        page.setReferenceBatch?.(batch);
        page.referenceProgress?.(p.id, ver, n, slot.name, startMsg, undefined, "running");
        let latest = p;
        for (let i = 0; i < batch.items.length; i++) {
          const item = batch.items[i];
          if (i > 0 && batch.cancelRequested) {
            for (let j = i; j < batch.items.length; j++) {
              batch.items[j].state = "cancelled";
              batch.items[j].message = "已手动停止";
            }
            break;
          }
          const curSlots = scriptSlots(latest, ver);
          const slotNum = i === 0 ? n : referenceSlot(curSlots, refs[item.refIndex], item.refIndex + 1).index + 1;
          item.slotNumber = slotNum;
          item.state = "running";
          const msg = i === 0 ? startMsg : `正在重新生成依赖图「${item.name}」…`;
          item.message = msg;
          page.setReferenceBatch?.(batch);
          page.referenceProgress?.(p.id, ver, slotNum, item.name, msg, undefined, "running");
          try {
            const body = {
              script: ver || null,
              instruction: i === 0 ? instruction : refs[item.refIndex].description,
              ...(i === 0 ? {aspect_ratio: aspectRatio} : {})
            };
            latest = await page.post("slots/" + slotNum + page.slotRevision(), body);
          } catch (error) {
            item.state = "failed";
            item.error = error.message || "重新生成失败";
            item.message = item.error;
            for (let j = i + 1; j < batch.items.length; j++) {
              batch.items[j].state = "cancelled";
              batch.items[j].message = "上游失败，已跳过";
            }
            batch.active = false;
            page.referenceProgress?.(p.id, ver, slotNum, item.name, item.error, undefined, "failed");
            page.setReferenceBatch?.(batch);
            return;
          }
          p.updated = latest.updated;
          item.state = "done";
          item.message = "已生成 · 槽位 " + slotNum;
          page.referenceProgress?.(p.id, ver, slotNum, item.name, "", latest);
          page.setReferenceBatch?.(batch, latest);
        }
        batch.active = false;
        page.setReferenceBatch?.(batch, latest);
      });
      dialog.showModal();
      dialog.querySelector("textarea")?.focus();
    };
    return showReferenceDetail(view, p, slot, {back, url, go, reload: page.reload, current, boardNumber, number: n, filled, slotRoute,
      sharedIndex: sharedIndex(slot), pick: () => pickSlot(slot, n, page), compare, redo, redoLabel, readPrompt, showSharedImage,
      ver, slots, referenceState: page.referenceState, referenceBatch: page.referenceBatch, onReferenceUpdate: page.onReferenceUpdate});
  }

  const references = p.scripts[ver - 1]?.document?.references || [];
  const graph = buildDependencyGraph(references);
  const viewKey = "mv2-refs-view-" + p.id;
  let viewMode = graph.hasDependencies && sessionStorage.getItem(viewKey) === "tree" ? "tree" : "order";
  const isBatchActive = () => !!page.referenceBatch?.()?.active;
  const isAnyBusy = () => isBatchActive() || slots.some((_, i) => ["running", "saving"].includes(page.referenceState(i + 1)?.state));
  const missing = () => missingReferenceIndices(slots, references).length;
  const staleCount = () => staleReferenceIndices(slots, references, graph).length;
  const coverage = () => {
    if (!references.length) return `${slots.filter(s => s.asset && !s.asset.missing).length} 张可用`;
    const parts = [referenceSummary(references.length, missing(), staleCount())];
    if (graph.edges.length) parts.push(`${graph.edges.length} 组依赖关系`);
    return parts.join(" · ");
  };

  const pending = page.pendingOnly;
  const empty = !ver && !slots.length;
  const treeDisabledTip = "本版剧本各参考图之间暂无依赖关系";
  const viewSwitch = !pending && references.length ? `<div class="segmented tab-strip v2-ref-view-switch" role="tablist" aria-label="参考图显示方式">
    <button type="button" role="tab" data-ref-view="order" aria-selected="${viewMode === "order"}">顺序</button>
    <button type="button" role="tab" data-ref-view="tree" aria-selected="${viewMode === "tree"}"${graph.hasDependencies ? "" : ` aria-disabled="true" title="${treeDisabledTip}" data-tooltip="${treeDisabledTip}"`}>依赖图</button>
  </div>` : "";
  const heading = empty ? emptyStep("image", "暂无参考图", "参考图用来保持角色、场景和道具的外观一致。可以在这里提前备图，也可以按剧本清单补齐。",
    nextStepAction(p, url) + '<button type="button" class="secondary" id="empty-slot">提前准备参考图</button>') :
    `<header class="v2-ref-heading studio-bar">
      <div>
        <span class="muted" data-ref-coverage>${coverage()} · 已用 ${slots.length}/9 个槽位</span>
      </div>
      <div class="v2-tools">
        ${viewSwitch}
        ${pending ? `<label class="studio-pending-filter"><input type="checkbox" data-pending-filter checked>只看待补（<span data-missing-count>${missing()}</span>）</label>` : `<span data-missing-count hidden>${missing()}</span>`}
        ${references.length ? `<button type="button" class="primary" id="generate-all" hidden>生成全部缺图</button><button type="button" class="secondary" id="regenerate-all" hidden>重新生成全部</button><span role="status"></span>` : ""}
        ${!pending && slots.length < 9 ? '<button type="button" class="secondary" id="empty-slot"><svg aria-hidden="true"><use href="#i-plus"/></svg>添加空槽位</button>' : ""}
      </div>
    </header>`;

  view.innerHTML = `${heading}
    <section class="studio-ref-batch" data-ref-batch hidden aria-live="polite"></section>
    <div data-requirements></div>
    <span data-sort-status role="status"></span>
    ${workingBoard ? `<div class="v2-tools"><strong>当前分镜共用图</strong>${workingBoard.refs.map((r, i) => link(url("board/" + boardNumber + "/ref/" + (i + 1)), r.name)).join("")}</div>` : ""}
    <div class="v2-ref-board" data-ref-board data-view-mode="${viewMode}" ${pending ? "hidden" : ""}>
      <div class="v2-order-viewport" data-order-view ${viewMode === "tree" ? "hidden" : ""}>
        <div class="v2-slot-list" data-order-list></div>
      </div>
      <div class="v2-dep-canvas" data-tree-view ${viewMode === "order" ? "hidden" : ""}>
        <div class="v2-dep-world" data-tree-world>
          <svg class="v2-dep-svg" data-tree-svg aria-hidden="true"></svg>
          <div class="v2-dep-content" data-tree-content>
            <div class="v2-dep-layers" data-tree-layers></div>
            <section class="v2-dep-standalone" data-tree-standalone hidden>
              <header class="v2-dep-layer-head"><h3>独立素材</h3><span class="muted">无前后依赖</span></header>
              <div class="v2-dep-standalone-grid" data-tree-standalone-grid></div>
            </section>
          </div>
        </div>
        <div class="v2-canvas-hud" role="toolbar" aria-label="画布缩放控制">
          <button type="button" class="icon-button" data-zoom-out title="缩小" aria-label="缩小"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 12h14"/></svg></button>
          <span class="v2-canvas-zoom" data-zoom-label>100%</span>
          <button type="button" class="icon-button" data-zoom-in title="放大" aria-label="放大"><svg aria-hidden="true"><use href="#i-plus"/></svg></button>
          <button type="button" class="v2-canvas-fit" data-zoom-fit title="适应画面（双击空白处也可复位）">适应画面</button>
        </div>
      </div>
    </div>
    <input type="file" hidden id="ref-file" accept="image/png,image/jpeg,image/webp">
    <dialog id="ref-form" aria-labelledby="ref-dialog-title"><header class="dialog-heading"><h2 id="ref-dialog-title"></h2>
    <button type="button" class="icon-button" data-close title="关闭" aria-label="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></header><div data-form></div></dialog>`;

  const filter = view.querySelector("[data-pending-filter]");
  if (filter) filter.onchange = () => go("refs?v=" + ver + (filter.checked ? "&filter=needs" : ""));

  const boardEl = view.querySelector("[data-ref-board]");
  const orderViewEl = view.querySelector("[data-order-view]");
  const orderEl = view.querySelector("[data-order-list]");
  const canvasEl = view.querySelector("[data-tree-view]");
  const worldEl = view.querySelector("[data-tree-world]");
  const svgEl = view.querySelector("[data-tree-svg]");
  const layersEl = view.querySelector("[data-tree-layers]");
  const standaloneSecEl = view.querySelector("[data-tree-standalone]");
  const standaloneGridEl = view.querySelector("[data-tree-standalone-grid]");
  const zoomLabelEl = view.querySelector("[data-zoom-label]");

  const canvasCtrl = canvasEl && worldEl
    ? createCanvasController(canvasEl, worldEl, {zoomLabel: zoomLabelEl})
    : null;
  if (canvasCtrl) {
    view.querySelector("[data-zoom-in]").onclick = () => canvasCtrl.zoomBy(1.2);
    view.querySelector("[data-zoom-out]").onclick = () => canvasCtrl.zoomBy(1 / 1.2);
    view.querySelector("[data-zoom-fit]").onclick = () => canvasCtrl.fitToView();
  }

  const cardNodes = new Map();
  let hoveredRefIndex = null;
  let treeFitted = false;

  function makeCardElement(entry) {
    const batch = page.referenceBatch?.();
    const queuedItems = batch ? batch.items.filter(x => x.state === "queued") : [];
    const bItem = entry.refIndex >= 0 ? batch?.items.find(x => x.refIndex === entry.refIndex) : null;
    const queuedPos = bItem && bItem.state === "queued" ? queuedItems.indexOf(bItem) + 1 : 0;
    const markup = refCard(entry, {
      url,
      state: entry.number ? page.referenceState(entry.number) : null,
      batchItem: bItem,
      queuedPos,
      batchActive: isAnyBusy(),
      references,
      graph,
      slots
    });
    const probe = document.createElement("template");
    probe.innerHTML = markup.trim();
    return probe.content.firstElementChild;
  }

  function syncCardNodes(entries) {
    const liveKeys = new Set();
    for (const entry of entries) {
      liveKeys.add(entry.cardKey);
      const nextEl = makeCardElement(entry);
      const existing = cardNodes.get(entry.cardKey);
      if (!existing) {
        cardNodes.set(entry.cardKey, nextEl);
      } else if (existing.dataset.stateSig !== nextEl.dataset.stateSig) {
        if (existing.parentElement) existing.replaceWith(nextEl);
        cardNodes.set(entry.cardKey, nextEl);
      }
    }
    for (const [k, node] of cardNodes.entries()) {
      if (!liveKeys.has(k)) {
        node.remove();
        cardNodes.delete(k);
      }
    }
  }

  function redrawEdges() {
    if (viewMode !== "tree" || pending || !graph.hasDependencies) {
      svgEl?.replaceChildren();
      svgEl?.classList.remove("is-ready");
      return;
    }
    drawTreeEdges(worldEl, svgEl, graph.edges);
    if (hoveredRefIndex !== null) applyLineageHighlight(boardEl, svgEl, graph, hoveredRefIndex);
    svgEl.classList.add("is-ready");
  }

  function mountLayout(targetMode, {animate = false, refit = false} = {}) {
    const entries = buildBoardEntries(slots, references);
    syncCardNodes(entries);
    const allCards = [...cardNodes.values()];
    const place = () => {
      boardEl.dataset.viewMode = targetMode;
      if (targetMode === "order") {
        canvasEl.hidden = true;
        orderViewEl.hidden = false;
        svgEl.classList.remove("is-ready");
        orderEl.dataset.count = String(entries.length);
        entries.forEach(entry => {
          const el = cardNodes.get(entry.cardKey);
          if (el) orderEl.append(el);
        });
      } else {
        orderViewEl.hidden = true;
        canvasEl.hidden = false;
        layersEl.replaceChildren();
        if (graph.hasDependencies) {
          graph.layers.forEach((layerIndices, depth) => {
            const sec = document.createElement("section");
            sec.className = "v2-dep-layer";
            sec.dataset.depth = String(depth);
            const title = depth === 0 ? "第 1 阶 · 基础母图" : `第 ${depth + 1} 阶 · 关联素材`;
            sec.innerHTML = `<header class="v2-dep-layer-head"><h3>${title}</h3></header><div class="v2-dep-layer-grid"></div>`;
            const grid = sec.querySelector(".v2-dep-layer-grid");
            layerIndices.forEach(idx => {
              const el = cardNodes.get(`ref-${idx}`);
              if (el) grid.append(el);
            });
            layersEl.append(sec);
          });
        }
        const standaloneEntries = [
          ...graph.standalone.map(idx => entries.find(e => e.refIndex === idx)).filter(Boolean),
          ...entries.filter(e => e.refIndex < 0)
        ];
        standaloneSecEl.hidden = standaloneEntries.length === 0;
        standaloneGridEl.dataset.cols = standaloneEntries.length >= 3 ? "2" : "1";
        standaloneGridEl.replaceChildren();
        standaloneEntries.forEach(entry => {
          const el = cardNodes.get(entry.cardKey);
          if (el) standaloneGridEl.append(el);
        });
        if (refit || !treeFitted) {
          canvasCtrl?.fitToView();
          treeFitted = true;
        }
      }
      if (targetMode !== "tree") {
        hoveredRefIndex = null;
        applyLineageHighlight(boardEl, svgEl, graph, null);
      } else if (hoveredRefIndex !== null) {
        applyLineageHighlight(boardEl, svgEl, graph, hoveredRefIndex);
      }
    };

    if (animate) {
      svgEl.classList.remove("is-ready");
      void animateFlip(allCards, place, {duration: 320}).then(() => {
        if (!view.isConnected) return;
        requestAnimationFrame(redrawEdges);
      });
    } else {
      place();
      requestAnimationFrame(() => {
        if (!view.isConnected) return;
        if (targetMode === "tree" && (refit || !treeFitted)) {
          canvasCtrl?.fitToView();
          treeFitted = true;
        }
        redrawEdges();
      });
    }
  }

  mountLayout(viewMode, {animate: false, refit: true});

  view.querySelectorAll("[data-ref-view]").forEach(btn => {
    btn.onclick = () => {
      if (btn.getAttribute("aria-disabled") === "true") return;
      const next = btn.dataset.refView;
      if (next === viewMode) return;
      viewMode = next;
      sessionStorage.setItem(viewKey, viewMode);
      view.querySelectorAll("[data-ref-view]").forEach(t => t.setAttribute("aria-selected", String(t.dataset.refView === viewMode)));
      mountLayout(viewMode, {animate: true, refit: viewMode === "tree"});
    };
  });

  if (typeof ResizeObserver === "function" && canvasEl) {
    const ro = new ResizeObserver(() => {
      if (!view.isConnected) {
        ro.disconnect();
        canvasCtrl?.destroy();
        return;
      }
      if (viewMode === "tree") {
        canvasCtrl?.fitToView();
        requestAnimationFrame(redrawEdges);
      }
    });
    ro.observe(canvasEl);
  }

  // Hover / keyboard focus lineage dimming in tree view only.
  if (boardEl) {
    const setHovered = idx => {
      const nextIdx = viewMode === "tree" ? idx : null;
      if (hoveredRefIndex === nextIdx) return;
      hoveredRefIndex = nextIdx;
      applyLineageHighlight(boardEl, svgEl, graph, hoveredRefIndex);
    };
    boardEl.addEventListener("pointerover", event => {
      const jump = event.target.closest("[data-jump-ref]");
      if (jump) return setHovered(Number(jump.dataset.jumpRef));
      const card = event.target.closest(".v2-slot-card[data-ref-index]");
      if (card) setHovered(Number(card.dataset.refIndex));
    });
    boardEl.addEventListener("pointerleave", () => setHovered(null));
    boardEl.addEventListener("focusin", event => {
      const card = event.target.closest(".v2-slot-card[data-ref-index]");
      if (card) setHovered(Number(card.dataset.refIndex));
    });
    boardEl.addEventListener("focusout", event => {
      if (!boardEl.contains(event.relatedTarget)) setHovered(null);
    });
  }

  const focusCard = selector => {
    const card = boardEl?.querySelector(selector);
    if (!card) return;
    if (viewMode === "tree") canvasCtrl?.focusElement(card);
    else card.scrollIntoView({behavior: "smooth", block: "center"});
    card.classList.remove("is-highlighted");
    void card.offsetWidth;
    card.classList.add("is-highlighted");
    setTimeout(() => card.classList.remove("is-highlighted"), 1600);
  };
  const focusSlot = num => focusCard(`[data-number="${num}"]`);
  const focusRef = refIdx => focusCard(`[data-ref-index="${refIdx}"]`);

  const requirements = view.querySelector("[data-requirements]");
  const syncNeeds = references.length || pending && !p.scripts[ver - 1]?.document
    ? renderScript(requirements, p, ver, {
      ...page,
      needs: true,
      batchButton: view.querySelector("#generate-all"),
      secondaryBatchButton: view.querySelector("#regenerate-all")
    }) : null;
  if (pending && !references.length && !requirements.textContent) requirements.textContent = "本版剧本暂无参考图需求。";
  bindSlotActions(view, p, slots, page, {syncNeeds, references, graph, focusRef});

  const batchPanel = view.querySelector("[data-ref-batch]");
  const syncBatchPanel = () => {
    renderBatchPanel(batchPanel, page.referenceBatch?.(), slots, references, {
      pendingOnly: pending,
      go,
      focusSlot,
      focusRef,
      onStop: () => {
        const currentBatch = page.referenceBatch?.();
        if (!currentBatch || !currentBatch.active) return;
        currentBatch.cancelRequested = true;
        page.setReferenceBatch?.(currentBatch);
      },
      onRetry: retryIndices => {
        if (retryIndices.length) syncNeeds?.startBatch?.(retryIndices, {mode: "sync", skipConfirm: true});
      },
      onDismiss: () => {
        const currentBatch = page.referenceBatch?.();
        if (!currentBatch || currentBatch.active) return;
        currentBatch.dismissed = true;
        page.setReferenceBatch?.(currentBatch);
      }
    });
  };
  syncBatchPanel();

  page.onReferenceUpdate((version, project) => {
    if (version !== ver || !current()) return;
    if (empty) { if (project) page.reload(project); return; }
    if (project && project.updated >= p.updated) {
      p.updated = project.updated;
      slots.splice(0, slots.length, ...scriptSlots(project, ver));
    }
    mountLayout(viewMode, {animate: false});
    const covEl = view.querySelector("[data-ref-coverage]");
    if (covEl) covEl.textContent = coverage() + " · 已用 " + slots.length + "/9 个槽位";
    const count = view.querySelector("[data-missing-count]");
    if (count) count.textContent = missing();
    syncNeeds?.(project);
    syncBatchPanel();
    const add = view.querySelector("#empty-slot");
    if (add) {
      add.hidden = slots.length >= 9;
      add.disabled = isAnyBusy();
    }
  });
  if (slot) view.querySelector(`[data-number="${n}"] .v2-slot-more`)?.click();
}
