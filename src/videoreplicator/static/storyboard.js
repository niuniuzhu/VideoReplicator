// Each generated version belongs to one immutable analysis result.
const rewrite = {
  analysis: null,
  runs: [],
  selected: null,
  record: null,
  version: 0,
  refresh: 0,
  selection: 0,
  signature: null,
  submitting: null,
};
function rewriteError(message) {
  $("rewrite-error").textContent = message;
  $("rewrite-error").hidden = !message;
}
function saveRewriteDraft() {
  if (!rewrite.analysis) return;
  try {
    sessionStorage.setItem(
      "vr-brief-" + rewrite.analysis.id,
      JSON.stringify({
        instruction: $("rewrite-instruction").value,
        duration: $("rewrite-duration").value,
      }),
    );
  } catch {}
}
$("rewrite-instruction").oninput = saveRewriteDraft;
$("rewrite-duration").oninput = (event) => {
  const input = event.target;
  if (input.value !== "" && !/^[1-9][0-9]*$/.test(input.value))
    input.value = input.dataset.valid || "";
  input.dataset.valid = input.value;
  saveRewriteDraft();
};
function setRewriteAnalysis(analysis) {
  if ((analysis?.id || null) === (rewrite.analysis?.id || null)) return;
  saveRewriteDraft();
  rewrite.analysis = analysis;
  rewrite.version++;
  rewrite.selection++;
  rewrite.runs = [];
  rewrite.selected = null;
  rewrite.record = null;
  rewrite.signature = null;
  $("rewrite-workspace").hidden = !analysis;
  $("rewrite-unavailable").hidden = !!analysis;
  $("storyboard-result").innerHTML = "";
  $("storyboard-status").textContent = "";
  $("rewrite-call-details").hidden = true;
  $("rewrite-call-details").open = false;
  $("rewrite-calls").innerHTML = "";
  delete $("rewrite-calls").dataset.signature;
  $("storyboard-select").innerHTML = '<option value="">尚无生成记录</option>';
  delete $("storyboard-select").dataset.options;
  $("storyboard-select").disabled = true;
  $("retry-storyboard").hidden = true;
  rewriteError("");
  $("rewrite-workspace").classList.remove("has-results");
  if (!analysis) return;
  let draft = {};
  try {
    draft = JSON.parse(
      sessionStorage.getItem("vr-brief-" + analysis.id) || "{}",
    );
  } catch {}
  $("rewrite-instruction").value = draft.instruction || "";
  $("rewrite-duration").value = /^[1-9][0-9]*$/.test(draft.duration || "")
    ? draft.duration
    : String(Math.max(1, Math.round(analysis.result.duration)));
  $("rewrite-duration").dataset.valid = $("rewrite-duration").value;
  const round = state.rounds.find((r) => r.id === state.round?.id);
  $("rewrite-source").textContent =
    `来源：第 ${round?.round_number || "—"} 轮分析 · ${analysis.result.shots.length} 个镜头 · ${analysis.result.duration.toFixed(2)} 秒`;
  $("rewrite-duration-hint").textContent =
    `请输入正整数。默认 ${Math.max(1, Math.round(analysis.result.duration))} 秒，每段最多 ${state.clipSeconds || 15} 秒。`;
  updateRewriteButtons();
  action(null, refreshStoryboards);
}
function updateRewriteButtons() {
  const active = rewrite.runs.some((r) => isActiveJob(r));
  const submitting = rewrite.submitting === rewrite.analysis?.id;
  $("generate-storyboard").disabled = !rewrite.analysis || active || submitting;
  $("generate-storyboard").textContent = submitting
    ? "正在提交…"
    : active
      ? "正在生成…"
      : "生成分镜提示词";
  $("rewrite-busy").textContent = active
    ? "本轮已有生成任务。可以离开页面，稍后回来查看结果。"
    : "";
  $("retry-storyboard").disabled = active || submitting;
  $("rewrite-form").setAttribute("aria-busy", String(active || submitting));
}
async function refreshStoryboards(preferred) {
  const analysis = rewrite.analysis;
  if (!analysis) return;
  const version = rewrite.version,
    serial = ++rewrite.refresh;
  const runs = await api("/analyses/" + analysis.id + "/storyboards");
  if (version !== rewrite.version || serial !== rewrite.refresh) return;
  rewrite.runs = runs;
  $("rewrite-workspace").classList.toggle("has-results", runs.length > 0);
  updateRewriteButtons();
  const options = runs.length
    ? runs
        .map(
          (r, i) =>
            `<option value="${esc(r.id)}">生成 ${runs.length - i} · ${date(r.created_at)} · ${names[r.status]}</option>`,
        )
        .join("")
    : '<option value="">尚无生成记录</option>';
  if ($("storyboard-select").dataset.options !== options) {
    $("storyboard-select").innerHTML = options;
    $("storyboard-select").dataset.options = options;
  }
  $("storyboard-select").disabled = !runs.length;
  const selected =
    runs.find((r) => r.id === (preferred || rewrite.selected)) || runs[0];
  $("storyboard-select").value = selected?.id || "";
  await showStoryboard(selected);
}
$("storyboard-select").onchange = () =>
  action(null, () =>
    showStoryboard(
      rewrite.runs.find((r) => r.id === $("storyboard-select").value),
    ),
  );
