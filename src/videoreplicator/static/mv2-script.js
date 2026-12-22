import {delegateClicks, esc, readFileDataURL, shotNumber} from "./ui.js";
import {AssetLibrary} from "./catalog.js";
import {post} from "./http.js";
import {badge, choose, icon, state} from "./app.js";
import {bind, emptyStep, holdPage, link, referenceFormat} from "./mv2-forms.js";
import {buildDependencyGraph} from "./mv2-ref-graph.js";

export function scriptSlots(project, version) {
  return project.slots.filter(slot => slot.script === (version || 1));
}

export function referenceSlot(slots, ref, number){
  const matches=s=>s.reference && number ? s.reference===number : s.name===ref.name && s.description===ref.description;
  const pending=slots.findIndex(s=>matches(s) && (!s.asset || s.asset.missing));
  const used=slots.findIndex(s=>matches(s) && s.asset && !s.asset.missing);
  const index=used>=0?used:pending;
  const full=index<0 && slots.length>=9;
  const label=used>=0?"重新生成":"生成图片";
  return {
    pending, index, full, label,
    hasImage: used>=0,
    stale: used>=0 && !!slots[used].stale,
    depsStale: used>=0 && !!slots[used].deps_stale
  };
}

export function missingReferenceIndices(slots, references) {
  return references.flatMap((ref, i) => referenceSlot(slots, ref, i+1).hasImage ? [] : [i]);
}

export function staleReferenceIndices(slots, references, graph = buildDependencyGraph(references)) {
  const roots = references.flatMap((ref, i) => {
    const info = referenceSlot(slots, ref, i + 1);
    return info.hasImage && (info.stale || info.depsStale) ? [i] : [];
  });
  return graph.cascadeIndices(roots);
}

export function referenceSummary(total, missing, stale) {
  const counts = [missing ? `已有 ${total-missing}/${total} 张，还缺 ${missing} 张` : `${total} 张已备齐`];
  if (stale) counts.push(`${stale} 张待同步`);
  return counts.join(" · ");
}

// The 设定 lists, in the order their reference pictures are listed.
const ENTITY_LISTS = [["characters","character","人物"],["groups","group","群体"],["locations","location","地点"],["props","prop","道具"]];
const SHORT_FIELDS = new Set(["title","name","time_range","location"]);

function bindScriptEditor(view, edit, draftKey, groupCount) {
  const home = view.querySelector(".v2-edit");
  let activeEditor;

  function editState(button, label, icon) {
    button.title = label;
    button.setAttribute("aria-label", label);
    button.querySelector("use").setAttribute("href", "#i-" + icon);
  }

  function endInline() {
    if (!activeEditor) return;
    home.append(edit);
    activeEditor.reading.hidden = false;
    const {button} = activeEditor;
    editState(button, button.dataset.actionLabel, "edit");
    activeEditor = null;
  }

  const draft = JSON.parse(sessionStorage.getItem(draftKey) || "{}");
  const status = edit.querySelector("[data-draft]");
  for (const [name, value] of Object.entries(draft)) {
    const field = edit.elements.namedItem(name);
    if (field) field.value = value;
  }
  if (Object.keys(draft).length) status.textContent = "已恢复本版草稿";
  edit.oninput = ({target}) => {
    if (!target.name) return;
    draft[target.name] = target.value;
    sessionStorage.setItem(draftKey, JSON.stringify(draft));
    status.textContent = "草稿已暂存";
  };
  function choose(group) {
    edit.querySelectorAll("[data-fields]").forEach(el => el.hidden = el.dataset.fields !== String(group));
  }
  edit.addEventListener("invalid", ({target}) => {
    const group = target.closest("[data-fields]");
    if (group) choose(group.dataset.fields);
  }, true);
  const discard = edit.querySelector("[data-discard]");
  if (discard) {
    discard.onclick = () => {
      for (const k of Object.keys(draft)) delete draft[k];
      sessionStorage.removeItem(draftKey);
      edit.reset();
      status.textContent = "";
      endInline();
    };
  }
  choose(Math.min(groupCount - 1, 0));

  delegateClicks(view.querySelector(".v2-script-text"), {
    "[data-edit-group]": button => {
      const wasOpen = activeEditor?.button === button;
      endInline();
      if (wasOpen) return;
      const container = button.closest("header").parentElement;
      const reading = container.querySelector("[data-reading]");
      choose(button.dataset.editGroup);
      container.querySelector("[data-inline]").append(edit);
      reading.hidden = true;
      activeEditor = {button, reading};
      editState(button, "返回阅读", "back");
      edit.querySelector("[data-fields]:not([hidden]) :is(textarea,input,select)")?.focus({preventScroll:true});
    },
  });
  return endInline;
}

