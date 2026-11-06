// Each generated version belongs to one immutable analysis result.
const rewrite = {
  analysis: null,
  runs: [],
  selected: null,
  renderedStory: null,
  pendingBoard: null,
  refresh: 0,
  selection: 0,
  signature: null,
  submitting: null,
  story: null,
  storyId: "",
  pendingStory: null,
  storyJob: null,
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
  leaveAssetPage();
  saveRewriteDraft();
  rewrite.analysis = analysis;
  rewrite.selection++;
  rewrite.runs = [];
  rewrite.selected = null;
  rewrite.renderedStory = null;
  rewrite.pendingBoard = null;
  rewrite.signature = null;
  rewrite.story = null;
  rewrite.storyId = "";
  rewrite.pendingStory = null;
  rewrite.storyJob = null;
  $("story-content").replaceChildren();
  $("story-select").replaceChildren();
  $("story-select").disabled = true;
  $("rewrite-workspace").hidden = !analysis;
  $("rewrite-unavailable").hidden = !!analysis;
  $("storyboard-result").innerHTML = "";
  $("rewrite-call-details").hidden = true;
  $("rewrite-call-details").open = false;
  $("rewrite-calls").innerHTML = "";
  delete $("rewrite-calls").dataset.signature;
  $("storyboard-select").innerHTML = '<option value="">尚无生成记录</option>';
  delete $("storyboard-select").dataset.options;
  $("storyboard-select").disabled = true;
  $("story-workspace").hidden = true;
  rewriteError("");
  $("rewrite-workspace").classList.remove("has-results");
  if (!analysis) return;
  const params = new URLSearchParams(location.hash.split("?")[1]);
  const sameRound = params.get("round") === state.round?.id;
  rewrite.restoreBoard = sameRound ? params.get("board") : null;
  rewrite.storyId = sameRound ? params.get("story") || "" : "";
  rewrite.tab = sameRound && ["text","assets","boards"].includes(params.get("tab")) ? params.get("tab") : "text";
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
  const storyJob = rewrite.storyJob;
  const writing = storyJob && isActiveJob(storyJob);
  $("generate-story").disabled = !rewrite.analysis || writing || submitting;
  $("generate-storyboard").disabled = !rewrite.story || active || submitting;
  $("rewrite-busy").textContent = storyJob
    ? "最近一次故事改写：" + names[storyJob.status] + (storyJob.error ? " · " + storyJob.error : "")
    : "";

  $("rewrite-form").setAttribute("aria-busy", String(!!writing || submitting));
}


