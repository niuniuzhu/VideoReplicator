import {createWorkspace} from "./mv-workspace.js";
import {bindClipEditor, effectivePrompt, storedBlob} from "./mv-editor.js";
import {operationButton} from "./mv-tasks.js";
import {bindUpscale} from "./mv-upscale.js";
import {openBoardImage} from "./mv-board-image.js";

const get = id => document.getElementById("mv-" + id);
export {get as mvElement};
import {openBatch} from "./mv-batch.js";

let closeBoardSequence;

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
          <button class="secondary" type="button" data-sequence aria-pressed="false">连看分镜</button>
        </div>
    </div></header>
    <details id="mv-task-details-${index}" class="mv-metadata" data-task-details hidden><summary>本次任务详情</summary><div class="mv-metadata-groups"></div></details>


    <div class="clip-output-row">
      <section class="mv-saved-settings" data-results aria-label="分镜 ${index+1} 成片">
        <span class="muted" data-empty-version>暂无成片</span>
        <div id="mv-sequence-${index}" class="mv-inline-sequence" hidden></div>
        <div class="mv-preview-version">
          <label class="mv-take-picker" hidden>正在预览<select data-history aria-label="正在预览的成片版本"></select></label>
          <span data-single-version hidden></span>
          <button class="secondary" data-adopt>选用</button>
          <span class="mv-desk-adopted muted" title="从前镜连看时，依次使用上次连看的选择、已选用版或最新版。"></span>
          <span data-old-images class="muted" hidden></span>
        </div>
        <div class="mv-history-actions">
          <button type="button" class="primary" data-video-preview aria-expanded="false" aria-controls="mv-player-${index}">预览</button>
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
        <h3 tabindex="-1" id="mv-review-title-${index}"></h3>
        <div class="mv-regenerate-body"><div class="mv-output-fields">
        <div data-source-field><span data-source-caption></span><label>参数来源<select data-source></select></label><details data-source-change><summary>切换来源</summary></details></div>
        <div class="mv-review-materials">
          <div class="mv-media-field mv-reference-field" data-review-photos>
            <span class="mv-field-label">参考画面 <span class="mv-image-count" aria-live="polite"></span></span>
            <div class="mv-anchor"><div class="mv-images">
              <input data-add-reference-file type="file" accept="image/png,image/jpeg,image/webp" multiple hidden>
              <button type="button" class="mv-stack" aria-expanded="false" aria-controls="mv-run-images-${index}"></button>
              <div class="mv-gallery" data-run-images id="mv-run-images-${index}" inert></div>
              <button type="button" class="secondary mv-close-images">收起参考图</button>
              <button type="button" class="mv-slot mv-add-photo" aria-label="添加参考图"><span aria-hidden="true">＋</span>参考图</button>
              <button type="button" class="mv-add-photo-more" aria-label="添加参考图" hidden>＋</button>
            </div></div>
          </div>
        <section data-content>
          <div class="mv-clip-prompt-actions">
            <button type="button" class="text-button" data-discard-draft hidden aria-label="撤销草稿并恢复来源提示词">撤销</button>
            <button type="button" class="icon-button" popovertarget="mv-prompt-menu-${index}" title="提示词操作" aria-label="提示词操作">${icon("more")}</button>
            <div class="mv-file-actions" popover id="mv-prompt-menu-${index}"><button type="button" class="secondary" data-save-default>设为本镜默认内容</button></div>
          </div>
          <details data-prompt-editor open><summary data-prompt-label>分镜提示词</summary>
          <textarea id="mv-run-prompt-${index}" data-run-prompt aria-label="分镜提示词" rows="5" maxlength="20000"></textarea>
          <label>改写要求<textarea data-requirements rows="2" maxlength="4000" placeholder="例如：保留舞台和人物，改为固定近景"></textarea></label>
          <button type="button" data-rewrite class="secondary">改写</button>
          <small class="muted" data-rewrite-frames role="status" hidden></small>
          <button type="button" data-undo-rewrite class="text-button" hidden>撤销本次改写</button>
          <details data-revisions hidden><summary>提示词修订</summary>
            <select aria-label="选择历史提示词"></select><button type="button" data-restore class="text-button">载入修订</button></details>
          <button type="button" data-draft class="text-button" hidden>载入上次重写草稿</button>
        </details></section>
        </div>${get("output-options").innerHTML}
        <label data-seed-choice>种子策略<select data-reuse-seed><option value="">随机种子</option><option>沿用来源种子</option></select></label>
        <label data-ending-field hidden>片尾延长（秒）<input data-ending name="ending_seconds" type="number" min="0" step="0.1" value="0" autocomplete="off" inputmode="decimal" aria-describedby="mv-ending-hint-${index}"><small class="muted" data-ending-hint id="mv-ending-hint-${index}"></small></label>
        <div class="mv-frame-slots" data-frames id="mv-frames-${index}"></div>
        </div></div>
        <p data-rewrite-wait role="status" hidden>正在改写提示词，完成后可查看草稿。</p>
        <p data-editor-status role="status"></p>
        <div class="mv-review-actions"><button type="button" class="secondary" data-dismiss>取消</button>
          <button type="button" class="primary" data-confirm-version>生成新版本</button></div>
      </dialog>`;
  return card;
}

function renderClipJobs(card, index, clip, history, updateJumpStatus) {
  const running = history.find(job => ["queued", "running"].includes(job.status));
  const latest = running || history[0];
  const recoveryPanel = document.getElementById("mv-recovery-panel-" + index);
  const recoveryToggle = card.querySelector("[data-recovery-toggle]");
  const taskDetails = document.getElementById("mv-task-details-" + index);
  showVideoMetadata(taskDetails, latest?.status === "succeeded" ? null : latest?.request, false);
  const taskToggle = card.querySelector("[data-task-toggle]");
  taskToggle.hidden = taskDetails.hidden || latest?.status === "interrupted" || Boolean(latest?.can_resume_query);
  taskToggle.setAttribute("aria-expanded", String(taskDetails.open));
  taskToggle.onclick = () => {
    taskDetails.open = !taskDetails.open;
    taskToggle.setAttribute("aria-expanded", String(taskDetails.open));
  };
  const pending = ["queued", "running"].includes(latest?.status);
  const cancel = card.querySelector("[data-cancel-running]");
  cancel.hidden = !(pending && (latest.request.remote_id || latest.status === "queued") && !latest.cancel_state && latest.progress !== "正在下载 MP4");
  cancel.dataset.job = latest?.id || "";
  const cancelling = pending && latest.cancel_state;
  card.querySelector("[data-generate]").dataset.active = String(pending);
  card.querySelector("[data-generate]").disabled = pending || card.dataset.submitting === "true";
  const videos = history.filter(job => job.status === "succeeded");
  card.dataset.hasVideo = String(videos.length > 0);
  const generateClip = card.querySelector("[data-generate]");
  generateClip.className = videos.length ? "secondary" : "primary";
  generateClip.textContent = pending ? (latest.status === "queued" ? "排队中…" : "正在生成…") :
    latest?.status === "failed" ? "重试生成…" : videos.length ? "再次生成" : "生成视频";
  const status = card.querySelector("[data-clip-status]");
  const submitting = card.dataset.submitting === "true";
  status.dataset.state = submitting ? "running" : latest?.status || "idle";
  const meta = latest?.request.remote_metadata || {};
  const queued = pending && (latest.status === "queued" || meta.remote_status === "queued" || latest.progress === "远端排队中");
  const stage = pending && !cancelling && !latest.request.retry_delay ? meta.stage : null;
  const percent = (stage === "sampling" || stage === "deflickering") && Number.isFinite(meta.progress_percent) && meta.progress_percent >= 0 && meta.progress_percent <= 100
    ? Math.round(meta.progress_percent) + "%" : "";
  status.dataset.percent = percent;
  status.dataset.queued = String(queued);
  const steps = Number.isInteger(meta.current_step) && Number.isInteger(meta.total_steps) ? ` · ${meta.current_step}/${meta.total_steps} 步` : "";
  const phase = {preparing:"准备模型与输入", sampling:"采样中" + steps + (percent ? " · " + percent : ""),
    decoding:"解码与帧处理", deflickering:"去闪烁中" + (percent ? " · " + percent : ""), encoding:"正在编码"}[stage] ||
    (queued && !latest.request.retry_delay && Number.isInteger(meta.queue_ahead) ? (meta.queue_ahead === 0 ? "排队中 · 下一位" : "排队中 · 前方 " + meta.queue_ahead + " 个任务") : "");
  const jumpState = {queued:"排队中", running:"生成中", succeeded:"已生成", failed:"生成失败",
    interrupted:"任务中断", cancelled:"已取消"}[latest?.status] || "尚未生成";
  updateJumpStatus(index, submitting ? "正在提交"
    : cancelling ? "正在确认取消" : latest?.can_resume_query ? "状态查询中断" : pending && latest.progress ? latest.progress : jumpState,
    status.dataset.state);
  status.textContent = submitting ? "正在提交…" : cancelling ? "正在确认取消" : latest?.status === "cancelled" ? "已取消" : latest?.can_resume_query ? "状态查询中断" : latest?.error || (pending
    ? phase || latest.progress || (latest.status === "queued" ? "排队中" : "生成中")
    : latest?.status === "succeeded"
      ? ""
      : latest?.status === "failed" ? "生成失败 · 可重新生成"
        : latest?.status === "interrupted" ? "任务中断 · 可重新生成" : "");
  const recovery = recoveryPanel.querySelector("[data-query-recovery]");
  const choices = recovery.querySelector("select");
  const resumable = history.filter(job => job.can_resume_query);
  const ids = resumable.map(job => job.id).join(",");
  if (choices.dataset.ids !== ids) {
    const previous = choices.value;
    choices.replaceChildren(...resumable.map(job => new Option(date(job.created_at) + " · " + job.request.remote_id.slice(-8), job.id)));
    if (resumable.some(job => job.id === previous)) choices.value = previous;
    choices.dataset.ids = ids;
  }
  const interrupted = latest?.status === "interrupted" || latest?.can_resume_query;
  const needsAttention = Boolean(resumable.length || interrupted);
  if (!needsAttention && recoveryToggle.getAttribute("aria-expanded") === "true") {
    const restoreFocus = recoveryPanel.closest(".mv-shot-tray").contains(document.activeElement);
    recoveryToggle.click();
    if (restoreFocus) card.querySelector("h3").focus({preventScroll:true});
  }
  recoveryToggle.hidden = !needsAttention;
  if (interrupted && !submitting) status.textContent = "";
  const note = recoveryPanel.querySelector("[data-recovery-note]");
  note.textContent = interrupted ? latest.error || (resumable.length ? "" : "此任务无法继续查询，可以重新生成。") : "";
  note.hidden = !note.textContent;
  recoveryPanel.querySelector("[data-recovery-retry]").hidden = !interrupted || Boolean(resumable.length);
  if (interrupted && taskDetails.parentElement !== recoveryPanel) recoveryPanel.append(taskDetails);
  if (!interrupted && taskDetails.parentElement === recoveryPanel) card.querySelector("header").after(taskDetails);
  recovery.hidden = !resumable.length;
  const cancelSelected = recovery.querySelector("[data-cancel-selected]");
  choices.onchange = () => {
    cancelSelected.hidden = !resumable.some(job => job.id === choices.value && !job.cancel_state);
    cancelSelected.disabled = pending;
  };
  choices.onchange();
  recovery.querySelector("button").disabled = pending || recovery.dataset.busy === "true";
  if (pending || latest?.error) status.setAttribute("role", "status");
  else status.removeAttribute("role");
  const select = card.querySelector("[data-history]");
  select.failedTake = latest?.status === "failed" ? latest : null;
  select.takes = new Map(videos.map(job => [job.id, job]));
  if (!videos.length && select.options.length) {
    select.replaceChildren();
    select.onchange();
    select.parentElement.hidden = true;
    delete select.dataset.latest;
    const review = document.getElementById("mv-review-" + index);
    card.querySelector(":is([data-result-details],[data-inputs],[data-sequence])[aria-expanded=true]")?.click();
    if (review.open) review.close();
    card.querySelector("[data-inputs]").hidden = true;
    card.querySelector("[data-result-details]").hidden = true;
    const preview = card.querySelector("[data-video-preview]");
    if (preview.getAttribute("aria-expanded") === "true") preview.click();
    const player = document.getElementById("mv-player-" + index).querySelector("video");
    player.removeAttribute("src");
    player.load();
  }
  const restoredInputs = videos.some(job => job.request.clip_inputs && !select.videoRequests?.get(job.id)?.clip_inputs);
  if (videos.length && (select.dataset.latest !== videos[0].id || select.options.length !== videos.length || restoredInputs)) {
    select.parentElement.hidden = videos.length === 1;
    card.querySelector("[data-single-version]").hidden = videos.length !== 1;
    const caption = document.createElement("button");
    caption.type = "button";
    caption.append(document.createElement("selectedcontent"));
    select.replaceChildren(caption, ...videos.map((job, i) => {
      const created = job.created_at && Number.isFinite(Date.parse(job.created_at)) ? " · " + date(job.created_at) : "";
      const option = new Option(`成片 V${videos.length-i}`, job.id);
      option.dataset.label = option.text;
      option.dataset.created = created;
      return option;
    }));
    select.videoRequests = new Map(videos.map(job => [job.id, job.request]));
    if (videos.some(job => job.id === clip.selected_video))
      select.value = clip.selected_video;
    select.dataset.latest = videos[0].id;
    select.onchange();
  }
  select.syncQuality();
}

function showVideoMetadata(details, request, saved) {
  const metadata = request?.remote_metadata || (saved ? {} : null);
  details.hidden = !metadata;
  if (!metadata) return;

  const {effective_params: params = {}, video = {}, usage = {}} = metadata;
  const withUnit = (value, unit) => value == null ? "" : `${value} ${unit}`;
  const dimensions = ({width, height}) => width && height ? `${width} × ${height}` : "";
  const localTime = value => value && date(value, true);
  const group = (title, rows) => {
    const items = rows.filter(([, value]) => value != null && value !== "");
    if (!items.length) return "";
    return `<div><strong>${title}</strong><dl class="shot-details">${items.map(([name, value]) =>
      `<dt>${esc(name)}</dt><dd${name === "种子" ? " data-seed-value" : ""}>${esc(value)}</dd>`).join("")}</dl></div>`;
  };
  const sources = {explicit:"手动指定", first_reference_image:"首张参考图", first_frame:"首帧",
    source_video_last_frame:"源视频末帧", default_16_9:"默认 16:9", workflow_template:"工作流模板"};
  const audio = Array.isArray(video.audio_tracks) ? video.audio_tracks : [];
  const groups = group("任务信息", [
    ["工作流", metadata.workflow], ["错误码", metadata.error_code],
    ["提交时间", localTime(metadata.submitted_at)], ["完成时间", localTime(metadata.completed_at)],
    ["排队耗时", withUnit(metadata.queue_seconds, "秒")], ["生成耗时", withUnit(metadata.generation_seconds, "秒")],
    ["总耗时", withUnit(metadata.total_seconds, "秒")], ["远端到期时间", localTime(metadata.expires_at)]
  ]) + group("实际生成参数", [
    [params.model ? "实际模型" : "提交模型", params.model ?? request.model ?? (request.mv_record_id && !request.upscale_of ? "h3" : "")],
    ["分辨率", params.resolution ?? request.resolution], ["画面比例", (params.ratio ?? request.ratio) === "adaptive" ? "自适应" : params.ratio ?? request.ratio],
    ["去闪烁", params.deflicker == null ? "" : params.deflicker ? "开启" : "关闭"],
    ["比例来源", sources[params.ratio_source] ?? params.ratio_source], ["画布尺寸", dimensions(params)],
    ["原曲起点", withUnit(params.start, "秒")], ["片段时长", withUnit(params.duration, "秒")],
    ["片尾延长", request.ending_seconds ? withUnit(request.ending_seconds, "秒") : ""],
    ["帧率", withUnit(params.fps, "fps")], ["种子", request.result_seed]
  ]) + group("成片规格", [
    ["画面尺寸", dimensions(video)], ["成片时长", withUnit(video.duration_seconds, "秒")],
    ["平均帧率", withUnit(video.fps, "fps")], ["视频编码", video.codec],
    ["文件大小", video.size_bytes == null ? "" : `${(video.size_bytes / 1048576).toFixed(2)} MiB`],
    ["音轨", Array.isArray(video.audio_tracks) && !audio.length ? "无音轨" : ""],
    ...audio.map((track, i) => [`音轨 ${i + 1}`, [track.codec, withUnit(track.channels, "声道"),
      withUnit(track.sample_rate_hz, "Hz")].filter(Boolean).join(" · ")])
  ]) + group("Token 用量", [
    ["输入", usage.prompt_tokens], ["输出", usage.completion_tokens], ["合计", usage.total_tokens]
  ]);
  details.hidden = !groups;
  const summary = saved
    ? [dimensions(video), withUnit(video.duration_seconds, "秒")]
    : [metadata.error_code, metadata.queue_seconds == null ? "" : `排队 ${metadata.queue_seconds} 秒`];
  if (metadata.total_seconds != null) summary.push(`总耗时 ${metadata.total_seconds} 秒`);
  if (!saved) details.querySelector("summary").textContent = ["本次任务详情", ...summary].filter(Boolean).join(" · ");
  details.querySelector(".mv-metadata-groups").innerHTML = groups;
}

function renderListening(target, text) {
  target.replaceChildren();
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (!value || /^-{3,}$/.test(value)) continue;
    const title = /^#{1,6}\s+/.test(value);
    const node = document.createElement(title ? "h4" : "p");
    node.textContent = value.replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+/, "• ").replace(/\*\*(.+?)\*\*/g,"$1");
    target.append(node);
  }
  const headings = [...target.querySelectorAll("h4")];
  if (headings.length < 2) return;
  const label = document.createElement("label");
  label.textContent = "跳到时间段 ";
  const picker = document.createElement("select");
  picker.add(new Option("选择时间段", ""));
  headings.forEach((heading, i) => picker.add(new Option(heading.textContent, i)));
  picker.onchange = () => {
    if (!picker.value) return;
    const heading = headings[Number(picker.value)];
    heading.tabIndex = -1;
    heading.focus();
    heading.scrollIntoView({block:"center"});
  };
  label.append(picker);
  target.prepend(label);
}
export function displayBoard(board, {tasks, currentOwner, nameBusy, refreshRecords, syncImages}) {
  closeBoardSequence?.();
  get("batch").onclick = () => openBatch(board.record_id, board.number);
  get("calls-link").href = callsHref("mv_record_id", board.record_id);
  get("listening").hidden = !board.music_listening;
  renderListening(get("listening-text"), board.music_listening?.text || "");
  get("output").replaceChildren();
  get("jumps").options.length = 0;
  const path = "/mv/records/" + board.record_id + "/versions/" + board.number;
  const analysisSelect = get("analysis-version");
  get("analysis-options").hidden = !currentOwner();
  const analysisNumbers = board.listening_versions || [];
  analysisSelect.replaceChildren(...analysisNumbers.map(n => new Option("听感 V" + n, n)));
  if (!board.listening_version) analysisSelect.add(new Option("未使用听感", "0"));
  analysisSelect.value = String(board.listening_version || 0);
  renderListening(get("analysis-preview"), board.music_listening?.text || "未使用听感");
  analysisSelect.onchange = async () => {
    const n = analysisSelect.value;
    try {
      const report = n === "0" ? null : await api(path + "/listening/" + n);
      if (analysisSelect.value === n && get("analysis-new").onclick === analyzeHandler)
        renderListening(get("analysis-preview"), report?.text || "未使用听感");
    } catch (error) { notice(error.message, true); }
  };
  const analyze = get("analysis-new");
  const listeningScope = "listening/" + board.number;
  const analyzeHandler = () => action(analyze, async () => {
    const report = await tasks.submit(path + "/listening", {}, tasks.states[listeningScope]?.trace || "");
    if (analyze.onclick !== analyzeHandler || location.hash !== hash || get("analysis-options").hidden) return;
    if (![...analysisSelect.options].some(o => o.value === String(report.version)))
      analysisSelect.add(new Option("听感 V" + report.version, report.version));
    analysisSelect.value = String(report.version);
    renderListening(get("analysis-preview"), report.text);
    notice("听感已保存，可用于生成新版分镜。");
  });
  analyze.onclick = analyzeHandler;
  get("delete-version").onclick = function deleteVersion() {
    const last = get("version").options.length === 1;
    const description = last
      ? `V${board.number} 是最后一个分镜版本。删除后，整条 MV 制作记录、素材和所有成片都将一并删除。确定删除？`
      : `确定删除分镜版本 V${board.number} 及该版本的视频任务和成片？`;
    confirmDelete(last ? "删除最后一个分镜版本及制作记录" : "删除当前分镜版本", description, async () => {
      const result = await api(path + (last ? "?delete_if_last=true" : ""), {method:"DELETE"});
      if (location.hash === hash && get("delete-version").onclick === deleteVersion) {
        if (result.next_version) location.replace(`#mv/${board.record_id}?version=${result.next_version}`);
        else if (currentOwner()) location.replace("#mv");
        else {
          get("result").hidden = true;
          await refreshRecords();
        }
      }
      return {...result, message:`已删除分镜版本 V${board.number}${result.next_version ? "。" : " 及整条制作记录。"}`};
    });
  };
  const cards = [];
  const desk = createWorkspace(board, cards);
  const syncClips = [];
  const framePickers = [];
  const picker = get("jumps");
  picker.disabled = false;
  function updateJumpStatus(index, labelText, state) {
    const option = picker.options[index];
    if (option.dataset.state !== state) option.dataset.state = state;
    const label = `分镜 ${index + 1}/${board.clips.length} · ${labelText} · ${option.dataset.detail}`;
    if (option.text !== label) {
      option.text = label;
      if (option.selected) picker.querySelector("selectedcontent")?.replaceChildren(label);
    }
  }

  const lyrics = board.lyric_ranges;
  get("lyrics").hidden = !Array.isArray(lyrics);
  get("lyrics-text").textContent = lyrics?.map(row => {
    const range = formatClipTime(row.start) + "–" + formatClipTime(row.end);
    return range + (row.timing === "whole_audio" ? "（整段转写）" : "") + "  " + row.text;
  }).join("\n") || "本次未识别到歌词。";
  const hash = location.hash;
  const active = () => cards[0]?.isConnected && location.hash === hash && !get("result").hidden;
  function syncOperations() {
    const version = tasks.states.version;
    const listening = tasks.states[listeningScope];
    const versionBusy = Object.entries(tasks.states).some(([scope, task]) => task.status === "running" &&
      (scope === "version" || scope === listeningScope || scope.startsWith("rewrite/" + board.number + "/")));
    const activeVideo = cards.some(card => card.querySelector("[data-generate]").dataset.active === "true" || card.dataset.upscaling === "true");
    get("delete-version").disabled = versionBusy || activeVideo;
    get("delete").disabled = activeVideo || Object.values(tasks.states).some(task => task.status === "running");
    if (currentOwner()) operationButton(get("generate"), version, "生成新版本分镜", "正在生成新版本分镜…");
    operationButton(analyze, listening, "重新分析听感", "正在分析听感…");
    const report = listening?.result?.version;
    if (report && ![...analysisSelect.options].some(o => o.value === String(report)))
      analysisSelect.add(new Option("听感 V" + report, report));
    const status = get("operation-status");
    const message = [version?.error && "新版分镜：" + version.error, listening?.error && "听感分析：" + listening.error].filter(Boolean).join(" · ");
    if (status.textContent !== message) status.textContent = message;
    const number = version?.result?.number;
    const versions = get("version");
    if (number && !Array.from(versions.options).some(option => option.value === String(number))) {
      const selected = versions.value;
      versions.add(new Option("V" + number, number), 0);
      versions.value = selected;
    }
    for (const picker of framePickers) picker.syncRewriteFeedback();
    tasks.refreshEditor?.();
  }
  syncOperations();
  function renderJobs(jobs) {
    cards.forEach((card, index) => {
      framePickers[index].update(jobs);
      const history = jobs.filter(job => job.request.clip_index === index);
      card.dataset.upscaling = String(history.some(job =>
        (job.upscales || [job.upscale]).some(item => ["queued", "running"].includes(item?.status))));
      renderClipJobs(card, index, board.clips[index], history, updateJumpStatus);
    });
    desk.update();
    syncOperations();
  }
  function showRefreshError(error) {
    const status = cards[0]?.querySelector("[data-clip-status]");
    if (status) {
      status.dataset.state = "error";
      status.setAttribute("role", "status");
      status.textContent = error.message;
    }
  }
  let snapshotRead = 0;
  function applySnapshot(snapshot) {
    if (snapshot.images.some((image, i) => image.url !== board.images[i].url)) syncImages(board.images, snapshot.images);
    board.images = snapshot.images;
    board.image_history = snapshot.image_history;
    snapshot.clips.forEach((updated, index) => syncClips[index]?.(updated));
    tasks.refreshEditor?.();
  }
  const replaceImage = event => {
    openBoardImage(board, path, snapshot => {
      if (!active()) return;
      snapshotRead++;
      applySnapshot(snapshot);
      void refresh();
    }, event.currentTarget);
  };
  get("replace-reference").onclick = get("edit-reference").onclick = replaceImage;
  async function refreshSnapshot(path) {
    if (!active() || (path && path !== "/mv/records/" + board.record_id && !path.startsWith("/mv/records/" + board.record_id + "/"))) return;
    const read = ++snapshotRead;
    const priorName = get("title").textContent;
    const ownerPath = "/mv/records/" + board.record_id;
    try {
      const record = await api(ownerPath + "?version=" + board.number);
      if (!active() || read !== snapshotRead) return;
      if (currentOwner() && !nameBusy() && priorName === get("title").textContent) {
        get("title").textContent = get("name").value = record.name;
        const picker = get("version");
        if (Array.from(picker.options, o => o.value).join() !== record.versions.map(v => v.number).join()) {
          picker.replaceChildren(...record.versions.map(v => new Option("V" + v.number + " · " + date(v.created_at), v.number)));
          picker.value = board.number;
        }
      }
      applySnapshot(record.snapshot);
      void refresh();
    } catch (error) {
      if (!active() || read !== snapshotRead || error.status !== 404) return;
      if (!currentOwner()) { get("result").hidden = true; return; }
      try {
        const latest = await api(ownerPath);
        if (active()) location.replace("#mv/" + board.record_id + "?version=" + latest.number);
      } catch (missing) { if (active() && missing.status === 404) location.hash = "#mv"; }
    }
  }
  const refresh = tasks.watch(board.record_id, path, {
    active, syncOperations, renderJobs, showRefreshError, refreshSnapshot
  });
  board.clips.forEach((clip, index) => {
    const heading = "分镜 " + (index + 1);
    const card = createClipCard(clip, index, heading);
    const files = card.querySelector(".mv-file-actions");
    files.addEventListener("click", event => {
      if (event.target.closest("button,a")) files.hidePopover();
    });
    const preview = card.querySelector("[data-video-preview]");
    const promptToggle = card.querySelector("[data-prompt-disclosure]");
    const tray = document.createElement("section");
    tray.className = "panel mv-shot-tray";
    tray.dataset.clipIndex = index;
    tray.hidden = true;
    tray.innerHTML = `<header><h4 id="mv-tray-title-${index}"></h4><button type="button" class="secondary">收起</button></header>
      <div id="mv-player-${index}" hidden><div class="video-player"><video playsinline preload="none" aria-label="${heading}成片"></video></div></div>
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
    const previewPanel = tray.querySelector("[id^=mv-player-]");
    const promptPanel = tray.querySelector("[id^=mv-read-]");
    const video = previewPanel.querySelector("video");
    const row = Math.floor(index / 2);
    card.style.setProperty("--row-order", row * 4 + index % 2);
    tray.style.setProperty("--row-order", row * 4 + 2 + index % 2);
    const detailToggle = card.querySelector("[data-result-details]");
    const inputsToggle = card.querySelector("[data-inputs]");
    const generate = card.querySelector("[data-generate]");
    const review = card.querySelector(".mv-regenerate-dialog");
    const detailPanel = tray.querySelector(".mv-metadata");
    const inputsPanel = tray.querySelector(".mv-frame-history");
    const sequence = card.querySelector("[data-sequence]");
    const sequencePanel = card.querySelector(".mv-inline-sequence");
    sequence.setAttribute("aria-controls", sequencePanel.id);
    sequence.setAttribute("aria-expanded", "false");
    const recoveryToggle = card.querySelector("[data-recovery-toggle]");
    const recoveryPanel = tray.querySelector("[data-recovery-panel]");
    const panels = [
      [recoveryToggle, recoveryPanel, "中断任务"],
      [preview, previewPanel, "成片预览"], [promptToggle, promptPanel, "完整分镜提示词"],
      [detailToggle, detailPanel, "成片详情"], [inputsToggle, inputsPanel, "生成输入"],
      [sequence, sequencePanel, "连看"]
    ];
    let currentTrigger = null;
    let resumeAfterSequence = false;
    function showPanel(trigger) {
      if (card.inert) return;
      if (currentTrigger === sequence && trigger !== sequence) {
        stopSequence?.();
        stopSequence = null;
        window.removeEventListener("hashchange", closeBoardSequence);
        closeBoardSequence = null;
        if (resumeAfterSequence && video.isConnected && active()) video.play().catch(() => {});
        resumeAfterSequence = false;
      }
      if (currentTrigger === generate && trigger !== generate && review.open) review.close();
      currentTrigger = trigger;
      for (const [control, panel] of panels) {
        if (control === preview) continue;
        panel.hidden = control !== trigger;
        control.setAttribute("aria-expanded", String(control === trigger));
      }
      generate.setAttribute("aria-expanded", String(trigger === generate));
      preview.textContent = trigger === preview ? "收起" : "预览";
      tray.hidden = !trigger || trigger === sequence;
      sequence.setAttribute("aria-pressed", String(trigger === sequence));
      card.querySelector("[data-single-mode]").setAttribute("aria-pressed", String(trigger !== sequence));
      card.toggleAttribute("data-sequencing", trigger === sequence);
      if (!trigger && select.value) select.syncQuality();
      updatePanelTitle();
    }
    for (const [control] of panels) control.onclick = () => showPanel(currentTrigger === control ? null : control);
    function closePanel() {
      const trigger = currentTrigger;
      showPanel(null);
      trigger?.focus({preventScroll:true});
      trigger?.scrollIntoView({block:"nearest"});
    }
    tray.querySelector("header button").onclick = closePanel;
    card.querySelector("[data-single-mode]").onclick = () => {
      if (currentTrigger === sequence) showPanel(null);
    };
    function escapePanel(event) {
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog:modal")) {
        event.preventDefault();
        closePanel();
      }
    }
    tray.addEventListener("keydown", escapePanel);
    sequencePanel.addEventListener("keydown", escapePanel);
    attachTrackControls(video);
    const recovery = recoveryPanel.querySelector("[data-query-recovery]");
    recoveryPanel.querySelector("[data-recovery-retry]").onclick = () => {
      closePanel();
      generate.click();
    };
    function confirmCancel(jobId) {
      confirmDelete("取消视频生成", `取消 V${board.number} 的${heading}任务？如果视频已完成，仍会保存成片。`, async () => {
        await api("/jobs/" + encodeURIComponent(jobId) + "/cancel", {method:"POST"});
        await refresh();
        return {message:"取消操作已登记，请查看分镜状态。"};
      }, "确认取消生成", "返回");
    }
    const cancel = card.querySelector("[data-cancel-running]");
    cancel.onclick = () => confirmCancel(cancel.dataset.job);
    recovery.querySelector("[data-cancel-selected]").onclick = () => confirmCancel(recovery.querySelector("select").value);
    const resume = recovery.querySelector("button");
    resume.onclick = async () => {
      recovery.dataset.busy = "true";
      try {
        const jobId = recovery.querySelector("select").value;
        await action(resume, () => api("/jobs/" + encodeURIComponent(jobId) + "/resume-query", {method:"POST"}));
      } finally {
        delete recovery.dataset.busy;
        await refresh();
      }
    };
    const audition = card.querySelector("[data-audition]");
    audition.onclick = async () => {
      if (!board.song?.url) return notice("此版本缺少原曲", true);
      const dialog = document.createElement("dialog");
      dialog.className = "mv-frame-dialog";
      dialog.innerHTML = '<form method="dialog" class="section-heading"><h3></h3><button class="secondary">关闭</button></form><audio preload="metadata"></audio>';
      dialog.querySelector("h3").textContent = heading + " · 原曲 " + formatClipTime(clip.start) + "–" + formatClipTime(clip.end);
      const player = dialog.querySelector("audio");
      let objectUrl;
      const start = Number(clip.start);
      const end = Number(clip.end);
      attachTrackControls(player, start, end);
      const enableSound = document.createElement("button");
      enableSound.className = "text-button";
      enableSound.textContent = "当前静音 · 开启声音";
      enableSound.hidden = !player.muted;
      enableSound.onclick = () => saveMediaVolume(mediaVolume.level, false);
      player.addEventListener("volumechange", () => enableSound.hidden = !player.muted);
      dialog.append(enableSound);
      const loading = document.createElement("p");
      loading.setAttribute("role", "status");
      loading.textContent = "正在读取原曲…";
      dialog.append(loading);
      player.onloadedmetadata = () => {
        if (start >= player.duration) {
          loading.textContent = "此分镜的起点超出原曲时长。";
          return;
        }
        player.currentTime = start;
        loading.hidden = true;
        player.play().catch(() => {});
      };
      player.onseeking = () => {
        if (player.currentTime < start) player.currentTime = start;
        else if (player.currentTime > end) { player.pause(); player.currentTime = end; }
      };
      player.onplay = () => {
        if (player.currentTime >= end) player.currentTime = start;
      };
      player.onpause = () => { if (player.currentTime > end) player.currentTime = end; };
      player.ontimeupdate = () => {
        if (!player.paused && player.currentTime >= end) {
          player.pause();
          player.currentTime = end;
        }
      };
      player.onerror = () => { loading.hidden = false; loading.textContent = "无法播放此版本的原曲。"; };
      dialog.onclose = () => {
        player.pause();
        dialog.remove();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
      document.body.append(dialog);
      get("audio").pause();
      dialog.showModal();
      try {
        const file = await storedBlob(board.song.url);
        if (!dialog.open) return;
        objectUrl = URL.createObjectURL(file);
        player.src = objectUrl + "#t=" + start + "," + end;
      } catch (error) { loading.textContent = error.message; }
    };
    const sequenceKey = `vr-mv-sequence:${board.record_id}:${board.number}`;
    let stopSequence;
    sequence.onclick = () => {
      if (currentTrigger === sequence) return closePanel();
      if (card.inert) return;
      const histories = cards.map(item => item.querySelector("[data-history]"));
      if (!histories[index].value) return;
      resumeAfterSequence = !video.paused;
      get("output").querySelectorAll("video").forEach(player => player.pause());
      showPanel(sequence);
      const defaults = histories.map((history, i) => i === index ? history.value :
        history.takes?.has(board.clips[i].selected_video) ? board.clips[i].selected_video : history.options[0]?.value);
      stopSequence = showClipSequence(defaults, index, get("title").textContent, histories,
        sequenceKey, sequencePanel);
      closeBoardSequence = () => showPanel(null);
      window.addEventListener("hashchange", closeBoardSequence, {once:true});
    };
    const select = card.querySelector("[data-history]");
    const updateQuality = bindUpscale(card, video, {path:path + "/clips/" + index, refresh, sequenceKey:sequenceKey + ":" + index});
    const copy = card.querySelector("[data-copy]");
    function updatePanelTitle() {
      if (!currentTrigger) return;
      const title = panels.find(([control]) => control === currentTrigger)?.[2] || "再次生成";
      const versioned = [promptToggle, detailToggle, inputsToggle].includes(currentTrigger) && select.value;
      tray.querySelector("h4").textContent = heading + (versioned ? " · 成片 V" + (select.length - select.selectedIndex) : "") + " · " + title;
    }
    const editDefault = promptPanel.querySelector("[data-edit-default]");
    const form = promptPanel.querySelector("[data-default-form]");
    const field = form.querySelector("textarea");
    const feedback = promptPanel.querySelector("[data-default-state]");
    let expectedEdit;
    editDefault.onclick = () => {
      expectedEdit = clip.edit_number || 0;
      field.value = effectivePrompt(clip);
      form.hidden = false;
      editDefault.hidden = true;
      feedback.textContent = "";
      field.focus();
    };
    form.querySelector("[data-dismiss]").onclick = () => {
      form.hidden = true;
      editDefault.hidden = false;
      editDefault.focus();
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (form.inert) return;
      form.inert = true;
      try {
        const updated = await api(path + "/clips/" + index, {method:"PUT",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({expected:expectedEdit,prompt:field.value})});
        syncClips[index](updated);
        feedback.textContent = "已保存本镜默认提示词 R" + (1 + (updated.revisions?.length || 0));
        form.querySelector("[data-dismiss]").onclick();
      } catch (error) { feedback.textContent = error.message; }
      finally { form.inert = false; }
    };
    const displayedPrompt = () => select.value ? select.videoRequests?.get(select.value)?.clip_inputs?.prompt : effectivePrompt(clip);
    const updatePrompt = () => {
      const text = displayedPrompt();
      promptPanel.querySelector("pre").textContent = text ?? "此成片未保存提示词。";
      copy.disabled = !text;
      updatePanelTitle();


    };
    updatePrompt();
    const title = card.querySelector("h3");
    title.id = "mv-shot-title-" + (index + 1);
    const jump = new Option("", index);
    jump.dataset.detail = `${formatClipTime(clip.start)} · ${clip.plan?.entry || "图 #" + clip.picture}`;
    get("jumps").add(jump);
    updateJumpStatus(index, "读取中", "loading");
    copy.onclick = () => copyPrompt(displayedPrompt(), "本段提示词已复制");
    card.querySelector("[data-delete-video]").onclick = () => {
      const jobId = select.value;
      const description = select.selectedOptions[0].text;
      const related = select.takes.get(jobId)?.upscale ? "及其超分记录和文件" : "及其 MP4";
      confirmDelete("删除此成片", `删除 V${board.number} 的${heading}中选中的「${description}」${related}？`, async () => {
        const player = video;
        player.removeAttribute("src");
        player.load();
        try {
          const result = await api(path + "/clips/" + index + "/videos/" + encodeURIComponent(jobId), {method:"DELETE"});
          await refresh();
          return result;
        } catch (error) {
          if (select.value) select.onchange();
          throw error;
        }
      });
    };
    const adopt = card.querySelector("[data-adopt]");
    adopt.onclick = () => action(adopt, async () => {
      const selected = select.value;
      const clear = selected === clip.selected_video;
      try {
        const result = await api(path + "/clips/" + index + "/adopt/" + selected, {method:clear ? "DELETE" : "POST",
          headers:{"X-Previous-Video":clip.selected_video || ""}});
        clip.selected_video = result.selected_video;
      } catch (error) { await tasks.snapshot(); throw error; }
      select.onchange();
      for (const other of cards) {
        const history = other.querySelector("[data-history]");
        if (history !== select && history.value) history.onchange();
      }
    });
    function markSelected() {
      const oldSlots = Object.entries(board.image_history || {}).filter(([slot, history]) => {
        const used = select.takes?.get(select.value)?.request.clip_inputs?.images[slot - 1]?.url;
        const current = clip.image_overrides?.[slot] || board.images[slot - 1];
        return used !== current.url && history.some(image => image.url === used);
      }).map(([slot]) => slot);
      const note = card.querySelector("[data-old-images]");
      note.hidden = !oldSlots.length;
      const text = oldSlots.length ? "使用替换前的图 " + oldSlots.join("、") : "";
      if (note.textContent !== text) note.textContent = text;
      for (const option of select.options) {
        const text = option.dataset.label + (option.value === clip.selected_video ? " · ✓ 已选用" : "") +
          (select.length > 1 ? option.dataset.created : "");
        if (option.text !== text) option.text = text;
      }
      const caption = select.querySelector("selectedcontent");
      const label = select.selectedOptions[0]?.text;
      if (caption && label && caption.textContent !== label) caption.textContent = label;
      const single = card.querySelector("[data-single-version]");
      const chosen = !!select.value && clip.selected_video === select.value;
      adopt.textContent = chosen ? "取消选用" : "选用";
      if (select.value) {
        adopt.textContent += " V" + (select.length - select.selectedIndex);
        adopt.className = chosen ? "secondary" : "primary";
        if (select.length === 1 && single.textContent !== select.options[0].text) single.textContent = select.options[0].text;
        const adopted = card.querySelector(".mv-desk-adopted");
        const selectedIndex = Array.from(select.options).findIndex(option => option.value === clip.selected_video);
        adopted.hidden = select.length < 2;
        adopted.textContent = selectedIndex < 0 ? "未选用 · 默认 V" + select.length : "当前选用 V" + (select.length - selectedIndex);
      }
      adopt.title = chosen ? "取消此镜的默认成片" : "设为本镜默认成片，供相邻分镜优先取帧";
    }
    syncClips[index] = updated => {
      if (updated.edit_number !== clip.edit_number) {
        Object.assign(clip, updated);
        updatePrompt();
      }
      clip.selected_video = updated.selected_video;
      markSelected();
    };
    select.syncQuality = () => {
      markSelected();
      updateQuality();
    };
    select.onchange = () => {
      updatePrompt();
      select.syncQuality();
      if (!select.value) return;
      card.querySelector("[data-video-calls]").href = callsHref("job_id", select.value);
      const history = inputsPanel;
      history.replaceChildren();
      const request = select.videoRequests.get(select.value);
      const detail = detailPanel;
      const seed = request.result_seed ?? request.seed;
      showVideoMetadata(detail, {...request, result_seed:seed}, true);
      detailToggle.hidden = detail.hidden;
      detail.hidden = currentTrigger !== detailToggle;
      inputsToggle.hidden = false;
      if (seed != null && seed !== "") {
        const copy = document.createElement("button");
        copy.className = "icon-button";
        copy.title = "复制种子";
        copy.setAttribute("aria-label", copy.title);
        copy.innerHTML = icon("copy");
        copy.onclick = () => copyPrompt(String(seed), "种子已复制");
        detail.querySelector("[data-seed-value]").append(copy);
      }
      const inputs = request.clip_inputs || {images:[]};
      const provenance = document.createElement("div");
      provenance.innerHTML = "<pre class='h3-prompt'></pre>";
      inputsToggle.textContent = inputs.revision == null ? "生成输入" : "生成输入 R" + inputs.revision;
      provenance.querySelector("pre").textContent = inputs.prompt ?? "此成片未保存提示词。";
      (inputs.images || []).forEach((pic, i) => {
        if (inputs.excluded_images?.includes(i + 1)) return;
        const img = new Image();
        img.src = pic.url;
        img.alt = img.title = "图 " + (i + 1) + " · " + pic.name;
        provenance.append(img);
      });
      history.append(provenance);
      const source = request.first_frame?.job_id;
      if (source && index && board.clips[index-1].selected_video && select.videoRequests &&
          cards[index-1]?.querySelector("[data-history]").videoRequests?.has(source) &&
          board.clips[index-1].selected_video !== source) provenance.append("此成片仍接上一镜先前成片的尾帧。");
      if (request.video_url) provenance.append("已延续上一镜运镜 · ");
      for (const [role,label] of [["first_frame","首帧"],["last_frame","尾帧"]]) {
        if (!request[role]) continue;
        const img = new Image();
        img.src = request[role].url;
        img.alt = img.title = label + " · " + request[role].name;
        provenance.append(label, img);
      }
    };
    framePickers.push(bindClipEditor(card, board, index, {path, refresh, updateJumpStatus, updatePrompt}, tasks));
    cards.push(card);
    get("output").append(card, tray);
    desk.mount(index, card, previewPanel, promptPanel);
  });
  desk.restore();
  refresh();
}
