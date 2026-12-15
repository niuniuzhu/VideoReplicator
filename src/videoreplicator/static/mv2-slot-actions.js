import {$, esc, readFileDataURL} from "./ui.js";
import {AssetLibrary} from "./catalog.js";
import {post} from "./http.js";
import {confirmDelete, empty, notice, state} from "./app.js";
import {bind, bindVaryPrompt, refFormatBar, refPromptField, refPromptFooter, submit} from "./mv2-forms.js";
import {openReferenceCompare} from "./mv2-ref-compare.js";
import {referenceSlot, scriptSlots} from "./mv2-script.js";
import {enableSlotDrag} from "./mv2-slot-drag.js";

export function pickSlot(slot, number, {current, post, slotRevision, go}, onClose, afterSave) {
  return AssetLibrary.pick("为槽位 " + number + " · " + slot.name + " 选择图片", async ([asset]) => {
    if (!current()) return;
    const updated = await post("slots/" + number + slotRevision(), {asset: asset.id});
    if (afterSave) {
      await afterSave(updated);
      return;
    }
    await go("refs");
  }, 1, slot.asset, undefined, onClose);
}

function showForm(dialog, title, html, save) {
  dialog.querySelector("h2").textContent = title;
  dialog.querySelector("[data-form]").innerHTML = html;
  bind(dialog.querySelector("form"), save);
  dialog.showModal();
  dialog.querySelector("input, textarea")?.focus();
}

function addSlot(dialog, root, {ver, url, go, post, slotRevision}) {
  showForm(dialog, "添加参考图槽位", `<form id="add"><label>槽位名称<input required maxlength="255" name="name" placeholder="例如：男主角"></label>${submit("添加槽位")}</form>`, async fields => {
    const updated = await post("slots" + slotRevision(), {name: fields.get("name")});
    dialog.close();
    await go("refs");
    if (location.hash === url("refs")) {
      const number = scriptSlots(updated, ver).length;
      root.querySelector(`[data-number="${number}"] .v2-slot-more`)?.click();
    }
  });
}

function bindSorting(list, dialog, project, slots, {post, slotRevision, readProject, current, reload}) {
  const view = list.closest(".v2-body");
  const root = view.parentElement;
  async function move(from, to) {
    if (from === to) return;
    view.inert = true;
    let latest, message, focusPosition;
    try {
      latest = await post("slots/" + from + "/move/" + to + slotRevision(), {});
      message = "已移到槽位 " + to;
      focusPosition = to;
    } catch (error) {
      message = error.message;
      focusPosition = from;
      latest = await readProject().catch(() => project);
    } finally {
      view.inert = false;
    }
    if (!current()) return;
    await reload(latest);
    const status = root.querySelector("[data-sort-status]");
    if (status) status.textContent = message;
    root.querySelector(`[data-number="${focusPosition}"] .v2-grip`)?.focus({preventScroll: true});
  }
  enableSlotDrag(list, move);
  return function choosePosition(number) {
    const positions = slots.map((_, i) =>
      `<option value="${i + 1}" ${i + 1 === number ? "selected" : ""}>${i + 1}</option>`).join("");
    showForm(dialog, "移动槽位 " + number, `<form id="move-slot"><label>移到第几个位置<select name="position">${positions}</select></label>${submit("确定移动")}</form>`, async fields => {
      dialog.close();
      await move(number, Number(fields.get("position")));
    });
  };
}