function saveStoryLocation() {
  if (!state.video || state.view !== "detail" || !state.round) return;
  const params = new URLSearchParams({round: state.round.id});
  if (state.detailTab === "calls") params.set("view", "calls");
  if (state.detailTab === "storyboard") {
    params.set("view","stories");
    if (rewrite.storyId) params.set("story",rewrite.storyId);
    params.set("tab",rewrite.tab || "text");
    if (rewrite.tab === "boards" && rewrite.selected) params.set("board", rewrite.selected);
  }
  history.replaceState(null,"","#video/" + state.video.id + "?" + params);
}
function showStoryTab(tab) {
  if (rewrite.tab === "assets" && tab !== "assets") leaveAssetPage();
  rewrite.tab = tab;
  for (const name of ["text","assets","boards"]) {
    $("story-" + name).hidden = name !== tab;
    $("story-" + name + "-tab").setAttribute("aria-pressed", String(name === tab));
  }
  saveStoryLocation();
}
for (const tab of ["text","assets","boards"]) $("story-" + tab + "-tab").onclick = () => showStoryTab(tab);
$("open-assets").onclick = () => showStoryTab("assets");
$("open-boards").onclick = () => showStoryTab("boards");
$("delete-story").onclick = () => {
  const story = rewrite.story;
  if (!story) return;
  confirmDelete("删除故事版本",`删除《${story.result.title}》及其全部资产图、分镜和任务记录？`,async () => {
    const result = await api("/stories/" + story.id,{method:"DELETE"});
    if (rewrite.storyId === story.id) rewrite.storyId = "";
    await refreshStoryboards();
    return result;
  });
};
function renderTasks(box, jobs, label) {
  const unfinished = jobs.filter(j => j.status !== "succeeded");
  const markup = unfinished.map(j => `<p>${esc(label)} · ${date(j.created_at)} · ${esc(names[j.status])} ${esc(j.error || "")}
    ${isActiveJob(j) ? "" : `<button class="secondary" data-retry="${esc(j.id)}">重试</button>`}</p>`).join("");
  if (box.dataset.markup !== markup) {
    box.innerHTML = markup;
    box.dataset.markup = markup;
  }
}
// Track only attempts submitted during this visit. The server owns the full history.
let assetAttempts = new Map();
function leaveAssetPage() {
  if (candidateDialog.open) candidateDialog.close();
  assetAttempts = new Map();
  $("asset-history").open = false;
  $("asset-history-list").querySelectorAll("details[open]").forEach(row => row.open = false);
  $("asset-list").querySelectorAll("[data-failed-attempt]").forEach(row => {
    row.hidden = true;
    row.nextElementSibling.hidden = false;
  });
}
function renderAssetHistory(story, jobs) {
  const box = $("asset-history-list");
  const markup = jobs.map(job => {
    const asset = story.result.assets[job.request.asset_index];
    const summary = `${esc(asset?.name || "未知资产")} · ${date(job.created_at)} · ${esc(names[job.status] || job.status)}`;
    return job.error
      ? `<details data-attempt="${esc(job.id)}"><summary>${summary}</summary><p>${esc(job.error)}</p></details>`
      : `<p>${summary}</p>`;
  }).join("") || '<p class="muted">暂无生图记录</p>';
  if (box.dataset.markup === markup) return;
  const opened = new Set(Array.from(box.querySelectorAll("details[open]"), row => row.dataset.attempt));
  box.innerHTML = markup;
  box.dataset.markup = markup;
  box.querySelectorAll("details").forEach(row => row.open = opened.has(row.dataset.attempt));
}
let assetData;
const candidateDialog = $("candidate-dialog");
let galleryIndex = 0;
let pinnedImage = "";
let originalId = "";
let candidateGridScroll = 0;