function bindReferenceGeneration(view, p, ver, references, {post, slotRevision, referenceProgress, referenceBatch, setReferenceBatch, pendingOnly, current, referenceState, batchButton, secondaryBatchButton}) {
  if (!batchButton) return;
  const graph = buildDependencyGraph(references);
  let slots = scriptSlots(p, ver);
  let generating = false;

  function batchItemOf(batch, refIndex) {
    return batch?.items.find(row => row.refIndex === refIndex) || null;
  }

  function refreshReferenceActions() {
    const batch = referenceBatch?.();
    const batchActive = !!batch?.active;
    const missing = missingReferenceIndices(slots, references).length;
    const staleIndices = staleReferenceIndices(slots, references, graph);
    const active = batchActive || slots.some((_, i) => ["running", "saving"].includes(referenceState(i + 1)?.state));
    batchButton.disabled = generating || active;
    batchButton.setAttribute("aria-busy", String(batchActive));
    if (batchActive) {
      batchButton.hidden = false;
      batchButton.className = "primary";
      const done = batch.items.filter(row => row.state === "done").length;
      batchButton.textContent = batch.cancelRequested
        ? `正在停止（${done}/${batch.items.length}）…`
        : `生成中（${done}/${batch.items.length}）…`;
    } else if (missing > 0) {
      batchButton.hidden = false;
      batchButton.className = "primary";
      batchButton.textContent = "生成全部缺图（" + missing + "）";
    } else if (staleIndices.length > 0) {
      batchButton.hidden = false;
      batchButton.className = "primary";
      batchButton.textContent = "同步更新（" + staleIndices.length + "）";
    } else if (!pendingOnly && references.length > 0) {
      batchButton.hidden = false;
      // Nothing is missing: redoing every picture is a costly, rarely needed step, so it is a
      // secondary button (batch actions are buttons; text links only navigate) that names its
      // size, and it still asks before starting.
      batchButton.className = "secondary";
      batchButton.textContent = "重新生成全部（" + references.length + " 张）";
    } else {
      batchButton.hidden = true;
    }
    if (secondaryBatchButton) {
      const showSecondary = !pendingOnly && !batchActive && missing === 0 && staleIndices.length > 0;
      secondaryBatchButton.hidden = !showSecondary;
      secondaryBatchButton.disabled = generating || active;
    }
    const completeEl = view.querySelector("[data-complete]");
    if (completeEl) {
      completeEl.hidden = !pendingOnly || !!missing || batchActive;
      completeEl.querySelector("strong").textContent = referenceSummary(references.length, missing, staleIndices.length);
    }
    const capacityEl = view.querySelector("[data-capacity]");
    if (capacityEl) capacityEl.hidden = !pendingOnly || !missing || slots.length < 9;
    let visibleNeeds = 0;
    const queuedItems = batch ? batch.items.filter(row => row.state === "queued") : [];
    references.forEach((r, i) => {
      const item = view.querySelector(`[data-ref-item="${i}"]`);
      if (!item) return;
      const {index, full, hasImage, stale, depsStale} = referenceSlot(slots, r, i + 1);
      const needsUpdate = stale || depsStale;
      const inDetails = item.closest("[data-need-dialog]")?.open;
      item.hidden = !inDetails && (!pendingOnly || (hasImage && !needsUpdate));
      if (!inDetails && !item.hidden) visibleNeeds++;
      const slotProgress = index >= 0 ? referenceState(index + 1) : null;
      const bItem = batchItemOf(batch, i);
      let tone = "idle", badgeLabel = "待补图", statusText = "";
      if (slotProgress?.state === "running" || slotProgress?.state === "saving" || bItem?.state === "running") {
        tone = "running";
        badgeLabel = slotProgress?.state === "saving" ? "保存中" : "生成中";
        statusText = slotProgress?.message || bItem?.message || "正在生成参考图…";
      } else if (bItem?.state === "queued") {
        const pos = queuedItems.indexOf(bItem) + 1;
        tone = "queued";
        badgeLabel = pos ? `排队 #${pos}` : "排队中";
        statusText = pos ? `排队等待生成（第 ${pos} 位）` : "排队等待生成";
      } else if (slotProgress?.state === "failed" || bItem?.state === "failed") {
        tone = "failed";
        badgeLabel = "生成失败";
        statusText = slotProgress?.message || bItem?.error || "生成失败";
      } else if (depsStale) {
        tone = "warn";
        badgeLabel = "待同步";
      } else if (stale) {
        tone = "warn";
        badgeLabel = "设定已改";
      } else if (hasImage) {
        tone = "done";
        badgeLabel = "已生成";
      }
      item.dataset.needState = tone;
      const badge = item.querySelector("[data-need-badge]");
      if (badge) {
        badge.dataset.state = tone;
        badge.textContent = badgeLabel;
      }
      const staleNote = item.querySelector("[data-stale]");
      if (staleNote) {
        staleNote.hidden = !needsUpdate;
        staleNote.lastChild.textContent = depsStale && !stale
          ? "依赖的参考图已更新，建议重新生成。"
          : "设定改过，现有参考图是按旧设定生成的。";
      }
      item.querySelector("#use-ref-" + i).hidden = hasImage && !needsUpdate;
      item.querySelector("#use-ref-" + i + " button").textContent = needsUpdate ? "重新生成" : tone === "failed" ? "重试" : "生成图片";
      item.querySelectorAll(".v2-tools button").forEach(button => button.disabled = generating || active || (full && !needsUpdate));
      item.querySelector("[role=status]").textContent = statusText;
    });
    const head = view.querySelector("[data-needs-head]");
    if (head) {
      head.hidden = !pendingOnly || visibleNeeds === 0;
      const count = head.querySelector("[data-needs-count]");
      if (count) count.textContent = String(visibleNeeds);
    }
  }
  refreshReferenceActions();

  async function saveImage(i, body, message, state = "running", onSlotReady) {
    const ref = references[i];
    const resolved = referenceSlot(slots, ref, i + 1);
    let number = resolved.index >= 0 ? resolved.index + 1 : 0;
    let added;
    try {
      if (!number) {
        added = await post("slots" + slotRevision(), {script: ver, reference: i + 1, name: ref.name, description: ref.description});
        p.updated = added.updated;
        slots = scriptSlots(added, ver);
        number = slots.length;
      }
      onSlotReady?.(number);
      referenceProgress(p.id, ver, number, ref.name, message, added, state);
      const updated = await post("slots/" + number + slotRevision(), body);
      p.updated = updated.updated;
      slots = scriptSlots(updated, ver);
      referenceProgress(p.id, ver, number, ref.name, "", updated);
      return {number, updated};
    } catch (error) {
      if (number) referenceProgress(p.id, ver, number, ref.name, error.message, undefined, "failed");
      throw error;
    }
  }

  async function generateReferences(rawIndices, batch, options = {}) {
    if (generating || referenceBatch?.()?.active || !rawIndices.length) return;
    const mode = options.mode || (batch ? "batch" : "single");
    const slotFor = i => referenceSlot(slots, references[i], i + 1);
    let indices = mode === "cascade"
      ? graph.cascadeIndices(rawIndices)
      : mode === "prereq"
        ? graph.prereqIndices(rawIndices, slots, referenceSlot)
        : graph.topoSort(rawIndices);
    const useBatch = batch || indices.length > 1 || mode === "all" || mode === "cascade" || mode === "sync";
    generating = true;
    refreshReferenceActions();
    const summary = batchButton.nextElementSibling;
    const free = 9 - slots.length;
    try {
      const uploaded = indices.filter(i => {
        const info = slotFor(i);
        return info.hasImage && slots[info.index]?.asset?.source === "上传";
      });
      const existing = indices.filter(i => slotFor(i).hasImage);
      const required = indices.filter(i => slotFor(i).index < 0).length;
      const needConfirm = !options.skipConfirm && (useBatch || existing.length || required > free);
      if (needConfirm) {
        const dialog = view.querySelector("#ref-batch-confirm");
        const titleEl = dialog.querySelector("#ref-batch-title");
        const extraEl = dialog.querySelector("[data-confirm-extra]");
        const chainText = indices.map(i => references[i].name).join(" → ");
        if (titleEl) {
          titleEl.textContent = mode === "all" ? "确认重新生成全部参考图"
            : mode === "cascade" && indices.length > 1 ? "确认重新生成 " + indices.length + " 张"
            : mode === "sync" ? "确认同步更新参考图"
            : "确认生成参考图";
        }
        dialog.querySelector("p").textContent = [
          options.reason || "",
          `将按依赖顺序依次生成 ${indices.length} 张参考图：${chainText}。`,
          existing.length > 0 && "已有槽位将原地替换为新图，旧图仍保留在资产库中可随时换回。",
          required > free
            ? `当前仅剩 ${free} 个空槽位，本次需要新建 ${required} 个，槽位不足，无法全部生成。`
            : required > 0
              ? `本次将自动新建 ${required} 个槽位（剩余 ${free} 个）。`
              : ""
        ].filter(Boolean).join("");
        let varyStyle = !!options.vary;
        if (extraEl) {
          const allowSkipUpload = mode === "all" && uploaded.length > 0;
          const allowVary = existing.length > 0 && (mode === "all" || mode === "cascade");
          const parts = [];
          if (allowVary) {
            parts.push(`<label class="v2-confirm-check"><input type="checkbox" data-vary-style${varyStyle ? " checked" : ""}><span>换造型/款式重抽（保持方案基调，自动变换长相、穿搭或款式）</span></label>`);
          }
          if (allowSkipUpload) {
            parts.push(`<label class="v2-confirm-check"><input type="checkbox" data-skip-uploaded checked><span>跳过本地上传的图（保留 ${uploaded.length} 张：${esc(uploaded.map(i => references[i].name).join("、"))}）</span></label>`);
          }
          extraEl.hidden = !parts.length;
          extraEl.innerHTML = parts.join("");
        }
        dialog.querySelector('[data-choice="all"]').disabled = required > free;
        dialog.returnValue = "cancel";
        dialog.onclick = e => { const choice = e.target.closest("[data-choice]"); if (choice) dialog.close(choice.dataset.choice); };
        const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once: true}));
        dialog.showModal();
        await closed;
        if (dialog.returnValue !== "all") return;
        const varyBox = extraEl?.querySelector("[data-vary-style]");
        if (varyBox) varyStyle = varyBox.checked;
        options = {...options, vary: varyStyle};
        const skipUploaded = extraEl?.querySelector("[data-skip-uploaded]")?.checked;
        if (skipUploaded && uploaded.length) {
          const skipSet = new Set(uploaded);
          indices = indices.filter(i => !skipSet.has(i));
          if (!indices.length) return;
        }
      }

      if (useBatch) {
        const batchState = {
          active: true,
          cancelRequested: false,
          dismissed: false,
          startedAt: Date.now(),
          finishedAt: null,
          items: indices.map(i => {
            const ref = references[i];
            const info = referenceSlot(slots, ref, i + 1);
            return {
              refIndex: i,
              name: ref.name,
              category: ref.category || "",
              state: "queued",
              slotNumber: info.index >= 0 ? info.index + 1 : null,
              message: "排队中",
              error: ""
            };
          })
        };
        setReferenceBatch?.(batchState);
        const blocked = new Set();
        const release = holdPage();
        try {
          for (let idx = 0; idx < batchState.items.length; idx++) {
            const item = batchState.items[idx];
            if (batchState.cancelRequested) {
              for (let j = idx; j < batchState.items.length; j++) {
                if (batchState.items[j].state === "queued") {
                  batchState.items[j].state = "cancelled";
                  batchState.items[j].message = "已取消";
                }
              }
              break;
            }
            const upFailed = [...graph.ancestors(item.refIndex)].some(a => blocked.has(a));
            if (upFailed) {
              item.state = "cancelled";
              item.error = "上游参考图未成功，已暂停等待重试";
              item.message = "等待上游";
              blocked.add(item.refIndex);
              setReferenceBatch?.(batchState);
              continue;
            }
            const r = references[item.refIndex];
            item.state = "running";
            item.message = "正在生成参考图…";
            item.error = "";
            setReferenceBatch?.(batchState);
            try {
              const promptText = options.instructionOverride?.[item.refIndex] ?? r.description;
              const ratioVal = options.ratioOverride?.[item.refIndex];
              const body = {script: ver, instruction: promptText, ...(options.vary ? {vary: true} : {}), ...(ratioVal ? {aspect_ratio: ratioVal} : {})};
              const {number, updated} = await saveImage(
                item.refIndex,
                body,
                options.vary ? "正在换造型重抽…" : "正在生成参考图…",
                "running",
                assigned => {
                  item.slotNumber = assigned;
                  setReferenceBatch?.(batchState);
                }
              );
              item.state = "done";
              item.slotNumber = number;
              item.message = "已生成 · 槽位 " + number;
              setReferenceBatch?.(batchState, updated);
            } catch (error) {
              item.state = "failed";
              item.error = error.message;
              item.message = error.message;
              blocked.add(item.refIndex);
              setReferenceBatch?.(batchState);
              if (/版本|刷新/.test(error.message)) {
                for (let j = idx + 1; j < batchState.items.length; j++) {
                  if (batchState.items[j].state === "queued") {
                    batchState.items[j].state = "cancelled";
                    batchState.items[j].message = "因项目更新已暂停";
                  }
                }
                break;
              }
            }
          }
        } finally {
          release();
          batchState.active = false;
          batchState.finishedAt = Date.now();
          setReferenceBatch?.(batchState);
        }
        return;
      }

      for (const i of indices) {
        const r = references[i];
        const status = view.querySelector(`#use-ref-${i} [role=status]`);
        if (status) status.textContent = "正在生成参考图…";
        try {
          const promptText = options.instructionOverride?.[i] ?? r.description;
          const ratioVal = options.ratioOverride?.[i];
          const body = {script: ver, instruction: promptText, ...(options.vary ? {vary: true} : {}), ...(ratioVal ? {aspect_ratio: ratioVal} : {})};
          const {number, updated} = await saveImage(i, body, options.vary ? "正在换造型重抽…" : "正在生成参考图…", "running");
          if (status) status.textContent = "已生成，保存在槽位 " + number;
          const prevBatch = referenceBatch?.();
          const prevItem = batchItemOf(prevBatch, i);
          if (prevBatch && prevItem && prevItem.state !== "done") {
            prevItem.state = "done";
            prevItem.slotNumber = number;
            prevItem.error = "";
            prevItem.message = "已生成 · 槽位 " + number;
            setReferenceBatch?.(prevBatch, updated);
          }
        } catch (error) {
          if (status) status.textContent = error.message;
          return;
        }
      }
    } catch (error) {
      if (summary) summary.textContent = error.message;
    } finally {
      generating = false;
      refreshReferenceActions();
    }
  }
  batchButton.onclick = () => {
    const missing = missingReferenceIndices(slots, references);
    if (missing.length) return generateReferences(missing, true, {mode: "missing"});
    const stale = staleReferenceIndices(slots, references, graph);
    if (stale.length) return generateReferences(stale, true, {mode: "sync"});
    return generateReferences(references.map((_, i) => i), true, {mode: "all"});
  };
  if (secondaryBatchButton) {
    secondaryBatchButton.onclick = () => generateReferences(references.map((_, i) => i), true, {mode: "all"});
  }
  references.forEach((_, i) => {
    const form = view.querySelector("#use-ref-" + i);
    form.onsubmit = event => {
      event.preventDefault();
      const info = referenceSlot(slots, references[i], i + 1);
      const mode = info.hasImage ? "cascade" : "prereq";
      void generateReferences([i], false, {mode});
    };
    const row = form.closest("[data-ref-item]");
    const ref = references[i];
    async function applyImage(body) {
      if (!current() || generating || referenceBatch?.()?.active) return;
      generating = true;
      refreshReferenceActions();
      const status = form.querySelector("[role=status]");
      status.textContent = "正在保存图片…";
      let updatedProject;
      try {
        const {number, updated} = await saveImage(i, body, "正在保存图片…", "saving");
        updatedProject = updated;
        const prevBatch = referenceBatch?.();
        const prevItem = batchItemOf(prevBatch, i);
        if (prevBatch && prevItem && prevItem.state !== "done") {
          prevItem.state = "done";
          prevItem.slotNumber = number;
          prevItem.error = "";
          prevItem.message = "已补充 · 槽位 " + number;
          setReferenceBatch?.(prevBatch, updated);
        }
      } catch (error) {
        status.textContent = error.message;
        throw error;
      } finally { generating = false; refreshReferenceActions(); }
      if (updatedProject) {
        const downstream = [...graph.descendants(i)].filter(d => referenceSlot(slots, references[d], d + 1).hasImage);
        if (downstream.length) {
          void generateReferences(downstream, true, {
            mode: "sync",
            reason: `「${ref.name}」已更换新图，以下依赖它的参考图需要重新生成。`
          });
        }
      }
    }
    row.querySelector("[data-library]").onclick = () => AssetLibrary.pick("为「" + ref.name + "」选择参考图", ([asset]) => applyImage({asset: asset.id}));
    const file = row.querySelector("input[type=file]");
    row.querySelector("[data-upload]").onclick = () => { file.value = ""; file.click(); };
    file.onchange = async () => {
      const selected = file.files[0];
      if (!selected) return;
      try { await applyImage({upload: {name: selected.name, data: await readFileDataURL(selected)}}); }
      catch (error) { form.querySelector("[role=status]").textContent = error.message; }
    };
  });
  const sync = project => {
    if (project) slots = scriptSlots(project, ver);
    refreshReferenceActions();
  };
  sync.startBatch = (indices, opts) => generateReferences(indices, true, opts);
  sync.startCascade = (rootIndices, opts) => generateReferences(rootIndices, false, {mode: "cascade", ...opts});
  sync.startPrereq = (rootIndices, opts) => generateReferences(rootIndices, false, {mode: "prereq", ...opts});
  sync.startAll = () => generateReferences(references.map((_, i) => i), true, {mode: "all"});
  sync.saveForRef = async (refIndex, body, label) => {
    const {number, updated} = await saveImage(refIndex, body, label || "正在保存图片…", "saving");
    const downstream = [...graph.descendants(refIndex)].filter(d => referenceSlot(slots, references[d], d + 1).hasImage);
    if (downstream.length) {
      void generateReferences(downstream, true, {
        mode: "sync",
        reason: `「${references[refIndex].name}」已更换新图，以下依赖它的参考图需要重新生成。`
      });
    }
    return {number, updated};
  };
  return sync;
}