function bindImageChanges(file, dialog, project, slots, page, {syncNeeds, references = [], graph} = {}) {
  const {post, slotRevision, go, ver, referenceProgress, referenceBatch, setReferenceBatch} = page;
  const drafts = new Map();
  let uploadTarget = null;

  function triggerDownstreamSync(refIndex, updatedProject) {
    if (refIndex < 0 || !graph || !syncNeeds) return;
    const latestSlots = scriptSlots(updatedProject || project, ver);
    const downstream = [...graph.descendants(refIndex)].filter(d => referenceSlot(latestSlots, references[d], d + 1).hasImage);
    if (!downstream.length) return;
    void syncNeeds.startBatch(downstream, {
      mode: "sync",
      reason: `「${references[refIndex].name}」已更换新图，以下依赖它的参考图需要重新生成。`
    });
  }

  async function replace(number, slot, buildBody, progress, state = "running", refIndex = -1) {
    if (referenceProgress) {
      referenceProgress(project.id, ver, number, slot.name, progress, undefined, state);
      try {
        const updated = await post("slots/" + number + slotRevision(), await buildBody());
        project.updated = updated.updated;
        const batch = referenceBatch?.();
        const item = batch?.items.find(row => row.slotNumber === number || (slot.reference && row.refIndex === slot.reference - 1));
        if (batch && item && item.state !== "done") {
          item.state = "done";
          item.slotNumber = number;
          item.error = "";
          item.message = (state === "saving" ? "已上传 · 槽位 " : "已生成 · 槽位 ") + number;
          setReferenceBatch?.(batch, updated);
        }
        referenceProgress(project.id, ver, number, slot.name, "", updated);
        if (state === "saving" && refIndex >= 0) triggerDownstreamSync(refIndex, updated);
      } catch (error) {
        referenceProgress(project.id, ver, number, slot.name, error.message, undefined, "failed");
      }
      return;
    }
    try {
      const updated = await post("slots/" + number + slotRevision(), await buildBody());
      if (state === "saving" && refIndex >= 0) triggerDownstreamSync(refIndex, updated);
      await go("refs");
    } catch (error) {
      notice(error.message, true);
    }
  }

  file.onchange = () => {
    const selected = file.files[0];
    if (!selected || !uploadTarget) return;
    const {number, slot, refIndex} = uploadTarget;
    if (number && slot) {
      void replace(number, slot, async () => ({
        upload: {name: selected.name, data: await readFileDataURL(selected)}
      }), "正在上传…", "saving", refIndex);
    } else if (refIndex >= 0 && syncNeeds?.saveForRef) {
      void (async () => {
        try {
          await syncNeeds.saveForRef(refIndex, {
            upload: {name: selected.name, data: await readFileDataURL(selected)}
          }, "正在上传…");
        } catch (error) {
          notice(error.message, true);
        }
      })();
    }
  };

  return {
    upload(number, slot, refIndex) {
      uploadTarget = {number, slot, refIndex};
      file.value = "";
      file.click();
    },
    library(number, slot, refIndex) {
      if (number && slot) {
        return pickSlot(slot, number, page, undefined, async updated => {
          project.updated = updated.updated;
          referenceProgress?.(project.id, ver, number, slot.name, "", updated);
          if (refIndex >= 0) triggerDownstreamSync(refIndex, updated);
        });
      }
      if (refIndex >= 0 && syncNeeds?.saveForRef) {
        const ref = references[refIndex];
        return AssetLibrary.pick("为「" + ref.name + "」选择参考图", async ([asset]) => {
          if (!page.current()) return;
          try {
            await syncNeeds.saveForRef(refIndex, {asset: asset.id}, "正在保存图片…");
          } catch (error) {
            notice(error.message, true);
          }
        }, 1);
      }
    },
    generate(number, slot, refIndex) {
      const ref = refIndex >= 0 ? references[refIndex] : null;
      const key = number ? "s-" + number : "r-" + refIndex;
      const targetName = slot?.name || ref?.name || "";
      const effectiveRatio = ref?.aspect_ratio || slot?.aspect_ratio || "16:9";
      const originalDraft = (slot?.stale && ref?.description)
        ? ref.description
        : (slot?.description ?? ref?.description ?? (slot?.asset?.source === "生成" ? slot.asset.instruction : "") ?? "");
      const draft = drafts.get(key) ?? originalDraft;
      const hasImage = Boolean(slot?.asset && !slot.asset.missing);
      const downstream = refIndex >= 0 && graph ? graph.cascadeIndices([refIndex]).filter(idx => idx !== refIndex) : [];
      const missingUp = refIndex >= 0 && graph && !hasImage
        ? graph.prereqIndices([refIndex], slots, referenceSlot).filter(idx => idx !== refIndex)
        : [];
      const cascadeNote = hasImage && downstream.length
        ? `<p class="v2-cascade-hint">重新生成这张图后，会按依赖顺序接着重新生成：<strong>${esc(downstream.map(i => references[i].name).join(" → "))}</strong>（旧图保留在资产库）。</p>`
        : !hasImage && missingUp.length
          ? `<p class="v2-cascade-hint">生成此图前，将先按顺序生成上游参考图：<strong>${esc(missingUp.map(i => references[i].name).join(" → "))}</strong>。</p>`
          : "";
      const submitLabel = hasImage && downstream.length
        ? `重新生成 ${downstream.length + 1} 张`
        : !hasImage && missingUp.length
          ? `按顺序生成 ${missingUp.length + 1} 张`
          : hasImage ? "重新生成" : "生成图片";
      const html = `<form id="generate">${refFormatBar(slot || ref || {}, effectiveRatio)}${cascadeNote}
        ${refPromptField(draft)}
        ${refPromptFooter(submitLabel)}</form>`;
      const heading = number ? `为槽位 ${number} · ${targetName} 生成图片` : `为「${targetName}」生成参考图`;
      showForm(dialog, heading, html, async fields => {
        const instruction = fields.get("instruction");
        const aspectRatio = fields.get("aspect_ratio") || effectiveRatio;
        drafts.set(key, instruction);
        dialog.close();
        if (refIndex >= 0 && syncNeeds && (downstream.length || missingUp.length || !number)) {
          const mode = hasImage ? "cascade" : "prereq";
          const fn = mode === "cascade" ? syncNeeds.startCascade : syncNeeds.startPrereq;
          await fn([refIndex], {
            skipConfirm: true,
            instructionOverride: {[refIndex]: instruction},
            ratioOverride: {[refIndex]: aspectRatio}
          });
          return;
        }
        await replace(number, slot, () => ({script: ver || null, instruction, aspect_ratio: aspectRatio}), "正在生成参考图…", "running", refIndex);
      });
      bindVaryPrompt(dialog.querySelector("form"), {
        post, ver, target: slot || ref || {name: targetName}, originalDraft,
        onChange: val => drafts.set(key, val)
      });
    }
  };
}

