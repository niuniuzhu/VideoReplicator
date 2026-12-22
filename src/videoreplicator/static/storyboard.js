import {$, delegateClicks, esc} from "./ui.js";
import {AssetLibrary} from "./catalog.js";
import {api, post} from "./http.js";
import {action, callsHref, confirmDelete, copyPrompt, date, detailTab, empty, icon, isActiveJob, jobLogRow, names, notice, renderCalls, stamp, state, story, syncVideoSteps} from "./app.js";
import {showClipSequence, showVideoPreview} from "./media-player.js";
import {assetQuality, renderAssetCards, renderAssetHistory, renderSceneGroup, viewImages, viewKey, viewName} from "./assets.js";
import {closeCandidateEdit, openCandidateEdit, resetCandidateEdit, syncCandidateEdit} from "./candidate-edit.js";
// Each generated version belongs to one immutable analysis result.
export const rewrite = {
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
export function rewriteError(message) {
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
export function setRewriteAnalysis(analysis) {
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
  $("story-history").open = false;
  $("story-history").hidden = true;
  $("story-loading").textContent = "正在读取故事版本…";
  $("story-loading").classList.remove("is-error");
  $("story-loading").hidden = !analysis;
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
  // A disabled button says why.
  $("generate-storyboard-reason").textContent = !rewrite.story ? "先在上方生成或选择一版故事，才能生成分镜方案。"
    : active ? "分镜方案正在生成，完成后可以再生成一版。" : "";
  $("rewrite-busy").textContent = writing || (storyJob && storyJob.id === rewrite.pendingStory)
    ? "本次故事改写：" + names[storyJob.status] + (storyJob.error ? " · " + storyJob.error : "")
    : "";

  $("rewrite-form").setAttribute("aria-busy", String(!!writing || submitting));
  if (typeof syncVideoSteps === "function") syncVideoSteps();
}


// The address of a view of this video: the analysis (result), its calls, or a story step.
export function videoLocation(tab = state.detailTab, storyTab = rewrite.tab) {
  if (!state.video) return "";
  const params = new URLSearchParams(state.round ? {round: state.round.id} : {});
  if (tab === "calls") params.set("view", "calls");
  if (tab === "storyboard") {
    params.set("view","stories");
    if (rewrite.storyId) params.set("story",rewrite.storyId);
    params.set("tab",storyTab || "text");
    if (storyTab === "boards" && rewrite.selected) params.set("board", rewrite.selected);
  }
  return "#video/" + state.video.id + (params.size ? "?" + params : "");
}
// In-page changes (a story or board picked) update the address in place.
export function saveStoryLocation() {
  if (state.view !== "detail") return;
  const nextHash = videoLocation();
  if (nextHash && location.hash !== nextHash) history.replaceState(null, "", nextHash);
}
// Moving between steps adds a history entry, so Back returns to the previous step.
export function openVideoView(tab, storyTab) {
  const nextHash = videoLocation(tab, storyTab || rewrite.tab);
  if (nextHash && location.hash !== nextHash) history.pushState(null, "", nextHash);
  if (tab !== state.detailTab) detailTab(tab);
  if (tab === "storyboard" && storyTab) showStoryTab(storyTab);
}
export function showStoryTab(tab, fromPoll = false) {
  if (!fromPoll && tab !== "text") $("rewrite-brief").open = false;
  if (rewrite.tab === "assets" && tab !== "assets") leaveAssetPage();
  rewrite.tab = tab;
  for (const name of ["text","assets","boards"]) {
    $("story-" + name).hidden = name !== tab;
  }
  saveStoryLocation();
  if (typeof syncVideoSteps === "function") syncVideoSteps();
}
$("open-assets").onclick = () => openVideoView("storyboard", "assets");
$("open-boards").onclick = () => openVideoView("storyboard", "boards");
$("delete-story").onclick = () => {
  const story = rewrite.story;
  if (!story) return;
  confirmDelete("删除故事版本",`删除《${story.result.title}》及其全部资产图、分镜和任务记录？此操作不可撤销。`,async () => {
    const result = await api("/stories/" + story.id,{method:"DELETE"});
    if (rewrite.storyId === story.id) rewrite.storyId = "";
    await refreshStoryboards();
    return result;
  });
};
function renderTasks(box, jobs, label) {
  const markup = jobs.map(job => {
    const retry = ["failed", "interrupted"].includes(job.status)
      ? `<button class="secondary" data-retry="${esc(job.id)}">重试</button>` : "";
    return jobLogRow(job, label, retry);
  }).join("");
  if (box.dataset.markup !== markup) {
    box.innerHTML = markup;
    box.dataset.markup = markup;
  }
}
// Track only attempts submitted during this visit. The server owns the full history.
let assetAttempts = new Map();
export function leaveAssetPage() {
  if (candidateDialog.open) candidateDialog.close();
  if (sceneDialog.open) sceneDialog.close();
  assetAttempts = new Map();
  $("asset-history").open = false;
  $("asset-history-list").querySelectorAll("details[open]").forEach(row => row.open = false);
  $("asset-list").querySelectorAll("[data-failed-attempt]").forEach(row => {
    row.hidden = true;
    row.nextElementSibling.hidden = false;
  });
}
export let assetData;
export const candidateDialog = $("candidate-dialog");
const sceneDialog = $("scene-dialog");
function renderSceneViewer() {
  const index = Number(sceneDialog.dataset.index);
  const groups = assetData.scene_groups.filter(group => group.asset_index === index);
  if (!groups.length) { sceneDialog.close(); return; }
  const jobs = assetData.asset_jobs.filter(job => job.request.asset_index === index);
  const disabled = !assetData.image_configured || jobs.some(isActiveJob) ? "disabled" : "";
  const count = Math.max(1, ...groups.map(group => Math.max(group.view_count || 0, group.images.length)));
  const picker = $("scene-view");
  const view = Math.min(Number(picker.value), count - 1);
  setOptions(picker, Array.from({length:count}, (_,i) => `<option value="${i}">${viewName(i)}</option>`).join(""), String(view));
  picker.parentElement.hidden = count === 1;
  $("scene-title").textContent = rewrite.story.result.assets[index].name + " · 候选组";
  setCandidateMarkup($("scene-groups"), groups.map((group,i) =>
    renderSceneGroup(group,groups.length-i,groups,jobs,assetData,disabled,view)).join(""));
}
$("scene-view").onchange = renderSceneViewer;
$("scene-close").onclick = () => sceneDialog.close();
export let galleryIndex = 0;
let galleryView = 0;
export let galleryGroup = "";
// Another module cannot assign an imported binding: the candidate editor sets the group through this.
export function setGalleryGroup(group) { galleryGroup = group; }
let pinnedImages = {};
let gallerySequence = [];
export let originalId = "";
let candidateGridScroll = 0;

function pickButton(image, chosen) {
  return `<button class="secondary" aria-pressed="${chosen}" data-pick="${esc(image.id)}" data-index="${galleryIndex}" ${chosen ? "data-deselect" : ""}>${chosen ? "取消选用" : "选用此图"}</button>`;
}
function setCandidateMarkup(element, markup) {
  if (element.dataset.markup === markup) return;
  const focusedId = element.contains(document.activeElement) && document.activeElement.dataset.pick;
  element.innerHTML = markup;
  element.dataset.markup = markup;
  if (focusedId) element.querySelector(`[data-pick="${CSS.escape(focusedId)}"]`)?.focus({preventScroll:true});
}
export function renderCandidates() {
  if (syncCandidateEdit()) return;
  const images = viewImages(assetData, galleryIndex, galleryView);
  if (!images.length) { candidateDialog.close(); return; }
  const asset = rewrite.story.result.assets[galleryIndex];
  const key = viewKey(galleryIndex, galleryView);
  const selected = assetData.selected_images[key];
  const isPinned = image => image.id === pinnedImages[viewKey(galleryIndex, image.view_index || 0)];
  const groups = (assetData.scene_groups || []).filter(g => g.asset_index === galleryIndex);
  const group = groups.find(g => g.id === galleryGroup);
  if (galleryGroup && !group) { candidateDialog.close(); return; }
  gallerySequence = group ? group.images.map(id => assetData.images.find(im => im.id === id)).filter(Boolean)
    : assetData.images.filter(image => image.asset_index === galleryIndex)
    .sort((a,b) => (a.view_index || 0) - (b.view_index || 0) || Number(isPinned(b)) - Number(isPinned(a)));
  const numbers = new Map(images.map((image,i) => [image.id, images.length-i]));
  const ordered = gallerySequence.filter(image => numbers.has(image.id)).map(image => ({image, number:numbers.get(image.id)}));
  const current = ordered.find(item => item.image.id === originalId);
  $("candidate-grid").hidden = !!current;
  $("candidate-original").hidden = !current;
  $("candidate-title").textContent = asset.name + (asset.kind === "scene" ? " · " + viewName(galleryView) : "") + (current ? " · 候选图 " + current.number : " · 候选图（" + images.length + "）");
  if (group) $("candidate-title").textContent = asset.name + " · 候选组 " + (groups.length - groups.indexOf(group)) + " · " + viewName(galleryView);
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
  const position = gallerySequence.indexOf(image);
  $("candidate-navigation").hidden = gallerySequence.length < 2;
  $("candidate-prev").disabled = position === 0;
  $("candidate-next").disabled = position === gallerySequence.length - 1;
  $("candidate-position").textContent = (position + 1) + " / " + gallerySequence.length;
  const chosen = image.id === selected;
  const full = $("candidate-image");
  const src = "/api/assets/" + encodeURIComponent(image.id) + "/image";
  if (full.getAttribute("src") !== src) {
    $("candidate-size").textContent = "";
    full.alt = $("candidate-title").textContent;
    full.src = src;
  }
  $("candidate-back").hidden = !!group || images.length < 2;
  const active = assetData.asset_jobs.some(j => j.request.asset_index === galleryIndex && isActiveJob(j));
  const editButton = `<button class="secondary" data-edit-candidate ${active || !assetData.image_configured ? "disabled" : ""}>编辑此图</button>`;
  const origin = image.edited_from ? `<p class="muted edit-origin">编辑版本 · ${esc(image.edit_instruction)}</p>` : "";
  if (group) {
    const label = galleryView < group.view_count-1 ? "从此视角起重做为新组" : "重做此视角为新组";
    const view = assetData.scene_views[galleryIndex]?.[galleryView] || "";
    setCandidateMarkup($("candidate-controls"), `${origin}<span class="muted">${esc(view)}</span>${editButton}
      <button class="secondary" data-asset-index="${galleryIndex}" data-group="${esc(group.id)}" data-view="${galleryView}" ${active || !assetData.image_configured ? "disabled" : ""}>${label}</button>`);
    return;
  }
  const versions = assetData.boards.flatMap((board,n) => board.selected_images?.[key] === image.id
    ? ["v" + (board.version_number || assetData.boards.length-n)] : []);
  const inUse = [...assetData.board_jobs, ...assetData.asset_jobs].some(job => isActiveJob(job) && job.request.selected_images?.[key] === image.id);
  const reason = versions.length ? `分镜 ${versions.join("、")} 已引用此图，无法删除。` : inUse ? "生成任务正在使用此图，暂时无法删除。" : "";
  setCandidateMarkup($("candidate-controls"), origin + pickButton(image,chosen) + editButton + `<details><summary class="icon-button more-icon" aria-label="候选图操作" title="候选图操作">${icon("more")}</summary>
    <button class="icon-button danger" data-delete-image="${esc(image.id)}" data-label="${esc(full.alt)}" aria-label="删除此图" title="删除此图" ${chosen ? "data-selected" : ""} ${reason ? "disabled" : ""}>${icon("trash")}</button>
    ${reason ? `<small class="muted" id="in-use-${esc(image.id)}">${esc(reason)}</small>` : ""}</details>`);
}
export function showOriginal(id) {
  originalId = id;
  $("candidate-canvas").classList.remove("actual-size");
  $("candidate-zoom").setAttribute("aria-pressed","false");
  $("candidate-zoom").textContent = "原始大小（100%）";
  renderCandidates();
}
const candidateCanvas = $("candidate-canvas");
function stepCandidate(direction) {
  if (!candidateDialog.open || !originalId) return;
  const position = gallerySequence.findIndex(image => image.id === originalId);
  const target = gallerySequence[position + direction];
  if (position < 0 || !target) return;
  galleryView = target.view_index || 0;
  originalId = target.id;
  renderCandidates();
  candidateCanvas.scrollTo(0, 0);
  candidateCanvas.focus({preventScroll:true});
}
$("candidate-prev").onclick = () => stepCandidate(-1);
$("candidate-next").onclick = () => stepCandidate(1);
candidateDialog.addEventListener("keydown", event => {
  if (!$("candidate-editor").hidden || !originalId || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  stepCandidate(event.key === "ArrowLeft" ? -1 : 1);
});
let swipeStart = null;
candidateCanvas.onpointerdown = event => {
  if (!event.isPrimary || candidateCanvas.classList.contains("actual-size")) { swipeStart = null; return; }
  if (event.button !== 0 || event.target !== $("candidate-image") || gallerySequence.length < 2) return;
  swipeStart = {x:event.clientX, y:event.clientY, pointer:event.pointerId, image:originalId};
  candidateCanvas.setPointerCapture(event.pointerId);
};
candidateCanvas.onlostpointercapture = candidateCanvas.onpointercancel = () => { swipeStart = null; };
candidateCanvas.onpointerup = event => {
  const start = swipeStart;
  swipeStart = null;
  if (!start || start.pointer !== event.pointerId || start.image !== originalId) return;
  const dx = event.clientX - start.x, dy = event.clientY - start.y;
  if (Math.abs(dx) >= 45 && Math.abs(dx) > 1.5 * Math.abs(dy)) stepCandidate(dx < 0 ? 1 : -1);
};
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
  if (!$("candidate-editor").hidden) { event.preventDefault(); closeCandidateEdit(); return; }
  if (originalId && !$("candidate-back").hidden) { event.preventDefault(); $("candidate-back").click(); }
};
candidateDialog.onclose = () => {
  // A queued close event may arrive after the user reopens the viewer.
  if (candidateDialog.open) return;
  resetCandidateEdit();
  $("candidate-image").removeAttribute("src");
  const group = galleryGroup ? `[data-group="${CSS.escape(galleryGroup)}"]` : "";
  const opener = sceneDialog.open ? sceneDialog.querySelector(`[data-gallery]${group}`)
    : $("asset-list").querySelector(`[data-gallery="${galleryIndex}"][data-view="${galleryView}"]`);
  opener?.focus({preventScroll:true});
};
function submitWorkspaceRequest(button, endpoint) {
  const visit = assetAttempts;
  action(button, async () => {
    const result = button.hasAttribute("data-deselect") ? await api(endpoint, {method: "DELETE"}) : await post(endpoint);
    if (button.hasAttribute("data-asset-index") && result.id) visit.set(Number(button.dataset.assetIndex), result.id);
    if (result.kind === "rewrite" && result.request.story_id === rewrite.storyId) rewrite.pendingBoard = result.id;
    if (result.kind === "story" && result.request.analysis_id === rewrite.analysis?.id) rewrite.pendingStory = result.id;
    await refreshStoryboards();
  });
}

delegateClicks($("rewrite-workspace"), {
  "[data-library-index]": entry=>{
    const index=Number(entry.dataset.libraryIndex), id=rewrite.storyId;
    const count=Math.max(1,assetData.scene_views?.[index]?.length||1);
    void AssetLibrary.pick("为故事资产选择图片"+(count>1?" · 按视角顺序选择 "+count+" 张":""),async items=>{
      if(items.length!==count)throw Error("请选择 "+count+" 张图片");
      await api("/catalog/stories/"+id+"/"+index,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(items.map(a=>a.id))});
      await refreshStoryboards();
    },count > 1 ? assetData.scene_views[index] : 1);
  },
  "[data-edit-candidate]": openCandidateEdit,
  "[data-scene-groups]": entry => {
    sceneDialog.dataset.index = entry.dataset.sceneGroups;
    $("scene-view").value = "0";
    sceneDialog.showModal();
    renderSceneViewer();
    $("scene-groups").scrollTop = 0;
  },
  "[data-gallery]": (entry) => {
    galleryIndex = Number(entry.dataset.gallery);
    galleryView = Number(entry.dataset.view);
    galleryGroup = entry.dataset.group || "";
    pinnedImages = {...assetData.selected_images};
    const group = viewImages(assetData, galleryIndex, galleryView);
    const scene = assetData.scene_groups?.find(g => g.id === galleryGroup);
    showOriginal(scene ? scene.images[galleryView] : group.length === 1 ? group[0].id : "");
    candidateDialog.showModal();
    $("candidate-grid").scrollTop = 0;
  },
  "[data-original]": (tile) => {
    candidateGridScroll = $("candidate-grid").scrollTop;
    showOriginal(tile.dataset.original);
    $("candidate-zoom").focus();
  },
  "[data-asset-detail]": (detail) => {
    $("asset-history").open = true;
    const row = Array.from($("asset-history-list").querySelectorAll("[data-attempt]")).find(item => item.dataset.attempt === detail.dataset.assetDetail);
    if (row) {
      row.open = true;
      row.querySelector("summary").focus();
    } else $("asset-history").querySelector("summary").focus();
  },
  "[data-delete-image]": (b) => {
    const id = rewrite.storyId;
    const selectionNote = b.hasAttribute("data-selected") ? "删除后将取消此图的选用。" : "";
    confirmDelete("删除此图", `删除「${b.dataset.label}」及其生图任务记录？${selectionNote}此操作不可撤销。`, async () => {
      const result = await api("/assets/" + b.dataset.deleteImage, {method: "DELETE"});
      if (rewrite.storyId === id) await refreshStoryboards();
      return result;
    });
  },
  "[data-retry]": (b) => submitWorkspaceRequest(b, "/jobs/" + b.dataset.retry + "/retry"),
  "[data-pick-group]": b => submitWorkspaceRequest(b, `/stories/${rewrite.storyId}/assets/${b.dataset.index}/groups/${b.dataset.pickGroup}/select`),
  "[data-delete-group]": b => {
    const id = rewrite.storyId;
    confirmDelete("删除候选组", "删除这组场景图？其他候选组复用的图片会保留。此操作不可撤销。", async () => {
      const result = await api("/scene-groups/" + b.dataset.deleteGroup, {method:"DELETE"});
      if (rewrite.storyId === id) await refreshStoryboards();
      return result;
    });
  },
  "[data-pick]": (b) => submitWorkspaceRequest(b, `/stories/${rewrite.storyId}/assets/${b.dataset.index}/select/${b.dataset.pick}`),
  "[data-asset-index]": (b) => {
    const query = new URLSearchParams();
    if (b.hasAttribute("data-view")) {
      query.set("view", b.dataset.view);
      query.set("source_group", b.dataset.group);
    }
    if (assetQuality.value) query.set("quality", assetQuality.value);
    submitWorkspaceRequest(b, `/stories/${rewrite.storyId}/assets/${b.dataset.assetIndex}` + (query.size ? "?" + query : ""));
  },
});
$("story-select").onchange = () => {
  leaveAssetPage();
  rewrite.storyId = $("story-select").value;
  rewrite.pendingStory = null;
  $("story-loading").textContent = "正在读取故事版本…";
  $("story-loading").classList.remove("is-error");
  $("story-loading").hidden = false;
  rewrite.story = null;
  $("story-workspace").hidden = true;
  rewrite.selection++;
  updateRewriteButtons();
  action(null,refreshStoryboards);
};
function focusReadingControl(control) {
  control.focus({preventScroll:true});
  control.scrollIntoView({block:"center"});
}
$("return-story-version").onclick = () => focusReadingControl($("story-select"));
function setOptions(picker, markup, value) {
  if (picker.dataset.options !== markup || !picker.options.length) {
    picker.innerHTML = markup;
    picker.dataset.options = markup;
  }
  // With nothing to choose the placeholder shows, not a blank box.
  if (value) picker.value = value; else picker.selectedIndex = 0;
  picker.disabled = !value;
}
export async function refreshStoryboards(fromPoll = false) {
  const analysis = rewrite.analysis;
  if (!analysis) return;
  const serial = ++rewrite.refresh;
  const current = () => rewrite.analysis?.id === analysis.id && serial === rewrite.refresh;
  const readVersion = async path => {
    try {
      return await api(path);
    } catch (error) {
      if (current() && $("story-workspace").hidden) {
        $("story-loading").classList.add("is-error");
        $("story-loading").hidden = false;
        $("story-loading").textContent = "无法读取故事版本，正在等待重试。" + error.message;
      }
      throw error;
    }
  };
  const data = await readVersion("/analyses/" + analysis.id + "/stories");
  if (!current()) return;
  rewrite.storyJob = data.jobs[0];
  renderTasks($("story-tasks"),data.jobs,"故事改写");
  $("story-history").hidden = !data.jobs.length;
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
  if (!story) { $("story-loading").hidden = true; $("rewrite-brief").open = true; return; }
  const workspace = await readVersion("/stories/" + story.id + "/workspace");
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
  const hasChosenAssets = (workspace.chosen || []).some(Boolean);
  $("open-assets").className = !hasChosenAssets && !workspace.boards.length ? "primary" : "secondary";
  $("open-boards").className = hasChosenAssets && !workspace.boards.length ? "primary" : "secondary";
  $("generate-storyboard").className = workspace.boards.length ? "secondary" : "primary";
  assetData = workspace;
  if (sceneDialog.open) renderSceneViewer();
  if (candidateDialog.open) renderCandidates();
  renderAssetCards(story, workspace, assetAttempts);
  renderAssetHistory(story, workspace.asset_jobs);
  renderTasks($("board-tasks"),workspace.board_jobs.filter(job => job.status !== "succeeded"),"分镜生成");
  rewrite.runs = workspace.board_jobs;
  rewrite.boards = workspace.boards;
  updateRewriteButtons();
  const finished = workspace.boards.find(b => b.job_id === rewrite.pendingBoard);
  if (finished) rewrite.pendingBoard = null;
  const board = finished || workspace.boards.find(b => b.id === rewrite.selected) || workspace.boards[0];
  setOptions($("storyboard-select"),workspace.boards.map((b,i) => `<option value="${esc(b.id)}">v${b.version_number || workspace.boards.length-i} · ${esc(b.title)} · ${date(b.created_at)}</option>`).join("") || "<option>尚无分镜版本</option>",board?.id || "");
  $("story-loading").hidden = true;
  $("story-workspace").hidden = false;
  showStoryTab(rewrite.tab || "text", fromPoll);
  await showBoard(board);
}
$("storyboard-select").onchange = () => action(null,() => showBoard(rewrite.boards.find(b => b.id === $("storyboard-select").value)));
let loadingBoard;
async function showBoard(board) {
  const seq = ++rewrite.selection;
  const story = rewrite.story;
  rewrite.selected = board?.id;
  syncVideoSteps();
  saveStoryLocation();
  rewrite.callJob = board?.job_id;
  $("rewrite-calls-link").hidden = !rewrite.callJob;
  if (rewrite.callJob) $("rewrite-calls-link").href = callsHref("job_id", rewrite.callJob);
  $("rewrite-call-details").hidden = !board;
  if (!board) {
    loadingBoard = null;
    rewrite.signature = null;
    $("storyboard-result").innerHTML = empty("尚无分镜版本","根据当前故事生成第一版分镜。");
    return;
  }
  if (rewrite.signature === board.id) {
    renderVideoJobs(board.id);
    return;
  }
  rewrite.signature = null;
  if (loadingBoard?.id !== board.id) {
    loadingBoard = {id:board.id, request:api("/records/" + board.id)};
    $("storyboard-result").innerHTML = '<p role="status" class="state-message">正在读取分镜版本…</p>';
  }
  let record;
  try {
    record = await loadingBoard.request;
  } catch (error) {
    if (seq !== rewrite.selection || rewrite.storyId !== story.id) return;
    $("storyboard-result").innerHTML = '<p role="status" class="state-message is-error">无法读取分镜版本，正在等待重试。' + esc(error.message) + '</p>';
    return;
  } finally {
    if (seq === rewrite.selection) loadingBoard = null;
  }
  if (seq !== rewrite.selection || rewrite.storyId !== story.id) return;
  if (record.parent_id !== story.id) throw Error("分镜与当前故事不匹配");
  renderStoryboard(record,story);
  renderVideoJobs(board.id);
  rewrite.signature = board.id;
  if ($("rewrite-call-details").open) await refreshRewriteCalls();
}

const submittingClips = new Set();

function renderVideoJobs(boardId) {
  const jobs = (assetData.video_jobs || []).filter(job => job.request.storyboard_id === boardId);
  for (const button of $("storyboard-result").querySelectorAll("[data-generate-video]")) {
    const index = Number(button.dataset.generateVideo);
    const history = jobs.filter(job => job.request.clip_index === index);
    const latest = history[0];
    const resume = latest?.request.remote_id && !latest.request.remote_failed && ["failed", "interrupted"].includes(latest.status);
    button.dataset.resume = resume ? latest.id : "";
    const pending = submittingClips.has(boardId + "/" + index);
    const active = history.find(isActiveJob);
    const saved = history.find(job => job.status === "succeeded");
    const card = button.closest(".prompt-card");
    button.disabled = pending || !!active;
    button.textContent = pending ? "正在提交…" : active ? "生成中…" : resume ? "继续获取视频" : latest ? "重新生成视频" : "生成视频";
    button.className = saved ? "secondary" : "primary";
    const link = card.querySelector("[data-video-download]");
    const preview = card.querySelector("[data-video-preview]");
    preview.hidden = !saved;
    card.querySelector("[data-sequence]").hidden = !saved;
    preview.dataset.videoPreview = saved?.id || "";
    link.hidden = !saved;
    if (saved) link.href = "/api/jobs/" + encodeURIComponent(saved.id) + "/video";
    const status = card.querySelector("[data-video-status]");
    const summary = active ? (active.progress || names[active.status]) : latest?.status === "succeeded" ? "已生成" : latest ? "最近一次生成" + names[latest.status] : "";
    if (status.textContent !== summary) status.textContent = summary;
    const list = card.querySelector("[data-video-history]");
    list.parentElement.hidden = !history.length;
    list.previousElementSibling.textContent = `视频生成记录（${history.length}）`;
    const markup = history.map(job => {
      const actions = job.status === "succeeded"
        ? `<button class="icon-button" data-video-preview="${esc(job.id)}" aria-label="预览视频" title="预览视频">${icon("play")}</button>
           <a class="secondary" href="/api/jobs/${encodeURIComponent(job.id)}/video" download>下载 MP4</a>` : "";
      return jobLogRow(job, job.progress || names[job.status] || job.status, actions);
    }).join("");
    if (list.dataset.markup !== markup) {
      list.innerHTML = markup;
      list.dataset.markup = markup;
    }
  }
}

async function submitClipVideo(button, boardId) {
  const index = button.dataset.generateVideo;
  const key = boardId + "/" + index;
  if (submittingClips.has(key)) return;
  submittingClips.add(key);
  renderVideoJobs(boardId);
  try {
    await post(button.dataset.resume ? "/jobs/" + button.dataset.resume + "/retry"
      : `/storyboards/${boardId}/clips/${index}/videos`);
    await refreshStoryboards();
  } catch (error) {
    notice(error.message, true, {label: "重试", run: () => button.isConnected && submitClipVideo(button, boardId)});
  } finally {
    submittingClips.delete(key);
    if (rewrite.selected === boardId) renderVideoJobs(boardId);
  }
}

function renderStoryboard(record, story) {
  const r = record.result,
    prompts = record.h3_prompts;
  function renderShots(clip, start) {
    return clip.shots.map((shot, j) =>
      '<article class="timeline-shot"><h4>镜头 ' + (j + 1) + '</h4><p class="muted">全片 ' + stamp(start + shot.start) + '–' + stamp(start + shot.end) + (start ? ' · 本段 ' + stamp(shot.start) + '–' + stamp(shot.end) : '') + ' · 原片 ' + stamp(shot.source_start) + '–' + stamp(shot.source_end) + '</p><p class="preserve-text">' + esc(shot.description) + '</p>' + (shot.asset_indices || []).map(index => {
      const asset = story.result.assets[index];
      const keys = (shot.scene_view_keys || []).filter(key => key.split(":")[0] === String(index));
      if (keys.length) return keys.map(key => `<a href="/api/assets/${esc(record.selected_images[key])}/image" target="_blank" rel="noopener">${esc(asset.name)} · ${viewName(Number(key.split(":")[1] || 0))}</a> `).join("");
      const imageId = record.selected_images?.[index];
      return imageId ? `<a href="/api/assets/${esc(imageId)}/image" target="_blank" rel="noopener">${esc(asset.name)}参考图</a> ` : `<span class="muted">${esc(asset.name)}</span> `;
    }).join("") + '</article>'
    ).join('');
  }
  const clipPicker = r.clips.length > 1 ? `<label class="clip-picker">跳到片段<select id="clip-jump"><option value="">选择片段</option>${r.clips.map((clip, i) => `<option value="${i}">片段 ${i + 1} · ${clip.duration} 秒</option>`).join("")}</select></label>` : "";
  let elapsed = 0;
  $("storyboard-result").innerHTML =
    `<section class="panel storyboard-summary"><div class="section-heading"><div><h2>${esc(r.title)}</h2></div>${prompts.length > 1 ? `<button id="copy-all-prompts" class="icon-button" aria-label="复制全部提示词" title="复制全部提示词">${icon("copy")}</button>` : ""}</div><p class="summary">${esc(r.summary)}</p><div class="analysis-stats"><span>${r.clips.length} 段独立提示词</span><span>共 ${r.target_duration} 秒</span></div><details><summary>查看本次改写要求与场景描述</summary><h3>改写要求</h3><p class="preserve-text">${esc(story.instruction || "")}</p><h3>角色与场景</h3><p class="preserve-text">${esc(r.continuity)}</p></details>${clipPicker}</section>` +
    r.clips
      .map((clip, i) => {
        const start = elapsed;
        elapsed += clip.duration;
        const references = Object.keys(record.selected_images || {}).length;
        const output = Math.max(4, Math.ceil(clip.duration));
        return `<article class="panel prompt-card">
          <h3 id="board-clip-${i}" tabindex="-1">片段 ${i + 1}</h3>
          <p class="clip-meta muted">目标时间 ${stamp(start)}–${stamp(elapsed)} · ${clip.shots.length} 个镜头 · ${references ? references + " 张参考图" : "纯文本生成"}${output !== clip.duration ? " · 输出 " + output + " 秒" : ""}</p>
          <div class="clip-actions">
            <span class="muted" role="status" data-video-status></span>
            <button class="icon-button" data-video-preview aria-label="预览视频" title="预览视频" hidden>${icon("play")}</button>
            <button class="secondary" data-sequence="${i}" hidden>连看</button>
            <a class="secondary" data-video-download download hidden>下载 MP4</a>
            <button class="${i === 0 ? "primary" : "secondary"}" data-generate-video="${i}">生成视频</button>
          </div>
          <details><summary>镜头与来源时间（${clip.shots.length}）</summary>${renderShots(clip, start)}</details>
          <div class="clip-prompt">
            <details class="prompt-text"><summary>分镜提示词</summary><pre class="h3-prompt">${esc(prompts[i])}</pre></details>
            <button class="icon-button" data-copy-prompt="${i}" aria-label="复制片段 ${i + 1} 的提示词" title="复制提示词">${icon("copy")}</button>
          </div>
          <details class="clip-history" hidden><summary>视频生成记录</summary><ol class="job-log" data-video-history></ol></details>
        </article>`;
      })
      .join("");
  const result = $("storyboard-result");
  result.insertAdjacentHTML("beforeend", `<div class="story-board-foot"><a class="secondary" href="/api/storyboards/${esc(record.id)}/export?format=markdown" download>导出 Markdown</a><a class="secondary" href="/api/storyboards/${esc(record.id)}/export?format=json" download>导出 JSON</a><button type="button" class="secondary" data-return-version>返回分镜版本</button></div>`);
  if ($("clip-jump")) $("clip-jump").onchange = event => {
    if (event.target.value) focusReadingControl($("board-clip-" + event.target.value));
    event.target.value = "";
  };
  delegateClicks(result, {
    "[data-return-version]": () => focusReadingControl($("storyboard-select")),
    "[data-sequence]": b => showClipSequence(
      Array.from($("storyboard-result").querySelectorAll(".clip-actions [data-video-preview]"), item => item.dataset.videoPreview),
      Number(b.dataset.sequence), r.title),
    "[data-video-preview]": b => showVideoPreview(
      b.closest(".prompt-card").querySelector("h3").textContent + " · 视频预览",
      "/api/jobs/" + encodeURIComponent(b.dataset.videoPreview) + "/video?preview=true"),
    "[data-generate-video]": b => submitClipVideo(b, record.id),
    "#copy-all-prompts": () => copyPrompt(prompts.join("\n\n---\n\n"), "已复制全部提示词。"),
    "[data-copy-prompt]": (b) =>
      copyPrompt(
        prompts[Number(b.dataset.copyPrompt)],
        `已复制片段 ${Number(b.dataset.copyPrompt) + 1}。`,
      ),
  });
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
export async function refreshRewriteCalls() {
  const id = rewrite.callJob;
  if (!id) return;
  const data = await api("/calls?job_id=" + id + "&page_size=100");
  if (rewrite.callJob === id) renderCalls($("rewrite-calls"), data);
}
$("rewrite-call-details").ontoggle = () => {
  if ($("rewrite-call-details").open) action(null, refreshRewriteCalls);
};

// What the library core (app.js) calls on the video detail; assetData is read when asked.
Object.defineProperties(story, Object.getOwnPropertyDescriptors({
  get assetData() { return assetData; },
  rewrite, leaveAssetPage, openVideoView, refreshRewriteCalls, refreshStoryboards, saveStoryLocation,
  setRewriteAnalysis, showStoryTab, videoLocation,
}));
