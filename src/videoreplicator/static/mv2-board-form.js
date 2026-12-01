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

function bindReferenceSelection(form, project, previous, url, allowRepair) {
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
    submitButton.hidden = missing;
    const manage = form.querySelector("[data-manage]");
    if (manage) {
      manage.href = url("refs?v=" + version);
      manage.hidden = !fill.hidden;
    }
    fill.href = url((references.length ? "refs/needs" : "refs") + "?v=" + version);
  }
  function validate() {
    const selected = grid.querySelectorAll("input:checked").length;
    form.querySelector("[data-count]").textContent = "已选 " + selected + " 张";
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
}

function bindBoardSubmission(form, {post, revision, current}, onSaved) {
  const fields = form.querySelector(".board-fields");
  const send = form.querySelector("[type=submit]");
  const cancel = form.querySelector("[type=button]");
  const status = form.querySelector("[role=status]");
  form.onsubmit = async event => {
    event.preventDefault();
    if (send.disabled || fields.inert) return;
    const data = new FormData(form);
    const body = {
      script: Number(data.get("version")), slots: data.getAll("slot").map(Number),
      max_shot: Number(data.get("max_shot")), requirements: data.get("requirements")
    };
    fields.inert = send.disabled = true;
    if (cancel) cancel.disabled = true;
    form.setAttribute("aria-busy", "true");
    status.textContent = "正在生成分镜…";
    try {
      const updated = await post("boards" + revision(), body);
      if (current()) await onSaved(updated);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      fields.inert = send.disabled = false;
      if (cancel) cancel.disabled = false;
      form.removeAttribute("aria-busy");
    }
  };
}

export function makeBoardForm(project, page, {previous, sourceScript, onSaved, onCancel}) {
  const form=document.createElement("form");
  form.id="board";
  if (!onCancel) form.className="board-preparation";
  form.innerHTML=`<div class="board-fields"><div class="board-settings">${versionSelect("剧本版本",project.scripts,sourceScript)}
    <label>单镜时长上限<select name="max_shot">${[5,10,15,30].map(n=>`<option value="${n}" ${n===(previous?.max_shot||15)?"selected":""}>${n} 秒</option>`).join("")}</select></label></div>
    <section class="board-references"><div class="board-reference-heading"><h3>参考图</h3><span data-count></span>
    <a data-fill>去补参考图</a>${onCancel?"":'<a data-manage>管理用图</a>'}</div><div class="v2-grid"></div></section>
    <details class="v2-board-extra" ${previous?.requirements?"open":""}><summary>补充分镜要求</summary><textarea aria-label="补充分镜要求" name="requirements" maxlength="4000">${esc(previous?.requirements)}</textarea></details></div>
    <footer><span role="status"></span>${onCancel?'<button type="button" class="secondary">取消</button>':""}${submit(onCancel?"生成":"按剧本生成分镜")}</footer>`;
  if (onCancel) form.querySelector("[type=button]").onclick = onCancel;
  bindReferenceSelection(form, project, previous, page.url, !onCancel);
  bindBoardSubmission(form, page, onSaved);
  return form;
}

export function openBoardDrawer(view, project, page, board, version, trigger, onSaved) {
  const drawer = document.createElement("dialog");
  drawer.className = "studio-board-drawer";
  drawer.setAttribute("closedby", "any");
  drawer.setAttribute("aria-labelledby", "board-drawer-title");
  drawer.innerHTML = `<header><h2 id="board-drawer-title" tabindex="-1" autofocus>生成新版分镜</h2><p>基于分镜 V${version} · 剧本 V${board.script}</p></header>`;
  const form = makeBoardForm(project, page, {
    previous: board, sourceScript: board.script, onCancel: () => drawer.close(),
    onSaved(updated) {
      onSaved(updated);
      drawer.close();
    }
  });
  drawer.oncancel = event => {
    if (form.hasAttribute("aria-busy")) event.preventDefault();
  };
  drawer.onclose = () => {
    drawer.remove();
    trigger.focus({preventScroll:true});
  };
  drawer.append(form);
  view.append(drawer);
  drawer.showModal();
}
