import {$, esc} from "./ui.js";
import {post} from "./http.js";
import {state} from "./app.js";
import {img, link, selectedImageCaption, submit, versionSelect} from "./mv2-forms.js";
import {missingReferenceIndices, scriptSlots} from "./mv2-script.js";

function referenceChoices(project, version, previous, repairUrl) {
  const preset = previous?.script === version ? previous : null;
  return scriptSlots(project, version).map((slot, index) => {
    if (!slot.asset) return "";
    const number = index + 1;
    const checked = !preset || preset.refs.some(ref => ref.asset.id === slot.asset.id && ref.name === slot.name);
    const state = slot.asset.missing ? "disabled" : checked ? "checked" : "";
    const repair = slot.asset.missing && repairUrl ? link(repairUrl(number), "重新选图") : "";
    return `<label>${img(slot.asset)}<span><input type="checkbox" name="slot" value="${number}" ${state}> ${esc(slot.name)}</span>${selectedImageCaption(slot)}${repair}</label>`;
  }).join("");
}

function bindReferenceSelection(form, project, previous, url, allowRepair, isCutting) {
  const grid = form.querySelector(".v2-grid");
  const submitButton = form.querySelector("[type=submit]");
  const status = form.querySelector("[role=status]");
  const fill = form.querySelector("[data-fill]");
  function updateChoices() {
    const version = Number(form.elements.version.value);
    const repairUrl = number => url("refs/" + number + "/library").split("?")[0] + "?v=" + version;
    grid.innerHTML = referenceChoices(project, version, previous, allowRepair ? repairUrl : null);
    const missing = !grid.querySelector("input:enabled");
    const references = project.scripts[version - 1]?.document?.references || [];
    fill.hidden = !missing && !missingReferenceIndices(scriptSlots(project, version), references).length;
    // With no usable image the submit button stays, disabled, and the status line says why.
    const manage = form.querySelector("[data-manage]");
    if (manage) {
      manage.href = url("refs?v=" + version);
      manage.hidden = !fill.hidden;
    }
    fill.href = url(references.length ? "refs?v=" + version + "&filter=needs" : "refs?v=" + version);
  }
  function validate() {
    const selected = grid.querySelectorAll("input:checked").length;
    form.querySelector("[data-count]").textContent = "已选 " + selected + " 张";
    if (isCutting?.()) return;
    submitButton.disabled = !selected;
    status.textContent = submitButton.disabled
      ? (grid.querySelector("input:enabled") ? "请选择参考图" : "本版剧本暂无可用参考图") : "";
  }
  updateChoices();
  validate();
  form.onchange = event => {
    if (event.target === form.elements.version) updateChoices();
    validate();
  };
  return validate;
}

function bindBoardSubmission(form, project, page, onSaved, defaultLabel, validate) {
  const {post, revision, current, boardCutState, setBoardCutState, onBoardCutUpdate} = page;
  const fields = form.querySelector(".board-fields");
  const send = form.querySelector("[type=submit]");
  const cancel = form.querySelector("[type=button]");
  const status = form.querySelector("[role=status]");
  const isLocalCutting = () => boardCutState?.()?.state === "running";
  const isCutting = () => isLocalCutting() || project.running?.label === "切分镜";
  const syncCutState = () => {
    const cutting = isCutting();
    if (cutting) {
      fields.inert = true;
      send.disabled = true;
      if (cancel) cancel.disabled = true;
      form.setAttribute("aria-busy", "true");
      if (isLocalCutting()) delete form.dataset.remoteRunning;
      else form.dataset.remoteRunning = "true";
      send.textContent = "正在切分镜头…";
      status.textContent = "正在切分镜头… 返回或刷新不会中断，完成后将自动打开新分镜";
      return;
    }
    fields.inert = false;
    if (cancel) cancel.disabled = false;
    form.removeAttribute("aria-busy");
    delete form.dataset.remoteRunning;
    send.textContent = defaultLabel;
    validate();
    const state = boardCutState?.();
    if (state?.state === "failed" && state.message) status.textContent = state.message;
  };
  syncCutState();
  onBoardCutUpdate?.(() => syncCutState());
  form.onsubmit = async event => {
    event.preventDefault();
    if (send.disabled || fields.inert || isCutting()) return;
    const data = new FormData(form);
    const body = {
      script: Number(data.get("version")), slots: data.getAll("slot").map(Number),
      max_shot: Number(data.get("max_shot")), requirements: data.get("requirements")
    };
    if (setBoardCutState) {
      setBoardCutState({state: "running", startedAt: Date.now(), message: "正在切分镜头…"});
    } else {
      fields.inert = send.disabled = true;
      if (cancel) cancel.disabled = true;
      form.setAttribute("aria-busy", "true");
      status.textContent = "正在切分镜头…";
    }
    try {
      const updated = await post("boards" + revision(), body);
      if (setBoardCutState) {
        setBoardCutState(null, updated);
      } else if (current()) {
        await onSaved(updated);
      }
    } catch (error) {
      if (setBoardCutState) {
        setBoardCutState({state: "failed", message: error.message});
      } else {
        status.textContent = error.message;
        fields.inert = send.disabled = false;
        if (cancel) cancel.disabled = false;
        form.removeAttribute("aria-busy");
      }
    }
  };
}

export function makeBoardForm(project, page, {previous, sourceScript, onSaved, onCancel, submitLabel, note}) {
  const form=document.createElement("form");
  form.id="board";
  const defaultLabel = submitLabel || (onCancel?"生成":"切分镜头");
  if (!onCancel) form.className="board-preparation";
  form.innerHTML=`<div class="board-fields"><div class="board-settings">${versionSelect("剧本版本",project.scripts,sourceScript)}
    <label>单镜时长上限<select name="max_shot">${[5,10,15,30].map(n=>`<option value="${n}" ${n===(previous?.max_shot||15)?"selected":""}>${n} 秒</option>`).join("")}</select></label></div>
    <section class="board-references"><div class="board-reference-heading"><h3>使用的参考图</h3><span data-count></span>
    <a data-fill>补齐参考图</a>${onCancel?"":'<a data-manage>参考图</a>'}</div><div class="v2-grid"></div></section>
    <details class="v2-board-extra" ${previous?.requirements?"open":""}><summary>补充切镜要求</summary><textarea aria-label="补充切镜要求" name="requirements" maxlength="4000">${esc(previous?.requirements)}</textarea></details></div>
    <footer>${note?`<small class="board-note">${esc(note)}</small>`:""}<span role="status"></span>${onCancel?'<button type="button" class="secondary">取消</button>':""}${submit(defaultLabel)}</footer>`;
  if (onCancel) form.querySelector("[type=button]").onclick = onCancel;
  const isCutting = () => page.boardCutState?.()?.state === "running" || project.running?.label === "切分镜";
  const validate = bindReferenceSelection(form, project, previous, page.url, !onCancel, isCutting);
  bindBoardSubmission(form, project, page, onSaved, defaultLabel, validate);
  return form;
}
