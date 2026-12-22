import {esc, shotNumber} from "./ui.js";
import {api} from "./http.js";
import {copyPrompt, icon, source} from "./app.js";
import {formatClipTime} from "./media-player.js";
import {bindClipEditor, effectivePrompt} from "./mv-editor.js";
import {bindClipPlayback} from "./mv-clip-playback.js";
import {bindClipTakes} from "./mv-clip-takes.js";
import {bindClipJobs} from "./mv-clip-jobs.js";

function createClipCard(clip, index, heading) {
  const card = document.createElement("article");
  card.className = "panel prompt-card";
  card.dataset.clipIndex = index;
  const duration = Math.max(0, Number(clip.end) - Number(clip.start)).toFixed(2).replace(/\.?0+$/, "");
  card.innerHTML = `<header class="clip-heading"><div class="mv-shot-title"><h3 tabindex="-1">${heading}</h3>${clip.plan ? `<details class="mv-cut-reason"><summary><span></span></summary><p>${esc([clip.plan.opening, clip.plan.entry, clip.plan.reason].filter(Boolean).join(" · "))}</p></details>` : ""}<span class="mv-shot-duration muted">${duration} 秒</span><button type="button" class="icon-button" data-audition aria-label="试听${heading}原曲，${formatClipTime(clip.start)}–${formatClipTime(clip.end)}，${duration} 秒" title="试听原曲 ${formatClipTime(clip.start)}–${formatClipTime(clip.end)} · ${duration} 秒">${icon("headphones")}</button><div data-rewrite-feedback hidden><span class="muted" role="status"></span> <button type="button" class="text-button" data-open-draft hidden>查看草稿</button></div><button type="button" class="secondary mv-recovery-toggle" data-recovery-toggle aria-expanded="false" aria-controls="mv-recovery-panel-${index}" hidden>任务中断 · 处理</button></div>
    <div class="mv-shot-status">
    <span class="clip-status" data-clip-status data-state="loading">读取生成状态…</span>
    </div>
    <div class="mv-shot-actions">
    <button class="icon-button" type="button" data-task-toggle aria-label="本次任务详情" title="本次任务详情" aria-expanded="false" aria-controls="mv-task-details-${index}" hidden>${icon("list")}</button>
    <button class="icon-button danger" type="button" data-cancel-running aria-label="取消生成" title="取消生成" hidden>${icon("close")}</button>
        <div class="mv-view-modes" role="group" aria-label="审片模式">
          <button class="secondary" type="button" data-single-mode aria-pressed="true">单镜</button>
          <button class="secondary" type="button" data-sequence aria-pressed="false">连看镜头</button>
        </div>
    </div></header>
    <details id="mv-task-details-${index}" class="mv-metadata" data-task-details hidden><summary>本次任务详情</summary><div class="mv-metadata-groups"></div></details>


    <div class="clip-output-row">
      <section class="mv-saved-settings" data-results aria-label="镜 ${shotNumber(index)} 成片">
        <span class="muted" data-empty-version>暂无成片</span>
        <div class="mv-pending-preview" hidden><img alt="本镜参考图"><div><h4>本次生成提示词</h4><p></p></div></div>
        <div id="mv-sequence-${index}" class="mv-inline-sequence" hidden></div>
        <div class="mv-preview-version">
          <label class="mv-take-picker" hidden>正在预览<select data-history aria-label="正在预览的成片版本"></select></label>
          <span data-single-version hidden></span>
          <button class="secondary" data-adopt>设为成片</button>
          <span class="mv-desk-adopted muted" title="从前镜连看时，依次使用上次连看的选择、设为成片的版本或最新版。"></span>
          <span data-old-images class="muted" hidden></span>
        </div>
        <div class="mv-history-actions">
          <button type="button" class="secondary" data-video-preview aria-expanded="false" aria-controls="mv-player-${index}">预览</button>
          <button type="button" class="primary" data-generate aria-haspopup="dialog">生成视频</button>
          <button type="button" class="secondary" data-upscale aria-haspopup="dialog" hidden>生成超分</button>
          <button type="button" class="icon-button" popovertarget="mv-files-${index}" title="更多成片操作" aria-label="更多成片操作">${icon("more")}</button>
          <div class="mv-file-actions" popover id="mv-files-${index}">
            <a class="icon-button" data-video-calls aria-label="查看此成片的调用记录" title="查看此成片的调用记录">${icon("clock")}<span>查看调用</span></a>
            <button type="button" class="icon-button danger" data-delete-video aria-label="删除此成片" title="删除此成片">${icon("trash")}<span>删除成片</span></button>
          </div>
        </div>
      </section>
      <div class="mv-result-info">
        <button type="button" class="mv-prompt-toggle" data-result-details aria-expanded="false" aria-controls="mv-details-${index}" hidden>成片详情</button>
        <button type="button" class="mv-prompt-toggle" data-inputs aria-expanded="false" aria-controls="mv-inputs-${index}" hidden>生成输入</button>
        <div class="mv-prompt-tools">
          <button type="button" class="mv-prompt-toggle" data-prompt-disclosure aria-expanded="false" aria-controls="mv-read-${index}">提示词</button>
          <button class="icon-button mv-prompt-copy" data-copy aria-label="复制本段提示词" title="复制本段提示词">${icon("copy")}</button>
        </div>
      </div>
    </div>
      <dialog id="mv-review-${index}" class="mv-regenerate-dialog" aria-labelledby="mv-review-title-${index}">
        <header class="mv-regenerate-header">
          <div class="mv-regenerate-title-group">
            <h3 tabindex="-1" id="mv-review-title-${index}"></h3>
          </div>
          <div class="mv-regenerate-header-tools">
            <div data-source-field><span data-source-caption></span><label>参数来源<select data-source></select></label><details data-source-change><summary>切换来源</summary></details></div>
            <button type="button" class="icon-button mv-dialog-close" data-close-dialog aria-label="关闭" title="关闭">${icon("close")}</button>
          </div>
        </header>
        <div class="mv-regenerate-body">
          <div class="mv-regenerate-col-main">
            <section data-content>
              <div class="mv-clip-prompt-actions">
                <button type="button" class="text-button" data-discard-draft hidden aria-label="撤销草稿并恢复来源提示词">撤销草稿</button>
              </div>
              <details data-prompt-editor open><summary data-prompt-label>镜头提示词</summary>
              <textarea id="mv-run-prompt-${index}" data-run-prompt aria-label="镜头提示词" rows="6" maxlength="20000"></textarea>
              <div class="mv-prompt-ai-box">
                <div class="mv-prompt-ai-header">
                  <span class="mv-prompt-ai-title">AI 改写提示词</span>
                  <small class="muted" data-rewrite-frames role="status" hidden></small>
                  <div class="mv-prompt-ai-actions">
                    <button type="button" data-undo-rewrite class="text-button" hidden>撤销本次改写</button>
                    <button type="button" data-draft class="text-button" hidden>载入上次重写草稿</button>
                  </div>
                </div>
                <div class="mv-rewrite-row">
                  <textarea data-requirements aria-label="改写要求" rows="2" maxlength="4000" placeholder="输入改写要求（留空则按原计划重新生成），例如：保留舞台和人物，改为固定近景"></textarea>
                  <button type="button" data-rewrite class="v2-vary-btn"><svg aria-hidden="true"><use href="#i-wand"/></svg><span data-rewrite-label>重新生成提示词</span></button>
                </div>
              </div>
            </details></section>
          </div>
          <div class="mv-regenerate-col-side">
            <div class="mv-review-materials">
              <div class="mv-media-field mv-reference-field" data-review-photos>
                <div class="mv-section-bar">
                  <span class="mv-field-label">参考画面 <span class="mv-image-count" aria-live="polite"></span></span>
                  <div class="mv-reference-tools" data-reference-tools></div>
                </div>
                <div class="mv-anchor"><div class="mv-images">
                  <input data-add-reference-file type="file" accept="image/png,image/jpeg,image/webp" multiple hidden>
                  <button type="button" class="mv-stack" aria-expanded="true" aria-controls="mv-run-images-${index}" hidden></button>
                  <div class="mv-gallery" data-run-images id="mv-run-images-${index}"></div>
                  <button type="button" class="secondary mv-close-images" hidden>收起参考图</button>
                  <button type="button" class="mv-slot mv-add-photo" aria-label="添加参考图"><svg aria-hidden="true"><use href="#i-plus"/></svg><span>添加</span></button>
                  <button type="button" class="mv-add-photo-more" aria-label="添加参考图" hidden><svg aria-hidden="true"><use href="#i-plus"/></svg></button>
                </div></div>
              </div>
            </div>
            <div class="mv-output-fields">${document.getElementById("mv-output-options").innerHTML}
              <label data-seed-choice>种子策略<select data-reuse-seed><option value="">随机种子</option><option>沿用来源种子</option></select></label>
              <label data-ending-field hidden>片尾延长（秒）<input data-ending name="ending_seconds" type="number" min="0" step="0.1" value="0" autocomplete="off" inputmode="decimal" aria-describedby="mv-ending-hint-${index}"><small class="muted" data-ending-hint id="mv-ending-hint-${index}"></small></label>
            </div>
            <div class="mv-frame-slots" data-frames id="mv-frames-${index}"></div>
          </div>
        </div>
        <p data-rewrite-wait role="status" hidden>正在改写提示词，完成后可查看草稿。</p>
        <p data-editor-status role="status"></p>
        <div class="mv-review-actions">
          <p class="muted mv-review-note">生成时会先将修改的提示词和参考图保存为本镜默认内容。</p>
          <button type="button" class="secondary" data-dismiss>取消</button>
          <button type="button" class="primary" data-confirm-version>生成新版本</button>
        </div>
      </dialog>`;
  return card;
}

