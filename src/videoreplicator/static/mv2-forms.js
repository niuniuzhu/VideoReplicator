import {$, esc} from "./ui.js";
import {api, post} from "./http.js";
import {empty, icon, names, route} from "./app.js";
export function img(asset) {
  const name = esc(asset.name);
  if (asset.missing) return `<span class="catalog-missing">缺失资产 · ${name}</span>`;
  return `<img src="/api/mv2/assets/${esc(asset.id)}" alt="${name}" loading="lazy">`;
}
export function selectedImageCaption(slot) {
  const name = slot.asset?.name;
  return name && name !== slot.name
    ? `<small class="v2-selected-image">用图：${esc(name)}</small>` : "";
}

// Work that runs in this page (picture queues, an export download) is lost on reload or close,
// so while any is running the browser asks before leaving. holdPage returns the release.
// The listener is attached only while work runs: an idle one would still change how the page unloads.
const pageWork = new Set();
const askBeforeLeaving = event => event.preventDefault();
export function holdPage() {
  const token = Symbol();
  if (!pageWork.size) addEventListener("beforeunload", askBeforeLeaving);
  pageWork.add(token);
  return () => {
    if (pageWork.delete(token) && !pageWork.size) removeEventListener("beforeunload", askBeforeLeaving);
  };
}

// Space toggles playback on the shooting and delivery desks, but a focused control keeps its own
// meaning (a button presses, a radio selects). Timeline shot blocks are the exception: after picking
// a shot, Space plays from it.
export function spaceBelongsToControl(target) {
  const control = target?.closest("a, summary, button, [role=button], [role=radio], [role=tab], [role=menuitem], [role=switch], [role=checkbox]");
  return !!control && !control.closest(".mv-directory nav");
}
export const link = (url,label) => `<a href="${esc(url)}">${esc(label)}</a>`;
export const submit = label => `<button class="primary" type="submit">${label}</button>`;
export function emptyStep(icon,title,description,actions){
  return `<section class="studio-empty-step"><svg aria-hidden="true"><use href="#i-${icon}"/></svg>
    <h2>${esc(title)}</h2><p class="muted">${esc(description)}</p><div class="v2-tools">${actions}</div></section>`;
}
export function nextStepAction(project,url){
  let route="audio", label="去上传歌曲";
  if(project.song){
    if(!project.listening || project.lyrics_ready===false){
      label=project.listening?"去识别歌词":"去分析歌曲";
    }else{
      const latest=project.scripts.length;
      const available=project.direction_batches?.some(batch=>batch.directions.some(d=>!d.deleted));
      route=latest?"script?v="+latest:"directions";
      label=latest?"继续剧本":available?"选择导演方案":"去生成导演方案";
    }
  }
  return `<a class="primary" href="${esc(url(route))}">${label}</a>`;
}
export const options = (list,n) => list.map((item,i)=>item.draft?"":`<option value="${i+1}" ${i+1===n?"selected":""}>第 ${i+1} 稿</option>`).join("");
export function referenceFormat(ref) {
  return ref.aspect_ratio ? `<small>${[ref.subject_type,ref.layout,ref.aspect_ratio].filter(Boolean).map(esc).join(" · ")}</small>` : "";
}
export const versionSelect=(title,list,n)=>`<label>${title}<select name="version">${options(list,n)}</select></label>`;

