import {bind, referenceFormat, submit} from "./mv2-forms.js";
import {scriptSlots} from "./mv2-script.js";
import {enableSlotDrag} from "./mv2-slot-drag.js";

export function pickSlot(slot, number, {current, post, slotRevision, go}, onClose) {
  return AssetLibrary.pick("为槽位 " + number + " · " + slot.name + " 选择图片", async ([asset]) => {
    if (!current()) return;
    await post("slots/" + number + slotRevision(), {asset:asset.id});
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
    root.querySelector(`[data-number="${focusPosition}"] .v2-grip`)?.focus({preventScroll:true});
  }
  enableSlotDrag(list, move);
  return function choosePosition(number) {
    const positions = slots.map((_, i) =>
      `<option value="${i+1}" ${i+1 === number ? "selected" : ""}>${i+1}</option>`).join("");
    showForm(dialog, "移动槽位 " + number, `<form id="move-slot"><label>移到第几个位置<select name="position">${positions}</select></label>${submit("确定移动")}</form>`, async fields => {
      dialog.close();
      await move(number, Number(fields.get("position")));
    });
  };
}

function bindImageChanges(file, dialog, {post, slotRevision, go, ver}) {
  const drafts = new Map();
  let uploadCard;
  async function replace(card, buildBody, progress) {
    const status = card.querySelector("[role=status]");
    const buttons = card.querySelectorAll(".v2-slot-more, .v2-empty-slot");
    status.hidden = false;
    status.textContent = progress;
    for (const button of buttons) button.disabled = true;
    try {
      await post("slots/" + card.dataset.number + slotRevision(), await buildBody());
      await go("refs");
    } catch (error) {
      status.textContent = error.message;
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }
  file.onchange = () => {
    const selected = file.files[0];
    if (selected && uploadCard) void replace(uploadCard, async () => ({
      upload: {name:selected.name, data:await readFileDataURL(selected)}
    }), "正在上传…");
  };
  return {
    upload(card) {
      uploadCard = card;
      file.value = "";
      file.click();
    },
    generate(card, slot) {
      const number = Number(card.dataset.number);
      const draft = drafts.get(number) ?? slot.description ?? (slot.asset?.source === "生成" ? slot.asset.instruction : "") ?? "";
      const html = `<form id="generate">${referenceFormat(slot)}
        <label>槽位描述（原文用于生图）<textarea required name="instruction" maxlength="4000">${esc(draft)}</textarea></label>${submit("开始生图")}</form>`;
      showForm(dialog, "为槽位 " + number + " · " + slot.name + " 生成图片", html, async fields => {
        const instruction = fields.get("instruction");
        drafts.set(number, instruction);
        dialog.close();
        await replace(card, () => ({script:ver || null, instruction}), "正在生图…");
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
      return {message:deleting ? "槽位已删除" : "图片已移除"};
    }, deleting ? "删除槽位" : "确认移除");
}

function positionMenu(event) {
  const menu = event.target;
  if (!menu.matches(".v2-slot-menu:popover-open")) return;
  const rect = menu.closest(".v2-slot-card").querySelector(".v2-slot-more").getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(innerWidth - menu.offsetWidth - 4, rect.right - menu.offsetWidth)) + "px";
  menu.style.top = (rect.bottom + menu.offsetHeight < innerHeight ? rect.bottom : Math.max(4, rect.top - menu.offsetHeight)) + "px";
}

export function bindSlotActions(view, project, slots, page) {
  const dialog = view.querySelector("#ref-form");
  const list = view.querySelector(".v2-slot-list");
  const choosePosition = bindSorting(list, dialog, project, slots, page);
  const images = bindImageChanges(view.querySelector("#ref-file"), dialog, page);
  dialog.querySelector("button").onclick = () => dialog.close();
  const add = view.querySelector("#empty-slot");
  if (add) add.onclick = () => addSlot(dialog, view.parentElement, page);
  list.addEventListener("toggle", positionMenu, true);
  list.onclick = event => {
    const button = event.target.closest("button");
    const card = button?.closest(".v2-slot-card");
    if (!card || button.disabled) return;
    const number = Number(card.dataset.number);
    const slot = slots[number - 1];
    if (button.matches(".v2-grip") && event.detail === 0) return choosePosition(number);
    if (button.matches("[data-repair]")) return pickSlot(slot, number, page);
    const op = button.dataset.op;
    if (!op) return;
    button.closest("[popover]")?.hidePopover();
    switch (op) {
      case "move": return choosePosition(number);
      case "library": return pickSlot(slot, number, page);
      case "upload": return images.upload(card);
      case "generate": return images.generate(card, slot);
      case "remove": case "delete": return confirmRemoval(op === "delete", number, slot, page);
    }
  };
}