function createClipTray(index, heading) {
  const tray = document.createElement("section");
  tray.className = "panel mv-shot-tray";
  tray.dataset.clipIndex = index;
  tray.hidden = true;
  tray.innerHTML = `<header><h4 id="mv-tray-title-${index}"></h4><button type="button" class="secondary">收起</button></header>
    <div id="mv-player-${index}" hidden><div class="video-player"><video playsinline preload="metadata" aria-label="${heading}成片"></video></div></div>
    <div id="mv-read-${index}" hidden><pre class="h3-prompt"></pre><button type="button" class="secondary" data-edit-default>编辑本镜默认提示词</button>
      <form data-default-form hidden><label>本镜默认提示词<textarea required maxlength="20000"></textarea></label>
      <button class="primary">保存默认提示词</button> <button type="button" class="secondary" data-dismiss>取消</button></form>
      <span role="status" data-default-state></span></div>
    <div id="mv-details-${index}" class="mv-metadata" hidden><div class="mv-metadata-groups"></div></div>
    <div id="mv-inputs-${index}" class="mv-frame-history" hidden></div>

    <div id="mv-recovery-panel-${index}" data-recovery-panel hidden>
      <p data-recovery-note hidden></p>
      <div class="mv-history-toolbar" data-query-recovery hidden>
        <label for="mv-recovery-${index}">查询中断的任务</label>
        <select id="mv-recovery-${index}"></select>
        <button class="secondary" type="button">继续查询</button>
        <button class="text-button danger" type="button" data-cancel-selected hidden>取消生成</button>
      </div>
      <button type="button" class="secondary" data-recovery-retry hidden>重新生成</button>
    </div>`;
  tray.setAttribute("aria-labelledby", "mv-tray-title-" + index);
  return tray;
}