export function bind(target, work) {
  const form = typeof target === "string" ? document.querySelector("#mv2-content #" + target) : target;
  if (!form) return;
  form.onsubmit = async event => {
    event.preventDefault();
    const button = event.submitter || form.querySelector("button");
    if (button.disabled) return;
    const data = new FormData(form);
    const controls = [...form.querySelectorAll("input, select, textarea, button")].filter(el => !el.disabled);
    controls.forEach(el => { el.disabled = true; });
    button.setAttribute("aria-busy", "true");
    let status = form.querySelector("[role=status]");
    if (!status) {
      status = document.createElement("p");
      status.setAttribute("role", "status");
      form.append(status);
    }
    status.textContent = form.dataset.pending || "正在处理…";
    try {
      await work(data);
      status.textContent = "已完成";
    } catch (error) {
      status.textContent = error.message;
      const project = location.hash.match(/^#mv-studio\/([a-f0-9]{32})\//);
      // "项目正在…" is a wait, not a failure: the strip under the project head shows what is running.
      if (project && error.status !== 409) {
        const logs = document.createElement("a");
        logs.href = "#calls?mv_record_id=mv2_" + project[1] + "&status=failed";
        logs.textContent = "查看项目失败调用";
        status.append(" ", logs);
      }
    } finally {
      button.removeAttribute("aria-busy");
      controls.forEach(el => { el.disabled = false; });
    }
  };
}

// A storyboard as the director desk names it: "当前分镜", or "第 k 次切镜" counted within its own
// script draft (prefixed with the draft when it isn't the current one's), never the global number.
export function cutName(p, number, current) {
  if (number === current) return "当前分镜";
  const board = p.boards[number - 1];
  if (!board) return "分镜";
  const nth = p.boards.slice(0, number).filter(other => other.script === board.script).length;
  const draft = current && p.boards[current - 1]?.script !== board.script ? "第 " + board.script + " 稿 · " : "";
  return draft + "第 " + nth + " 次切镜";
}

const FIXED_RATIO_LAYOUTS = new Set(["人物五视图", "生物多视图", "群像站位图"]);
const RATIO_OPTIONS = ["16:9", "9:16", "1:1"];

export function refFormatBar(target, currentRatio) {
  const ratio = currentRatio || target?.aspect_ratio || "16:9";
  const fixed = FIXED_RATIO_LAYOUTS.has(target?.layout);
  if (fixed) {
    const text = [target?.subject_type, target?.layout, ratio].filter(Boolean).map(esc).join(" · ");
    return `<div class="v2-ref-format-bar">${text ? `<small>${text}</small>` : ""}<input type="hidden" name="aspect_ratio" value="${esc(ratio)}"></div>`;
  }
  const meta = [target?.subject_type, target?.layout].filter(Boolean).map(esc).join(" · ");
  const radios = RATIO_OPTIONS.map(r =>
    `<label class="v2-ratio-opt"><input type="radio" name="aspect_ratio" value="${r}" ${r === ratio ? "checked" : ""}><span>${r}</span></label>`
  ).join("");
  return `<div class="v2-ref-format-bar">${meta ? `<small>${meta}</small>` : ""}<div class="v2-ratio-group" role="radiogroup" aria-label="画幅比例"><span class="v2-ratio-label">画幅</span>${radios}</div></div>`;
}

export function refPromptField(draft) {
  return `<div class="v2-ref-field">
    <div class="v2-ref-field-head">
      <label for="ref-instruction">槽位描述（原文用于生图）</label>
      <span class="v2-ref-form-status" data-vary-status role="status"></span>
    </div>
    <textarea id="ref-instruction" required name="instruction" maxlength="4000">${esc(draft)}</textarea>
  </div>`;
}

export function refPromptFooter(submitLabel) {
  return `<footer class="v2-ref-form-footer">
    <div class="v2-ref-footer-left">
      <button type="button" class="v2-vary-btn" data-vary-prompt><svg aria-hidden="true"><use href="#i-wand"/></svg><span data-vary-label>换一版描述</span></button>
      <button type="button" class="text-button" data-reset-prompt hidden>恢复原稿</button>
    </div>
    ${submit(submitLabel)}
  </footer>`;
}

export function bindVaryPrompt(form, {post, ver, target, originalDraft, onChange} = {}) {
  const textarea = form?.querySelector('textarea[name="instruction"]');
  const varyBtn = form?.querySelector("[data-vary-prompt]");
  const varyLabel = form?.querySelector("[data-vary-label]");
  const resetBtn = form?.querySelector("[data-reset-prompt]");
  const statusEl = form?.querySelector("[data-vary-status]");
  const submitBtn = form?.querySelector('button[type="submit"]');
  if (!textarea || !varyBtn) return;
  const base = originalDraft ?? textarea.value;
  const syncReset = () => { if (resetBtn) resetBtn.hidden = textarea.value === base; };
  syncReset();
  textarea.addEventListener("input", () => {
    syncReset();
    onChange?.(textarea.value);
  });
  const radios = [...form.querySelectorAll('input[type="radio"][name="aspect_ratio"]')];
  radios.forEach(radio => {
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      const next = radio.value;
      const updated = textarea.value.replace(/(^|\r?\n[\t ]*\r?\n)(?:16:9|9:16|1:1)(?=[\s，,])/, `$1${next}`);
      if (updated !== textarea.value) {
        textarea.value = updated;
        onChange?.(updated);
        syncReset();
      }
    });
  });
  if (resetBtn) {
    resetBtn.onclick = () => {
      textarea.value = base;
      onChange?.(base);
      syncReset();
      if (statusEl) { statusEl.textContent = ""; delete statusEl.dataset.state; }
      textarea.focus();
    };
  }
  varyBtn.onclick = async () => {
    if (varyBtn.disabled) return;
    const currentText = textarea.value.trim() || base.trim();
    if (!currentText) return;
    varyBtn.disabled = true;
    varyBtn.setAttribute("aria-busy", "true");
    if (varyLabel) varyLabel.textContent = "改写中…";
    if (resetBtn) resetBtn.disabled = true;
    if (submitBtn) submitBtn.disabled = true;
    radios.forEach(r => { r.disabled = true; });
    textarea.disabled = true;
    if (statusEl) { delete statusEl.dataset.state; statusEl.textContent = "正在构思新一版外观描述…"; }
    try {
      const res = await post("refs/vary-prompt", {
        script: ver || null,
        instruction: currentText,
        name: target?.name || "",
        subject_type: target?.subject_type || "",
        layout: target?.layout || ""
      });
      if (!form.isConnected) return;
      if (res?.instruction) {
        textarea.value = res.instruction;
        onChange?.(res.instruction);
        if (statusEl) statusEl.textContent = "已换一版描述，可微调或再换";
      }
    } catch (error) {
      if (!form.isConnected) return;
      if (statusEl) {
        statusEl.dataset.state = "error";
        statusEl.textContent = error.message || "改写失败，请重试";
      }
    } finally {
      varyBtn.disabled = false;
      varyBtn.removeAttribute("aria-busy");
      if (varyLabel) varyLabel.textContent = "换一版描述";
      if (resetBtn) resetBtn.disabled = false;
      if (submitBtn) submitBtn.disabled = false;
      radios.forEach(r => { r.disabled = false; });
      textarea.disabled = false;
      syncReset();
      if (form.isConnected) textarea.focus();
    }
  };
}