// One editable field. Lists are edited as names separated by 、; yes/no and fixed choices use a select.
function fieldInput(path, field, value) {
  const name = esc(path ? path + "." + field.key : field.key);
  if (typeof value === "boolean")
    return `<select name="${name}" data-type="boolean"><option value="true" ${value?"selected":""}>是</option><option value="false" ${value?"":"selected"}>否</option></select>`;
  if (field.options)
    return `<select name="${name}">${field.options.map(o=>`<option ${o===value?"selected":""}>${esc(o)}</option>`).join("")}</select>`;
  if (Array.isArray(value) || field.key === "refs")
    return `<input name="${name}" data-type="list" value="${esc((Array.isArray(value) ? value : []).join("、"))}" placeholder="多个名称用、分隔（无依赖留空）">`;
  if (SHORT_FIELDS.has(field.key))
    return `<input name="${name}" value="${esc(value)}" ${field.key==="title" && path.startsWith("sections.") || field.key==="time_range" && !value ? "" : "required"}>`;
  return `<textarea name="${name}" ${["cue", "face", "hair", "landmarks", "details"].includes(field.key) ? "" : "required"}>${esc(value ?? "")}</textarea>`;
}

const facts = (spec, record, skip = []) => spec.filter(f => {
  if (skip.includes(f.key) || record[f.key] === undefined) return false;
  return Array.isArray(record[f.key]) ? record[f.key].length > 0 : String(record[f.key]).trim() !== "";
}).map(f => {
  const val = record[f.key];
  const text = typeof val === "boolean" ? (val ? "是" : "否") : Array.isArray(val) ? val.join("、") : val;
  return `<div><dt>${esc(f.label)}</dt><dd>${esc(text)}</dd></div>`;
}).join("");