function confirmRemoval(deleting, number, slot, {post, slotRevision, go}) {
  confirmDelete(deleting ? "删除槽位 " + number + "？" : "移除当前图片？",
    deleting ? `删除「${slot.name}」后，后续槽位将依次前移。资产库原图和已有分镜仍可查看。`
      : `将「${slot.asset.name}」从槽位 ${number} 移除。可从资产库重新选用。`,
    async () => {
      if (deleting) await post("slots/" + number + slotRevision(), undefined, "DELETE");
      else await post("slots/" + number + "/remove/" + slot.asset.id + slotRevision(), {});
      await go("refs");
      return {message: deleting ? "槽位已删除" : "图片已移除"};
    }, deleting ? "删除槽位" : "确认移除");
}

function positionMenu(event) {
  const menu = event.target;
  if (!menu.matches(".v2-slot-menu:popover-open")) return;
  const rect = menu.closest(".v2-slot-card").querySelector(".v2-slot-more").getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(innerWidth - menu.offsetWidth - 4, rect.right - menu.offsetWidth)) + "px";
  menu.style.top = (rect.bottom + menu.offsetHeight < innerHeight ? rect.bottom : Math.max(4, rect.top - menu.offsetHeight)) + "px";
}

export function bindSlotActions(view, project, slots, page, extras = {}) {
  const dialog = view.querySelector("#ref-form");
  const board = view.querySelector("[data-ref-board]") || view.querySelector(".v2-slot-list");
  const list = view.querySelector(".v2-slot-list");
  const choosePosition = list ? bindSorting(list, dialog, project, slots, page) : null;
  const images = bindImageChanges(view.querySelector("#ref-file"), dialog, project, slots, page, extras);
  dialog.querySelector("button").onclick = () => dialog.close();
  const add = view.querySelector("#empty-slot");
  if (add) add.onclick = () => addSlot(dialog, view.parentElement, page);
  if (board) {
    board.addEventListener("toggle", positionMenu, true);
    board.onclick = event => {
      const jump = event.target.closest("[data-jump-ref]");
      if (jump) {
        event.preventDefault();
        extras.focusRef?.(Number(jump.dataset.jumpRef));
        return;
      }
      const button = event.target.closest("button");
      const card = button?.closest(".v2-slot-card");
      if (!card || button.disabled) return;
      const anyBusy = Boolean(page.referenceBatch?.()?.active)
        || slots.some((_, i) => ["running", "saving"].includes(page.referenceState?.(i + 1)?.state));
      if (["running", "queued"].includes(card.dataset.slotState) || anyBusy) return;
      const number = card.dataset.number ? Number(card.dataset.number) : 0;
      const refIndex = card.dataset.refIndex !== undefined && card.dataset.refIndex !== "" ? Number(card.dataset.refIndex) : -1;
      const slot = number ? slots[number - 1] : null;
      if (!slot && refIndex < 0) return;
      if (button.matches(".v2-grip") && event.detail === 0 && number && choosePosition) return choosePosition(number);
      if (button.matches("[data-repair]") && number && slot) return images.library(number, slot, refIndex);
      const op = button.dataset.op;
      if (!op) return;
      button.closest("[popover]")?.hidePopover();
      switch (op) {
        case "move": return number && choosePosition ? choosePosition(number) : undefined;
        case "library": return images.library(number, slot, refIndex);
        case "upload": return images.upload(number, slot, refIndex);
        case "generate": return images.generate(number, slot, refIndex);
        case "compare": return number && slot ? openReferenceCompare(slot, number, {
          slots,
          references: extras.references || [],
          onRestore: async (chosen, {restoreMatched}) => {
            const updated = await page.post("slots/" + number + page.slotRevision(), {asset: chosen.id, restore_matched: restoreMatched});
            project.updated = updated.updated;
            page.referenceProgress?.(project.id, page.ver, number, slot.name, "", updated);
          }
        }) : undefined;
        case "remove": case "delete": return number && slot ? confirmRemoval(op === "delete", number, slot, page) : undefined;
      }
    };
  }
}