function bindClipPrompt(card, promptPanel, clip, clipPath, {inlinePrompt, promptLabel, panels, syncClip}) {
  const select = card.querySelector("[data-history]");
  const copy = card.querySelector("[data-copy]");
  const editDefault = promptPanel.querySelector("[data-edit-default]");
  const form = promptPanel.querySelector("[data-default-form]");
  const field = form.querySelector("textarea");
  const promptText = promptPanel.querySelector("pre");
  if (inlinePrompt) {
    field.parentElement.replaceWith(field);
    field.setAttribute("aria-label", "镜头提示词");
    field.className = "h3-prompt";
    field.addEventListener("keydown", event => {
      if (event.key === "Escape" && !event.isComposing) closeEditor();
    });
  }
  const feedback = promptPanel.querySelector("[data-default-state]");
  let expectedEdit;
  editDefault.onclick = () => {
    expectedEdit = clip.edit_number || 0;
    field.value = effectivePrompt(clip);
    if (inlinePrompt) promptText.hidden = true;
    form.hidden = false;
    editDefault.hidden = true;
    feedback.textContent = "";
    field.focus();
  };
  function closeEditor() {
    form.hidden = true;
    if (inlinePrompt) promptText.hidden = false;
    editDefault.hidden = false;
    editDefault.focus();
  }
  form.querySelector("[data-dismiss]").onclick = closeEditor;
  form.onsubmit = async event => {
    event.preventDefault();
    if (form.inert) return;
    form.inert = true;
    try {
      const updated = await api(clipPath, {method:"PUT",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({expected:expectedEdit,prompt:field.value})});
      syncClip(updated);
      feedback.textContent = "已保存本镜默认提示词 R" + (1 + (updated.revisions?.length || 0));
      closeEditor();
    } catch (error) { feedback.textContent = error.message; }
    finally { form.inert = false; }
  };
  const displayedPrompt = () => select.value ? select.videoRequests?.get(select.value)?.clip_inputs?.prompt : effectivePrompt(clip);
  const updatePrompt = () => {
    const text = displayedPrompt();
    if (promptLabel) {
      const version = select.value && select.selectedIndex >= 0 ? "V" + (select.length - select.selectedIndex) : "";
      promptLabel.textContent = version ? version + " 镜头提示词" : "镜头提示词";
    }
    promptPanel.querySelector("pre").textContent = text ?? "此成片未保存提示词。";
    copy.disabled = !text;
    panels.updateTitle();
  };
  updatePrompt();
  copy.onclick = () => copyPrompt(displayedPrompt(), "本段提示词已复制");
  return updatePrompt;
}

