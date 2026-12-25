import {shotNumber} from "./ui.js";
import {api} from "./http.js";
import {action, confirmDelete, date, source} from "./app.js";
import {effectivePrompt} from "./mv-editor.js";
import {showVideoMetadata} from "./mv-clip-takes.js";

function renderGenerationStatus(card, clip, index, latest, pending, videos) {
  const cancel = card.querySelector("[data-cancel-running]");
  cancel.hidden = !(pending && (latest.request.remote_id || latest.status === "queued") && !latest.cancel_state && latest.progress !== "正在下载 MP4");
  cancel.dataset.job = latest?.id || "";
  const cancelling = pending && latest.cancel_state;
  card.dataset.hasVideo = String(videos.length > 0);
  const generateClip = card.querySelector("[data-generate]");
  generateClip.dataset.active = String(pending);
  generateClip.disabled = pending || card.dataset.submitting === "true";
  const isRegen = !pending && latest?.status !== "failed" && videos.length > 0;
  generateClip.className = isRegen ? "mv-regenerate-cta" : "primary";
  const label = pending ? (latest.status === "queued" ? "排队中…" : "正在生成…") :
    latest?.status === "failed" ? "重试生成…" : videos.length ? "再次生成" : "生成视频";
  if (isRegen) {
    generateClip.innerHTML = `<svg aria-hidden="true"><use href="#i-refresh"/></svg><span>${label}</span>`;
  } else {
    generateClip.textContent = label;
  }
  const status = card.querySelector("[data-clip-status]");
  const submitting = card.dataset.submitting === "true";
  status.dataset.state = submitting ? "running" : latest?.status || "idle";
  const meta = latest?.request.remote_metadata || {};
  const queued = pending && (latest.status === "queued" || meta.remote_status === "queued" || latest.progress === "远端排队中");
  const preview = card.querySelector(".mv-pending-preview");
  preview.hidden = !pending || videos.length > 0;
  if (!preview.hidden) {
    const inputs = latest.request.clip_inputs;
    const text = preview.querySelector("p");
    const prompt = inputs?.prompt || latest.request.prompt_override || effectivePrompt(clip);
    if (text.textContent !== prompt) text.textContent = prompt;
    const image = preview.querySelector("img");
    const source = inputs?.images?.[clip.picture-1]?.url || card.querySelector("[data-stage-image], .mv-desk-excerpt img")?.getAttribute("src");
    image.hidden = !source || (inputs?.excluded_images || []).includes(clip.picture);
    if (!image.hidden && image.getAttribute("src") !== source) image.src = source;
  }
  const formatElapsed = value => {
    if (!Number.isFinite(value) || value < 0) return "";
    const total = Math.round(value);
    if (total < 60) return `已用 ${total}s`;
    const mins = Math.floor(total / 60), secs = total % 60;
    return `已用 ${mins}m${String(secs).padStart(2, "0")}s`;
  };
  const stage = pending && !cancelling && !latest.request.retry_delay ? meta.stage : null;
  const stageLabel = {preparing:"准备模型与输入", sampling:"采样中", decoding:"解码与帧处理",
    deflickering:"去闪烁中", encoding:"正在编码"}[stage];
  const percent = stageLabel && Number.isFinite(meta.progress_percent) && meta.progress_percent >= 0 && meta.progress_percent <= 100
    ? Math.round(meta.progress_percent) + "%" : "";
  status.dataset.percent = percent;
  status.dataset.queued = String(queued);
  const steps = Number.isInteger(meta.current_step) && Number.isInteger(meta.total_steps) && meta.total_steps > 0
    ? `${meta.current_step}/${meta.total_steps} 步` : "";
  const blocks = !steps && Number.isInteger(meta.processed_blocks) && Number.isInteger(meta.total_blocks) && meta.total_blocks > 0
    ? `${meta.processed_blocks}/${meta.total_blocks} 块` : "";
  const nodes = !steps && !blocks && Number.isInteger(meta.nodes_completed) && Number.isInteger(meta.nodes_total) && meta.nodes_total > 0
    ? `${meta.nodes_completed}/${meta.nodes_total} 节点` : "";
  const elapsed = pending && !cancelling && !latest.request.retry_delay ? formatElapsed(meta.elapsed_seconds) : "";
  const phase = stageLabel
    ? [stageLabel, steps || blocks || nodes, percent, elapsed].filter(Boolean).join(" · ")
    : (queued && !latest.request.retry_delay && Number.isInteger(meta.queue_ahead)
      ? [meta.queue_ahead === 0 ? "排队中 · 下一位" : "排队中 · 前方 " + meta.queue_ahead + " 个任务", elapsed].filter(Boolean).join(" · ")
      : "");
  status.textContent = submitting ? "正在提交…" : cancelling ? "正在确认取消" : latest?.status === "cancelled" ? "已取消" : latest?.can_resume_query ? "状态查询中断" : latest?.error || (pending
    ? phase || latest.progress || (latest.status === "queued" ? "排队中" : "生成中")
    : latest?.status === "succeeded"
      ? ""
      : latest?.status === "failed" ? "生成失败 · 可重新生成"
        : latest?.status === "interrupted" ? "已中断 · 可重新生成" : "");
  if (pending || latest?.error) status.setAttribute("role", "status");
  else status.removeAttribute("role");
}