function pickButton(image, chosen) {
  return `<button class="secondary" data-pick="${esc(image.id)}" data-index="${galleryIndex}" ${chosen ? "data-deselect" : ""}>${chosen ? "取消选用" : "选用此图"}</button>`;
}
function setCandidateMarkup(element, markup) {
  if (element.dataset.markup === markup) return;
  const focusedId = element.contains(document.activeElement) && document.activeElement.dataset.pick;
  element.innerHTML = markup;
  element.dataset.markup = markup;
  if (focusedId) element.querySelector(`[data-pick="${CSS.escape(focusedId)}"]`)?.focus({preventScroll:true});
}
function renderCandidates() {
  const images = assetData.images.filter(image => image.asset_index === galleryIndex);
  if (!images.length) { candidateDialog.close(); return; }
  const asset = rewrite.story.result.assets[galleryIndex];
  const selected = assetData.selected_images[galleryIndex];
  const ordered = images.map((image,i) => ({image, number:images.length-i}))
    .sort((a,b) => Number(b.image.id === pinnedImage) - Number(a.image.id === pinnedImage));
  const current = ordered.find(item => item.image.id === originalId);
  $("candidate-grid").hidden = !!current;
  $("candidate-original").hidden = !current;
  $("candidate-title").textContent = asset.name + (current ? " · 候选图 " + current.number : " · 候选图（" + images.length + "）");
  if (!current) {
    originalId = "";
    setCandidateMarkup($("candidate-grid"), ordered.map(({image,number}) => {
      const chosen = image.id === selected;
      return `<figure><button class="candidate-tile" data-original="${esc(image.id)}" aria-label="查看候选图 ${number} 原图">
        <img loading="lazy" alt="" src="/api/assets/${esc(image.id)}/image"></button>
        <figcaption><span>候选图 ${number}${chosen ? ' · ✓ 已选用' : ''}</span>${pickButton(image, chosen)}</figcaption></figure>`;
    }).join(""));
    return;
  }
  const {image, number} = current;
  const chosen = image.id === selected;
  const full = $("candidate-image");
  const src = "/api/assets/" + encodeURIComponent(image.id) + "/image";
  if (full.getAttribute("src") !== src) {
    $("candidate-size").textContent = "";
    full.alt = asset.name + " · 候选图 " + number;
    full.src = src;
  }
  $("candidate-back").hidden = images.length < 2;
  const versions = assetData.boards.flatMap((board,n) => board.selected_images?.[galleryIndex] === image.id
    ? ["v" + (board.version_number || assetData.boards.length-n)] : []);
  const inUse = assetData.board_jobs.some(job => isActiveJob(job) && job.request.selected_images?.[galleryIndex] === image.id);
  const reason = versions.length ? `分镜 ${versions.join("、")} 已引用此图，无法删除。` : inUse ? "分镜任务正在使用此图，暂时无法删除。" : "";
  setCandidateMarkup($("candidate-controls"), pickButton(image,chosen) + `<details><summary class="icon-button more-icon" aria-label="候选图操作" title="候选图操作">${icon("more")}</summary>
    <button class="secondary danger" data-delete-image="${esc(image.id)}" data-label="${esc(full.alt)}" ${chosen ? "data-selected" : ""} ${reason ? "disabled" : ""}>删除此图</button>
    ${reason ? `<small class="muted" id="in-use-${esc(image.id)}">${esc(reason)}</small>` : ""}</details>`);
}
function showOriginal(id) {
  originalId = id;
  $("candidate-canvas").classList.remove("actual-size");
  $("candidate-zoom").setAttribute("aria-pressed","false");
  $("candidate-zoom").textContent = "原始大小（100%）";
  renderCandidates();
}
$("candidate-image").onload = event => {
  const image = event.currentTarget;
  $("candidate-size").textContent = image.naturalWidth + " × " + image.naturalHeight;
};
$("candidate-image").onerror = () => { $("candidate-size").textContent = "原图加载失败"; };
$("candidate-zoom").onclick = event => {
  const actual = $("candidate-canvas").classList.toggle("actual-size");
  event.currentTarget.setAttribute("aria-pressed",String(actual));
  event.currentTarget.textContent = actual ? "适应窗口" : "原始大小（100%）";
};
$("candidate-back").onclick = () => {
  const previous = originalId;
  showOriginal("");
  $("candidate-grid").scrollTop = candidateGridScroll;
  $("candidate-grid").querySelector(`[data-original="${CSS.escape(previous)}"]`)?.focus({preventScroll:true});
};
$("candidate-close").onclick = () => candidateDialog.close();
candidateDialog.oncancel = event => {
  if (originalId && !$("candidate-back").hidden) { event.preventDefault(); $("candidate-back").click(); }
};
candidateDialog.onclose = () => {
  $("candidate-image").removeAttribute("src");
  $("asset-list").querySelector(`[data-gallery="${galleryIndex}"]`)?.focus({preventScroll:true});
};
function renderAssets(story, data) {
  assetData = data;
  if (candidateDialog.open) renderCandidates();
  const box = $("asset-list");
  const types = {character:"角色",scene:"场景",prop:"道具"};
  const cards = story.result.assets.map((asset,index) => ({asset,index}));
  const markup = (data.image_configured ? "" : '<p class="muted">生图模型尚未就绪。请检查配置文件中的 [models.image]，配置完成后刷新页面即可生成候选图。</p>') + Object.entries(types).map(([kind,label]) => {
    const group = cards.filter(item => item.asset.kind === kind);
    if (!group.length) return "";
    return `<section class="asset-group"><h3>${label}</h3><div class="asset-cards">` + group.map(({asset,index}) => {
    const images = data.images.filter(image => image.asset_index === index);
    const cover = images.find(image => image.id === data.selected_images[index]) || images[0];
    const jobs = data.asset_jobs.filter(j => j.request.asset_index === index);
    const active = jobs.some(isActiveJob);
    const latest = jobs[0];
    const failed = !active && latest && latest.id === assetAttempts.get(index) && ["failed","interrupted"].includes(latest.status);
    return `<article class="asset-card"><div class="asset-description"><h4>${esc(asset.name)}</h4><p>${esc(asset.design)}</p></div>
      <div class="asset-actions">
      ${failed ? `<div data-failed-attempt><span role="status">候选图生成${names[latest.status]}</span>
        <button class="secondary" data-retry="${esc(latest.id)}" data-asset-index="${index}" ${data.image_configured ? "" : "disabled"}>重试</button>
        <button class="icon-button" data-asset-detail="${esc(latest.id)}" aria-label="查看${esc(asset.name)}的失败详情" title="查看失败详情">${icon("eye")}</button></div>` : ""}
      <button class="secondary" data-asset-index="${index}" ${failed ? "hidden" : ""} ${!data.image_configured || active ? "disabled" : ""}>${active ? "生成中…" : "生成候选图"}</button></div>
      ${cover ? `<button class="candidate-entry" data-gallery="${index}">
        <img src="/api/assets/${esc(cover.id)}/image" loading="lazy" alt="">
        <span>查看候选图（${images.length}）${cover.id === data.selected_images[index] ? '<small>✓ 已选用</small>' : ''}</span>
      </button>` : ""}</article>`;
    }).join("") + "</div></section>";
  }).join("");
  if (box.dataset.markup !== markup) {
    box.innerHTML = markup;
    box.dataset.markup = markup;
  }
}
$("rewrite-workspace").addEventListener("click", event => {
  const entry = event.target.closest("[data-gallery]");
  if (entry) {
    galleryIndex = Number(entry.dataset.gallery);
    pinnedImage = assetData.selected_images[galleryIndex];
    const group = assetData.images.filter(image => image.asset_index === galleryIndex);
    showOriginal(group.length === 1 ? group[0].id : "");
    candidateDialog.showModal();
    $("candidate-grid").scrollTop = 0;
    return;
  }
  const tile = event.target.closest("[data-original]");
  if (tile) {
    candidateGridScroll = $("candidate-grid").scrollTop;
    showOriginal(tile.dataset.original);
    $("candidate-zoom").focus();
    return;
  }
  const detail = event.target.closest("[data-asset-detail]");
  if (detail) {
    $("asset-history").open = true;
    const row = Array.from($("asset-history-list").querySelectorAll("[data-attempt]")).find(item => item.dataset.attempt === detail.dataset.assetDetail);
    if (row) {
      row.open = true;
      row.querySelector("summary").focus();
    } else $("asset-history").querySelector("summary").focus();
    return;
  }
  const b = event.target.closest("[data-pick],[data-asset-index],[data-retry],[data-delete-image]");
  if (!b || b.disabled) return;
  const id = rewrite.storyId;
  if (b.dataset.deleteImage) {
    const selectionNote = b.hasAttribute("data-selected") ? "删除后，这项资产将没有选用图。" : "";
    confirmDelete("删除此图", `删除「${b.dataset.label}」及其生图任务记录？${selectionNote}此操作无法撤销。`, async () => {
      const result = await api("/assets/" + b.dataset.deleteImage, {method: "DELETE"});
      if (rewrite.storyId === id) await refreshStoryboards();
      return result;
    });
    return;
  }
  const visit = assetAttempts;
  const endpoint = b.dataset.retry ? "/jobs/" + b.dataset.retry + "/retry" : b.dataset.pick
    ? `/stories/${id}/assets/${b.dataset.index}/select/${b.dataset.pick}` : `/stories/${id}/assets/${b.dataset.assetIndex}`;
  action(b, async () => {
    const result = b.hasAttribute("data-deselect") ? await api(endpoint, {method: "DELETE"}) : await post(endpoint);
    if (b.hasAttribute("data-asset-index") && result.id) visit.set(Number(b.dataset.assetIndex), result.id);
    if (result.kind === "rewrite" && result.request.story_id === rewrite.storyId) rewrite.pendingBoard = result.id;
    if (result.kind === "story" && result.request.analysis_id === rewrite.analysis?.id) rewrite.pendingStory = result.id;
    await refreshStoryboards();
  });
});
$("story-select").onchange = () => {
  leaveAssetPage();
  rewrite.storyId = $("story-select").value;
  rewrite.pendingStory = null;
  rewrite.story = null;
  $("story-workspace").hidden = true;
  rewrite.selection++;
  updateRewriteButtons();
  action(null,refreshStoryboards);
};
function setOptions(picker, markup, value) {
  if (picker.dataset.options !== markup || !picker.options.length) {
    picker.innerHTML = markup;
    picker.dataset.options = markup;
  }
  picker.value = value;
  picker.disabled = !value;
}
async function refreshStoryboards() {
  const analysis = rewrite.analysis;
  if (!analysis) return;
  const serial = ++rewrite.refresh;
  const current = () => rewrite.analysis?.id === analysis.id && serial === rewrite.refresh;
  const data = await api("/analyses/" + analysis.id + "/stories");
  if (!current()) return;
  rewrite.storyJob = data.jobs[0];
  renderTasks($("story-tasks"),data.jobs,"故事改写");
  const completed = data.stories.find(s => s.origin_job_id === rewrite.pendingStory);
  const story = completed || data.stories.find(s => s.id === rewrite.storyId) || data.stories[0];
  const changed = story?.id !== rewrite.renderedStory;
  if (completed) { rewrite.pendingStory = null; rewrite.tab = "text"; }
  rewrite.storyId = story?.id || "";
  const options = data.stories.map((s,i) => `<option value="${esc(s.id)}">v${s.version_number || data.stories.length-i} · ${esc(s.result.title)} · ${s.target_duration} 秒</option>`);
  setOptions($("story-select"),options.join("") || "<option>尚无故事版本</option>",rewrite.storyId);
  if (changed || !story) $("story-workspace").hidden = true;
  rewrite.story = story;
  updateRewriteButtons();
  if (!story) { $("rewrite-brief").open = true; return; }
  const workspace = await api("/stories/" + story.id + "/workspace");
  if (!current() || rewrite.storyId !== story.id) return;
  if (changed || completed) {
    leaveAssetPage();
    $("rewrite-brief").open = false;
    rewrite.renderedStory = story.id;
    rewrite.selected = rewrite.restoreBoard;
    rewrite.restoreBoard = null;
    rewrite.signature = null;
    const paragraphs = story.result.narrative.trim().split(/\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*/);
    $("story-content").innerHTML = `
      <article class="story-narrative"><h2>${esc(story.result.title)}</h2>
        ${paragraphs.map(text => `<p>${esc(text)}</p>`).join("")}
      </article>
      <aside class="story-notes" aria-label="故事设定">
        <h3>视觉风格</h3><p>${esc(story.result.visual_style)}</p>
        ${story.instruction?.trim() ? `<details><summary>本版改写要求</summary><p>${esc(story.instruction)}</p></details>` : ""}
      </aside>`;
  }
  $("open-assets").textContent = story.result.assets.length ? "查看资产" : "制作资产";
  $("open-boards").textContent = workspace.boards.length ? "查看分镜" : "规划分镜";
  renderAssets(story,workspace);
  renderAssetHistory(story, workspace.asset_jobs);
  renderTasks($("board-tasks"),workspace.board_jobs,"分镜生成");
  rewrite.runs = workspace.board_jobs;
  rewrite.boards = workspace.boards;
  updateRewriteButtons();
  const finished = workspace.boards.find(b => b.job_id === rewrite.pendingBoard);
  if (finished) rewrite.pendingBoard = null;
  const board = finished || workspace.boards.find(b => b.id === rewrite.selected) || workspace.boards[0];
  setOptions($("storyboard-select"),workspace.boards.map((b,i) => `<option value="${esc(b.id)}">v${b.version_number || workspace.boards.length-i} · ${esc(b.title)} · ${date(b.created_at)}</option>`).join("") || "<option>尚无分镜版本</option>",board?.id || "");
  $("story-workspace").hidden = false;
  showStoryTab(rewrite.tab || "text");
  await showBoard(board);
}
$("storyboard-select").onchange = () => action(null,() => showBoard(rewrite.boards.find(b => b.id === $("storyboard-select").value)));
async function showBoard(board) {
  const seq = ++rewrite.selection;
  const story = rewrite.story;
  rewrite.selected = board?.id;
  saveStoryLocation();
  rewrite.callJob = board?.job_id;
  $("rewrite-call-details").hidden = !board;
  if (!board) {
    rewrite.signature = null;
    $("storyboard-result").innerHTML = empty("尚无分镜版本","根据当前故事生成第一版分镜。");
    return;
  }
  if (rewrite.signature === board.id) return;
  $("storyboard-result").replaceChildren();
  const record = await api("/records/" + board.id);
  if (seq !== rewrite.selection || rewrite.storyId !== story.id) return;
  if (record.parent_id !== story.id) throw Error("分镜与当前故事不匹配");
  renderStoryboard(record,story);
  rewrite.signature = board.id;
  if ($("rewrite-call-details").open) await refreshRewriteCalls();
}