async function showStoryboard(job) {
  rewrite.selected = job?.id || null;
  if (!job) {
    $("storyboard-result").innerHTML = empty(
      "还没有分镜提示词",
      "可直接按原剧本生成，或填写改写要求，生成独立的 MiniMax H3 英文提示词。",
    );
    return;
  }
  const signature = job.id + job.updated_at;
  if (signature === rewrite.signature) return;
  const selection = ++rewrite.selection,
    version = rewrite.version;
  rewrite.signature = signature;
  rewrite.record = null;
  $("storyboard-status").innerHTML =
    `${badge(job.status)}<p>${esc(job.progress || "等待生成")}</p>${job.error ? '<p class="error">' + esc(job.error) + "</p>" : ""}`;
  $("retry-storyboard").hidden = !["failed", "interrupted"].includes(
    job.status,
  );
  $("storyboard-result").innerHTML =
    job.status === "succeeded"
      ? empty("正在读取生成结果", "请稍候…")
      : empty(
          ["failed", "interrupted"].includes(job.status)
            ? "本次生成未完成"
            : "正在准备分镜提示词",
          ["failed", "interrupted"].includes(job.status)
            ? "若完整分镜已保存，重试会复用分镜，仅重新计算分组；可调整配置中的片段上限后重试。修改要求后提交会重新调用模型。"
            : "结果会自动保存，完成后显示在这里。",
        );
  $("rewrite-call-details").hidden = false;
  if ($("rewrite-call-details").open) action(null, refreshRewriteCalls);
  if (job.status !== "succeeded") return;
  try {
    const record = await api("/records/" + job.result_id);
    if (version !== rewrite.version || selection !== rewrite.selection) return;
    if (record.parent_id !== rewrite.analysis.id)
      throw new Error("生成结果与当前分析轮次不一致。");
    rewrite.record = record;
    renderStoryboard(record, job);
  } catch (e) {
    if (version === rewrite.version && selection === rewrite.selection) {
      rewrite.signature = null;
      $("storyboard-result").innerHTML = empty("结果读取失败", e.message);
    }
  }
}
function renderStoryboard(record, job) {
  const r = record.result,
    prompts = record.h3_prompts;
  let offset = 0;
  const timeline = r.clips.map((clip, i) => {
    const start = offset;
    offset += clip.duration;
    return '<div class="timeline-clip"><h3>片段 ' + (i + 1) + '</h3>' + clip.shots.map((shot, j) =>
      '<article class="timeline-shot"><h4>镜头 ' + (j + 1) + '</h4><p class="muted">全片 ' + stamp(start + shot.start) + '–' + stamp(start + shot.end) + ' · 本段 ' + stamp(shot.start) + '–' + stamp(shot.end) + ' · 原片 ' + stamp(shot.source_start) + '–' + stamp(shot.source_end) + '</p><p class="preserve-text" lang="en">' + esc(shot.description) + '</p></article>'
    ).join('') + '</div>';
  }).join('');
  let elapsed = 0;
  $("storyboard-result").innerHTML =
    `<section class="panel storyboard-summary"><div class="section-heading"><div><div class="eyebrow">MINIMAX H3 · ENGLISH</div><h2>${esc(r.title)}</h2></div><button id="copy-all-prompts" class="secondary">${icon("copy")}复制全部</button></div><p class="summary">${esc(r.summary)}</p><div class="analysis-stats"><span>${r.clips.length} 段独立提示词</span><span>共 ${r.target_duration} 秒</span></div><p class="muted">${esc(r.audio_note)}</p><details><summary>查看本次改写要求与场景描述</summary><h3>改写要求</h3><p class="preserve-text">${esc(record.instruction || job.request.instruction)}</p><h3>角色与场景</h3><p class="preserve-text" lang="en">${esc(r.continuity)}</p></details><p id="copy-status" class="muted" role="status" aria-live="polite"></p></section>` +
    `<section class="panel storyboard-timeline"><details><summary>完整分镜与来源时间</summary>${timeline}</details></section>` +
    r.clips
      .map((clip, i) => {
        const start = elapsed;
        elapsed += clip.duration;
        return `<article class="panel prompt-card"><div class="section-heading"><div><span class="eyebrow">PROMPT ${String(i + 1).padStart(2, "0")}</span><h3>片段 ${i + 1} · ${clip.duration.toFixed(2)} 秒</h3><p class="muted">目标时间 ${stamp(start)}–${stamp(elapsed)} · ${clip.shots.length} 个镜头</p></div><button class="secondary" data-copy-prompt="${i}" aria-label="复制片段 ${i + 1}">${icon("copy")}复制</button></div><details class="prompt-text"><summary>展开完整英文提示词</summary><pre class="h3-prompt" lang="en">${esc(prompts[i])}</pre></details></article>`;
      })
      .join("");
  $("copy-all-prompts").onclick = () =>
    copyPrompt(prompts.join("\n\n---\n\n"), "已复制全部提示词。");
  delegateClicks($("storyboard-result"), {
    "[data-copy-prompt]": (b) =>
      copyPrompt(
        prompts[Number(b.dataset.copyPrompt)],
        `已复制片段 ${Number(b.dataset.copyPrompt) + 1}。`,
      ),
  });
}
async function copyPrompt(text, message) {
  const button = document.activeElement;
  try {
    await navigator.clipboard.writeText(text);
    if ($("copy-status")) $("copy-status").textContent = message;
    if (button?.tagName === "BUTTON") {
      const original = button.innerHTML;
      button.textContent = "已复制";
      setTimeout(() => {
        if (button.isConnected) button.innerHTML = original;
      }, 1800);
    }
  } catch {
    $("copy-text").value = text;
    $("copy-dialog").showModal();
    $("copy-text").focus();
    $("copy-text").select();
  }
}
$("close-copy").onclick = () => $("copy-dialog").close();
$("rewrite-form").onsubmit = async (event) => {
  event.preventDefault();
  const analysis = rewrite.analysis;
  if (!analysis || $("generate-storyboard").disabled) return;
  const instruction = $("rewrite-instruction").value.trim(),
    duration = $("rewrite-duration").value;
  if (
    !/^[1-9][0-9]*$/.test(duration) ||
    !Number.isSafeInteger(Number(duration)) ||
    Number(duration) > state.maxDuration
  ) {
    rewriteError(
      "目标总时长必须为大于 0 且不超过 " + state.maxDuration + " 的整数。",
    );
    return;
  }
  rewriteError("");
  saveRewriteDraft();
  rewrite.submitting = analysis.id;
  updateRewriteButtons();
  try {
    const job = await post("/storyboards", {
      analysis_id: analysis.id,
      instruction,
      target_duration: Number(duration),
    });
    if (rewrite.analysis?.id === analysis.id) await refreshStoryboards(job.id);
  } catch (e) {
    if (rewrite.analysis?.id === analysis.id) rewriteError(e.message);
    else notice(e.message, true);
  } finally {
    rewrite.submitting = null;
    updateRewriteButtons();
  }
};
$("retry-storyboard").onclick = async () => {
  const analysis = rewrite.analysis,
    jobId = rewrite.selected;
  if (!analysis || !jobId) return;
  rewrite.submitting = analysis.id;
  updateRewriteButtons();
  rewriteError("");
  try {
    const job = await post("/jobs/" + jobId + "/retry");
    if (rewrite.analysis?.id === analysis.id) await refreshStoryboards(job.id);
  } catch (e) {
    if (rewrite.analysis?.id === analysis.id) rewriteError(e.message);
  } finally {
    rewrite.submitting = null;
    updateRewriteButtons();
  }
};
async function refreshRewriteCalls() {
  const id = rewrite.selected;
  if (!id) return;
  const data = await api("/calls?job_id=" + id + "&page_size=100");
  if (rewrite.selected === id) renderCalls($("rewrite-calls"), data);
}
$("rewrite-call-details").ontoggle = () => {
  if ($("rewrite-call-details").open) action(null, refreshRewriteCalls);
};
init();