function bindRecovery(card, tray, board, index, {refresh, panels, openGeneration}) {
  const heading = "镜 " + shotNumber(index);
  const recoveryToggle = card.querySelector("[data-recovery-toggle]");
  const taskDetails = card.querySelector("[data-task-details]");
  const recoveryPanel = tray.querySelector("[data-recovery-panel]");
  const recovery = recoveryPanel.querySelector("[data-query-recovery]");
  const choices = recovery.querySelector("select");
  const cancelSelected = recovery.querySelector("[data-cancel-selected]");
  recoveryPanel.querySelector("[data-recovery-retry]").onclick = () => {
    panels.close();
    openGeneration();
  };
  function confirmCancel(jobId) {
    confirmDelete("取消视频生成", `取消${heading}正在进行的生成？如果视频已经生成完，仍会保存为成片。`, async () => {
      await api("/jobs/" + encodeURIComponent(jobId) + "/cancel", {method:"POST"});
      await refresh();
      return {message:"取消操作已登记，请查看镜头状态。"};
    }, "确认取消生成", "返回");
  }
  const cancel = card.querySelector("[data-cancel-running]");
  cancel.onclick = () => confirmCancel(cancel.dataset.job);
  cancelSelected.onclick = () => confirmCancel(choices.value);
  const resume = recovery.querySelector("button");
  resume.onclick = async () => {
    recovery.dataset.busy = "true";
    try {
      const jobId = choices.value;
      await action(resume, () => api("/jobs/" + encodeURIComponent(jobId) + "/resume-query", {method:"POST"}));
    } finally {
      delete recovery.dataset.busy;
      await refresh();
    }
  };
  const taskToggle = card.querySelector("[data-task-toggle]");
  taskToggle.onclick = () => {
    taskDetails.open = !taskDetails.open;
    taskToggle.setAttribute("aria-expanded", String(taskDetails.open));
  };
  let resumable = [];
  function updateCancel() {
    cancelSelected.hidden = !resumable.some(job => job.id === choices.value && !job.cancel_state);
  }
  choices.onchange = updateCancel;
  return function updateRecovery(history, latest, pending) {
    const status = card.querySelector("[data-clip-status]");
    const submitting = card.dataset.submitting === "true";
    showVideoMetadata(taskDetails, latest?.status === "succeeded" ? null : latest?.request, false);
    taskToggle.hidden = taskDetails.hidden || latest?.status === "interrupted" || Boolean(latest?.can_resume_query);
    taskToggle.setAttribute("aria-expanded", String(taskDetails.open));
    resumable = history.filter(job => job.can_resume_query);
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
    updateCancel();
    cancelSelected.disabled = pending;
    resume.disabled = pending || recovery.dataset.busy === "true";
  };
}

export function bindClipJobs(card, tray, board, index, options) {
  const updateRecovery = bindRecovery(card, tray, board, index, options);
  return function renderJobs(history) {
    const running = history.find(job => ["queued", "running"].includes(job.status));
    const latest = running || history[0];
    const videos = history.filter(job => job.status === "succeeded");
    card.dataset.upscaling = String(history.some(job =>
      (job.upscales || [job.upscale]).some(item => ["queued", "running"].includes(item?.status))));
    renderGenerationStatus(card, board.clips[index], index, latest, !!running, videos);
    updateRecovery(history, latest, !!running);
    options.takes.updateHistory(videos, latest);
  };
}