function renderStoryboard(record, story) {
  const r = record.result,
    prompts = record.h3_prompts;
  function renderShots(clip, start) {
    return clip.shots.map((shot, j) =>
      '<article class="timeline-shot"><h4>镜头 ' + (j + 1) + '</h4><p class="muted">全片 ' + stamp(start + shot.start) + '–' + stamp(start + shot.end) + (start ? ' · 本段 ' + stamp(shot.start) + '–' + stamp(shot.end) : '') + ' · 原片 ' + stamp(shot.source_start) + '–' + stamp(shot.source_end) + '</p><p class="preserve-text" lang="en">' + esc(shot.description) + '</p>' + (shot.asset_indices || []).map(index => {
      const asset = story.result.assets[index], imageId = record.selected_images?.[index];
      return imageId ? `<a href="/api/assets/${esc(imageId)}/image" target="_blank" rel="noopener">${esc(asset.name)}参考图</a> ` : `<span class="muted">${esc(asset.name)}</span> `;
    }).join("") + '</article>'
    ).join('');
  }
  let elapsed = 0;
  $("storyboard-result").innerHTML =
    `<section class="panel storyboard-summary"><div class="section-heading"><div><div class="eyebrow">MINIMAX H3 · ENGLISH</div><h2>${esc(r.title)}</h2></div><button id="copy-all-prompts" class="${prompts.length === 1 ? "icon-button" : "secondary"}" aria-label="复制${prompts.length === 1 ? "提示词" : "全部提示词"}" title="复制${prompts.length === 1 ? "提示词" : "全部提示词"}">${icon("copy")}${prompts.length === 1 ? "" : "复制全部"}</button></div><p class="summary">${esc(r.summary)}</p><div class="analysis-stats"><span>${r.clips.length} 段独立提示词</span><span>共 ${r.target_duration} 秒</span></div><details><summary>查看本次改写要求与场景描述</summary><h3>改写要求</h3><p class="preserve-text">${esc(story.instruction || "")}</p><h3>角色与场景</h3><p class="preserve-text" lang="en">${esc(r.continuity)}</p></details><p id="copy-status" class="muted" role="status" aria-live="polite"></p></section>` +
    r.clips
      .map((clip, i) => {
        const start = elapsed;
        elapsed += clip.duration;
        return `<article class="panel prompt-card"><div class="section-heading"><div><span class="eyebrow">PROMPT ${String(i + 1).padStart(2, "0")}</span><h3>片段 ${i + 1} · ${clip.duration.toFixed(2)} 秒</h3><p class="muted">目标时间 ${stamp(start)}–${stamp(elapsed)} · ${clip.shots.length} 个镜头</p></div><button ${prompts.length === 1 ? "hidden" : ""} class="icon-button" data-copy-prompt="${i}" aria-label="复制片段 ${i + 1}" title="复制片段 ${i + 1}">${icon("copy")}</button></div><details class="prompt-text" ${prompts.length === 1 ? "open" : ""}><summary>英文提示词</summary><pre class="h3-prompt" lang="en">${esc(prompts[i])}</pre></details><details><summary>镜头与来源时间</summary>${renderShots(clip, start)}</details></article>`;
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
  if (!analysis || $("generate-story").disabled) return;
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
    const job = await post("/stories", {
      analysis_id: analysis.id,
      instruction,
      target_duration: Number(duration),
    });
    if (rewrite.analysis?.id === analysis.id) {
      rewrite.pendingStory = job.id;
      await refreshStoryboards();
    }
  } catch (e) {
    if (rewrite.analysis?.id === analysis.id) rewriteError(e.message);
    else notice(e.message, true);
  } finally {
    rewrite.submitting = null;
    updateRewriteButtons();
  }
};
$("generate-storyboard").onclick = async () => {
  const story = rewrite.story;
  if (!story || $("generate-storyboard").disabled) return;
  rewrite.submitting = story.parent_id;
  updateRewriteButtons();
  try {
    const job = await post("/stories/" + story.id + "/storyboards");
    if (rewrite.storyId === story.id) {
      rewrite.pendingBoard = job.id;
      await refreshStoryboards();
    }
  } catch (e) {
    notice(e.message, true);
  } finally {
    rewrite.submitting = null;
    updateRewriteButtons();
  }
};
async function refreshRewriteCalls() {
  const id = rewrite.callJob;
  if (!id) return;
  const data = await api("/calls?job_id=" + id + "&page_size=100");
  if (rewrite.callJob === id) renderCalls($("rewrite-calls"), data);
}
$("rewrite-call-details").ontoggle = () => {
  if ($("rewrite-call-details").open) action(null, refreshRewriteCalls);
};
init();