function arrangeClipCard(card, tray, studio, promptPanel, promptLabel) {
  const main = document.createElement("div");
  main.className = "studio-shot-main";
  const controls = card.querySelector(".clip-output-row");
  controls.before(main);
  main.append(controls, tray);
  if (promptLabel) {
    const promptToggle = card.querySelector("[data-prompt-disclosure]");
    const editDefault = promptPanel.querySelector("[data-edit-default]");
    const tools = promptToggle.parentElement;
    promptToggle.replaceWith(promptLabel);
    if (editDefault) editDefault.hidden = true;
    promptPanel.prepend(tools);
    promptPanel.classList.add("studio-inline-prompt");
    promptPanel.hidden = false;
    main.append(promptPanel);
  }
}

export function mountClipCard(board, index, {cards, shots, path, active, projectTitle, studio, refresh, tasks, desk}) {
  const clip = board.clips[index];
  const heading = "镜 " + shotNumber(index);
  const card = createClipCard(clip, index, heading);
  const files = card.querySelector(".mv-file-actions");
  files.addEventListener("click", event => {
    if (event.target.closest("button,a")) files.hidePopover();
  });
  const tray = createClipTray(index, heading);
  const previewPanel = tray.querySelector("[id^=mv-player-]");
  const promptPanel = tray.querySelector("[id^=mv-read-]");
  const inlinePrompt = !studio.review;
  const promptLabel = inlinePrompt ? document.createElement("strong") : null;
  const video = previewPanel.querySelector("video");
  const row = Math.floor(index / 2);
  card.style.setProperty("--row-order", row * 4 + index % 2);
  tray.style.setProperty("--row-order", row * 4 + 2 + index % 2);
  const sequenceKey = `vr-mv-sequence:${board.record_id}:${board.number}`;
  const panels = bindClipPlayback(card, tray, board, index, {cards, active, projectTitle, studio, sequenceKey, syncQuality:() => takes.syncQuality()});
  const updatePrompt = bindClipPrompt(card, promptPanel, clip, path + "/clips/" + index, {
    inlinePrompt, promptLabel, panels, syncClip:updated => takes.syncClip(updated)
  });
  const title = card.querySelector("h3");
  title.id = "mv-shot-title-" + (index + 1);
  const takes = bindClipTakes(card, tray, board, index, {cards, path, video, sequenceKey, panels, refresh, tasks, updatePrompt, shots});
  const editor = bindClipEditor(card, board, index, {path, refresh, updatePrompt}, tasks);
  const renderJobs = bindClipJobs(card, tray, board, index, {refresh, panels, takes, openGeneration:editor.openGeneration});
  const sections = (clip.section_numbers || clip.plan?.section_numbers || [clip.section]).map(n => board.sections?.[n-1]).filter(Boolean);
  if (sections.length) {
    const source = document.createElement("details");
    source.className = "mv-metadata";
    source.innerHTML = `<summary>对应剧本 · ${sections.map(s => esc(s.title)).join("、")}</summary>${sections.map(s => `<p>${esc(s.narrative)}</p>`).join("")}`;
    card.append(source);
  }
  cards.push(card);
  document.getElementById("mv-output").append(card);
  arrangeClipCard(card, tray, studio, promptPanel, promptLabel);
  desk.mount(index, card, previewPanel, tray);
  return {editor, takes, renderJobs};
}