export function renderScript(view, p, ver, page) {
    const {key, needs, params, post, go, url, fields, fieldsError}=page;
    const slots = scriptSlots(p, ver);
    view.innerHTML="";
    if(!p.listening){view.innerHTML+='<p class="muted">生成剧本需要歌曲的听感分析。</p>'+link(url("audio"),p.song?"去生成听感":"去上传歌曲");return;}
    if(!ver || p.scripts[ver-1].draft){
      view.innerHTML=`<div class="studio-script-layout"><article class="v2-script-main"><div data-draft-body></div></article></div>`;
      const body=view.querySelector("[data-draft-body]");
      if(!ver)body.innerHTML=p.lyrics_ready===false?link(url("audio"),"去听歌页识别歌词"):link(url("directions"),"去选方案");
      else renderDraft(body,p,ver,{post,go,url});
      return;
    }
    if(!fields){
      view.innerHTML=emptyStep("alert","剧本字段读取失败",fieldsError || "请检查 prompts/mv2-script.txt 和 mv2-bible.txt。","");
      return;
    }
    const record=p.scripts[ver-1], doc=record.document, bible=doc.bible;
    const sections=doc.sections, references=doc.references;
    const sectionTitles = sections.map((section, index) => {
      const title = section.title?.trim();
      const opening = section.narrative.trim().split(/[，。！？；\n]/, 1)[0];
      const excerpt = opening.length > 16 ? opening.slice(0,16) + "…" : opening;
      const label = title && !/^段落\s*\d+$/.test(title) ? title : excerpt;
      return [shotNumber(index), label].filter(Boolean).join(" · ");
    });
    // The format's own fields settled with the 设定; the 分镜 ones also steer shot planning.
    const formatSpec = doc.format_fields || [];
    const entityGroups = ENTITY_LISTS.flatMap(([list, group, kind]) => (bible[list] || []).map((entity, i) =>
      ({list, group, kind, entity, title: kind + " · " + entity.name, parts: [["bible."+list+"."+i, fields[group].filter(f=>f.key!=="name"), entity]]})));
    const groups = [
      {title:"方案", parts:[["", fields.script, doc]]},
      ...sections.map((s,i)=>({title:[s.time_range,sectionTitles[i]].filter(Boolean).join(" · "), parts:[["sections."+i, fields.section, s]]})),
      {title:"视觉设定", parts:[["bible.look", fields.look, bible.look], ["bible.shoot", fields.shoot, bible.shoot]]},
      ...entityGroups,
      ...(formatSpec.length ? [{title:"类型设定", parts:[["bible.format", formatSpec, bible.format || {}]]}] : []),
    ];
    const formatGroup = groups.length - 1;
    const lookGroup = 1 + sections.length;
    const entityGroup = (list, name) => lookGroup + 1 + entityGroups.findIndex(g => g.list === list && g.entity.name === name);
    const validNames = {
      characters: [...(bible.characters || []), ...(bible.groups || [])].map(e => e.name),
      location: (bible.locations || []).map(e => e.name),
      props: (bible.props || []).map(e => e.name),
    };
    const fieldHint = (path, f) => {
      if (!path.startsWith("sections.")) return "";
      const list = validNames[f.key];
      if (!list?.length) return "";
      return `<small class="muted">仅限设定中的名称：${esc(list.join("、"))}</small>`;
    };
    const editor = groups.map(({title, parts}, i) => `<div data-fields="${i}"><h3>${esc(title)}</h3>${parts.map(([path, spec, record]) =>
      spec.filter(f => record[f.key] !== undefined).map(f => `<label>${esc(f.label)}${fieldInput(path, f, record[f.key])}${fieldHint(path, f)}</label>`).join("")).join("")}</div>`).join("");
    const editButton=(label,group)=>`<button type="button" class="icon-button" data-edit-group="${group}" data-action-label="${label}" title="${label}" aria-label="${label}"><svg aria-hidden="true"><use href="#i-edit"/></svg></button>`;
    const cast = s => {
      const rows = [["人物", (s.characters || []).join("、")], ["地点", s.location], ["道具", (s.props || []).join("、")]].filter(([,v]) => v);
      const extra = fields.section.filter(f => !["title","time_range","narrative","characters","location","props"].includes(f.key) && String(s[f.key] || "").trim());
      return (rows.length ? `<dl class="script-cast">${rows.map(([k,v])=>`<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>` : "")
        + extra.map(f => `<p class="script-note"><b>${esc(f.label)}</b>${esc(s[f.key])}</p>`).join("");
    };
    const sectionMenu=sections.length?`<label class="studio-chapters">定位段落<select data-chapter>${sections.map((r,i)=>`<option value="${i}">${esc(sectionTitles[i])}</option>`).join("")}</select></label>`:"";
    const conceptBlock = `<section class="bible-card v2-script-concept" tabindex="-1"><header class="v2-ref-heading"><h3>${esc(doc.title || "剧本构想")}</h3>${editButton("编辑剧本标题与构想", 0)}</header><div data-reading>${doc.concept ? `<p class="v2-prose">${esc(doc.concept)}</p>` : ""}</div><div data-inline></div></section>`;
    const sectionReader = `<div class="v2-story-reader">${conceptBlock}${sectionMenu}${sections.map((r,i)=>`<section tabindex="-1">
      <header class="v2-ref-heading"><h3>${esc(sectionTitles[i])}</h3>${editButton("编辑本段",i+1)}${r.time_range?`<small>${esc(r.time_range)}</small>`:""}</header>
      <div data-reading><p class="v2-prose">${esc(r.narrative)}</p>${cast(r)}</div><div data-inline></div></section>`).join("")}</div>`;
    const pictureState = (list, name) => {
      const n = references.findIndex(r => r.entity?.list === list && r.entity?.name === name);
      if (n < 0) return "";
      const {index, hasImage, stale} = referenceSlot(slots, references[n], n + 1);
      const label = !hasImage ? "参考图未生成" : stale ? "设定已改 · 参考图待更新" : "参考图 · 槽位 " + (index + 1);
      return `<a class="bible-picture${stale ? " is-stale" : ""}" href="${esc(url(hasImage ? "refs/"+(index+1)+"?v="+ver+"&from=script" : "refs?v="+ver+"&filter=needs"))}">${label}</a>`;
    };
    const bibleReader = `<div class="bible">
      <section class="bible-card bible-look"><header class="v2-ref-heading"><h3>视觉设定</h3>${editButton("编辑视觉设定",lookGroup)}</header>
        <div data-reading><p class="bible-medium">${bible.look.photographic === false ? "非实拍" : "真人实拍"}</p><dl class="bible-facts">${facts(fields.look, bible.look, ["photographic"])}${facts(fields.shoot, bible.shoot)}</dl></div><div data-inline></div></section>
      ${formatSpec.length?`<section class="bible-card bible-format"><header class="v2-ref-heading"><h3>类型设定</h3>${editButton("编辑类型设定",formatGroup)}</header>
        <div data-reading><dl class="bible-facts">${formatSpec.filter(f=>String(bible.format?.[f.key] ?? "").trim()).map(f=>
          `<div><dt>${esc(f.label)}${f.tag==="分镜"?'<small class="bible-tag">切镜参照</small>':""}</dt><dd>${esc(bible.format[f.key])}</dd></div>`).join("")}</dl></div><div data-inline></div></section>`:""}
      ${ENTITY_LISTS.filter(([list]) => (bible[list] || []).length).map(([list, group, kind]) => `<section class="bible-group" aria-label="${kind}"><h3>${kind}</h3>
        ${bible[list].map(e => `<article class="bible-card"><header class="v2-ref-heading"><h4>${esc(e.name)}</h4>${e.kind && e.kind !== "人物" ? `<small>${esc(e.kind)}</small>` : ""}${editButton("编辑「"+e.name+"」",entityGroup(list,e.name))}${pictureState(list, e.name)}</header>
          <div data-reading><dl class="bible-facts">${facts(fields[group], e, ["name","kind","shape"])}</dl></div><div data-inline></div></article>`).join("")}</section>`).join("")}
    </div>`;
    const refReader = `
      <header class="studio-needs-head" data-needs-head hidden><h3>待补剧本参考图（<span data-needs-count>0</span>）</h3><span class="muted">尚未建槽位，可单张补图或点击上方「生成全部缺图」按序生成</span></header>
      <p data-capacity hidden>9 个槽位已用完。 ${link(url("refs?v="+ver),"查看槽位")}</p>
      <div data-complete hidden class="v2-tools"><strong>本版剧本参考图已齐</strong><a class="secondary" data-board-next href="${esc(url(page.boardSettings || "storyboard"))}">设置分镜</a></div>
      <dialog id="ref-batch-confirm" aria-labelledby="ref-batch-title"><h2 id="ref-batch-title">确认生成参考图</h2><p></p><div data-confirm-extra hidden></div><div class="v2-tools"><button type="button" class="secondary" data-choice="cancel" autofocus>取消</button><button type="button" class="primary" data-choice="all">继续生成</button></div></dialog>
      ${references.map((r,i)=>`<article class="studio-need" data-ref-item="${i}" data-need-state="idle">
        <div class="studio-need-main"><details><summary><strong>${esc(r.name)}</strong> <small>${esc(r.category)}${r.depends_on?.length ? ` · 依赖：${esc(r.depends_on.join("、"))}` : ""}</small><span class="v2-ref-badge" data-need-badge data-state="idle">待补图</span></summary>
        <header class="v2-ref-heading">${referenceFormat(r)}${r.entity?editButton("编辑设定",entityGroup(r.entity.list,r.entity.name)):""}</header>
        <div data-reading><p class="v2-prose">${esc(r.description)}</p></div><div data-inline></div></details>
        <p class="studio-need-brief">${esc(r.description.split(/\n/).slice(1,3).join("；").trim() || r.description.trim())}</p>
        <p class="studio-need-stale" data-stale hidden><svg aria-hidden="true"><use href="#i-alert"/></svg>设定改过，现有参考图是按旧设定生成的。</p></div>
        <form id="use-ref-${i}"><div class="v2-tools"><button class="secondary">生成图片</button>
        <button type="button" class="secondary" data-upload>上传图片</button><button type="button" class="secondary" data-library>从资产库选</button></div>
        <input hidden type="file" accept="image/png,image/jpeg,image/webp"><span role="status"></span></form></article>`).join("")}`;
    const adopted=record.adopted_direction;
    const listed=(p.direction_batches || []).some(b=>b.directions.some(d=>d.id===record.direction_id && !d.deleted));
    const directionLink=`<span class="studio-script-direction">方案 ${listed
      ? `<a href="${esc(url("directions"))}" data-direction-link="${esc(record.direction_id)}">「${esc(adopted.title)}」<svg aria-hidden="true"><use href="#i-next"/></svg></a>`
      : `「${esc(adopted.title)}」<small>（已从方案列表删除）</small>`}</span>`;
    const viewKey=key+"-view-"+ver;
    const shown=sessionStorage.getItem(viewKey)==="bible"?"bible":"sections";
    const switcher=`<div class="script-views" role="tablist" aria-label="剧本内容">${[["sections","段落剧本"],["bible","设定"]].map(([k,l])=>
      `<button type="button" role="tab" data-view="${k}" aria-selected="${k===shown}" aria-controls="doc-panel-${k}">${l}</button>`).join("")}</div>`;
    const kicker = needs ? "" : `<div class="v2-script-head"><span class="muted">${sections.length} 段 · ${references.length} 张参考图</span>${directionLink}${switcher}</div>`;
    const body = needs ? refReader : `<section id="doc-panel-sections" role="tabpanel" aria-label="段落剧本" ${shown==="sections"?"":"hidden"}>${sectionReader}</section>
      <section id="doc-panel-bible" role="tabpanel" aria-label="设定" ${shown==="bible"?"":"hidden"}>${bibleReader}</section>`;
    view.innerHTML = `<div class="studio-script-layout${needs ? " is-needs" : ""}">
      <article class="v2-script-main">${kicker}
      <div class="v2-edit" hidden><form id="edit"><div class="v2-tools"><button class="primary" type="submit">保存修改</button><button type="button" class="secondary" data-discard>放弃修改</button><span data-draft role="status"></span></div>${editor}</form></div>
      <div class="v2-script-text">${body}</div></article></div>`;
    const edit=view.querySelector("#edit"), draftKey=key+"-draft-"+ver;
    let syncNeeds;
    const chapter=view.querySelector("[data-chapter]");
    if(chapter)chapter.onchange=()=>view.querySelectorAll(".v2-story-reader>section:not(.v2-script-concept)")[chapter.selectedIndex]?.focus();
    // Wide screens show the sections and the 设定 side by side (mv2.css hides the switch there).
    const wide=matchMedia("(width >= 80rem)");
    const showPanels=()=>{
      const chosen=sessionStorage.getItem(viewKey)==="bible"?"bible":"sections";
      view.querySelectorAll("[role=tabpanel]").forEach(panel=>panel.hidden=!wide.matches && panel.id!=="doc-panel-"+chosen);
    };
    const onWidth=()=>{ if(view.contains(edit)) showPanels(); else wide.removeEventListener("change",onWidth); };
    wide.addEventListener("change",onWidth);
    showPanels();
    view.querySelectorAll("[data-view]").forEach(tab=>tab.onclick=()=>{
      endInline();
      sessionStorage.setItem(viewKey,tab.dataset.view);
      view.querySelectorAll("[data-view]").forEach(t=>t.setAttribute("aria-selected",String(t===tab)));
      showPanels();
    });
    if(needs){
      view.classList.add("studio-needs");
      const dialog=document.createElement("dialog");
      dialog.dataset.needDialog="";
      dialog.setAttribute("aria-label","剧本参考图要求");
      dialog.innerHTML='<header class="dialog-heading"><h2>剧本参考图要求</h2><button type="button" class="icon-button" title="关闭" aria-label="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></header>';
      view.querySelector(".v2-script-text").append(dialog);
      dialog.querySelector("button").onclick=()=>dialog.close();
      const listView=view.parentElement;
      listView?.querySelector("[data-ref-board]")?.addEventListener("click",event=>{
        const button=event.target.closest("[data-need-detail]");
        if(!button)return;
        const row=view.querySelector(`[data-ref-item="${button.dataset.needDetail}"]`);
        if(!row)return;
        const parent=row.parentElement;
        const next=row.nextSibling;
        dialog.append(row);
        row.hidden=false;
        row.querySelector("details").open=true;
        dialog.showModal();
        dialog.addEventListener("close",()=>{
          endInline();
          parent.insertBefore(row,next);
          row.querySelector("details").open=false;
          syncNeeds?.();
        },{once:true});
      });
    }
    const endInline = bindScriptEditor(view, edit, draftKey, groups.length);
    // Edits change this script in place; pictures made from an earlier 设定 are marked for an update.
    const save=async body=>{await post("scripts/"+ver+"?expected="+encodeURIComponent(p.updated),body,"PUT");sessionStorage.removeItem(draftKey);await go(needs?"refs?v="+ver+"&filter=needs":"script?v="+ver);};
    if(!needs){
      view.querySelector("[data-direction-link]")?.addEventListener("click",event=>{
        sessionStorage.setItem("mv2-direction-reader-"+p.id,event.currentTarget.dataset.directionLink);
      });
      const requestedSection=Number(params.get("section"));
      if(Number.isInteger(requestedSection) && requestedSection>0 && requestedSection<=sections.length && shown==="sections"){
        chapter.selectedIndex=requestedSection-1;
        const target=view.querySelectorAll(".v2-story-reader>section")[requestedSection-1];
        target.focus({preventScroll:true});
        target.scrollIntoView({block:"start"});
      }
    } else syncNeeds=bindReferenceGeneration(view,p,ver,references,page);
    bind(edit,f=>{
      const updated=structuredClone(doc);
      for(const [path,value] of f){
        const fields=path.split("."), field=fields.pop();
        const target=fields.reduce((obj,k)=>obj[k],updated);
        const input=edit.elements.namedItem(path);
        target[field]=input.dataset.type==="list" ? value.split(/[、，,]/).map(v=>v.trim()).filter(Boolean)
          : input.dataset.type==="boolean" ? value==="true" : value;
      }
      delete updated.references;
      return save({document:updated});
    });
    return syncNeeds;
}

export const startScriptWrite=new Set();
const pendingScriptWrites=new Map();

function renderDraft(view,p,ver,{post,go,url}){
  const draft=p.scripts[ver-1], direction=draft.adopted_direction;
  if(!direction){
    view.innerHTML=emptyStep("wand","这稿草稿没有方案","剧本按方案来写。请在方案页选一个方案。",
      `<a class="primary" href="${esc(url("directions"))}">去方案页</a>`);
    return;
  }
  view.innerHTML=`<h3>${esc(direction.title)}</h3><p class="v2-prose">${esc(direction.concept)}</p>
    <form><button type="submit" class="primary">按此方案写剧本</button><p role="status"></p></form>`;
  const form=view.querySelector("form"), key=p.id+"/"+ver;
  bind(form,async()=>{
    form.querySelector("[role=status]").textContent="正在写剧本，随后定下设定，约需一两分钟…";
    let request=pendingScriptWrites.get(key);
    if(!request){
      request=post("scripts?version="+ver+"&expected="+encodeURIComponent(p.updated),{direction_id:draft.direction_id});
      pendingScriptWrites.set(key,request);
    }
    try{await request;if(view.isConnected)await go("script?v="+ver);}
    finally{if(pendingScriptWrites.get(key)===request)pendingScriptWrites.delete(key);}
  });
  if(startScriptWrite.delete(key) || pendingScriptWrites.has(key))form.requestSubmit();
}
