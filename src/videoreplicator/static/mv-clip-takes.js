import {esc, shotNumber} from "./ui.js";
import {api} from "./http.js";
import {action, callsHref, confirmDelete, copyPrompt, date, icon, notice, source} from "./app.js";
import {bindUpscale} from "./mv-upscale.js";

export function showVideoMetadata(details, request, saved) {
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
  const stageNames = {queued:"远端排队中", preparing:"准备模型与输入", sampling:"采样中",
    decoding:"解码与帧处理", deflickering:"去闪烁中", encoding:"正在编码"};
  const node = metadata.current_node && typeof metadata.current_node === "object" ? metadata.current_node : null;
  const nodeText = node ? [
    node.class_type || "",
    node.id ? "#" + node.id : "",
    Number.isFinite(node.value) && Number.isFinite(node.max) && node.max > 0 ? `${node.value}/${node.max}` : ""
  ].filter(Boolean).join(" · ") : "";
  const liveGroup = !saved ? group("实时执行状态", [
    ["当前阶段", stageNames[metadata.stage] ?? metadata.stage],
    ["排队位置", Number.isInteger(metadata.queue_ahead) ? (metadata.queue_ahead === 0 ? "下一位" : `前方 ${metadata.queue_ahead} 个任务`) : ""],
    ["采样步数", Number.isInteger(metadata.current_step) && Number.isInteger(metadata.total_steps) && metadata.total_steps > 0 ? `${metadata.current_step} / ${metadata.total_steps}` : ""],
    ["超分进度", Number.isInteger(metadata.processed_blocks) && Number.isInteger(metadata.total_blocks) && metadata.total_blocks > 0 ? `${metadata.processed_blocks} / ${metadata.total_blocks} 块` : ""],
    ["执行进度", Number.isFinite(metadata.progress_percent) ? `${Math.round(metadata.progress_percent)}%` : ""],
    ["节点进度", Number.isInteger(metadata.nodes_completed) && Number.isInteger(metadata.nodes_total) && metadata.nodes_total > 0 ? `${metadata.nodes_completed} / ${metadata.nodes_total}` : ""],
    ["当前节点", nodeText],
    ["已耗时", Number.isFinite(metadata.elapsed_seconds) ? withUnit(Math.round(metadata.elapsed_seconds), "秒") : ""]
  ]) : "";
  const audio = Array.isArray(video.audio_tracks) ? video.audio_tracks : [];
  const groups = liveGroup + group("任务信息", [
    ["工作流", metadata.workflow], ["错误码", metadata.error_code],
    ["提交时间", localTime(metadata.submitted_at)], ["完成时间", localTime(metadata.completed_at)],
    ["排队耗时", withUnit(metadata.queue_seconds, "秒")], ["生成耗时", withUnit(metadata.generation_seconds, "秒")],
    ["总耗时", withUnit(metadata.total_seconds, "秒")], ["远端到期时间", localTime(metadata.expires_at)]
  ]) + group("实际生成参数", [
    [params.model ? "实际模型" : "提交模型", params.model ?? request.model ?? (request.mv_record_id && !request.upscale_of ? "h3" : "")],
    ["分辨率", params.resolution ?? request.resolution], ["画面比例", (params.ratio ?? request.ratio) === "adaptive" ? "自适应" : params.ratio ?? request.ratio],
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

function markSelected(card, select, adopt, board, clip) {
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
    if (option.hasAttribute("data-adopted") !== (option.value === clip.selected_video))
      option.toggleAttribute("data-adopted", option.value === clip.selected_video);
    const text = option.dataset.label + (option.value === clip.selected_video ? " · ✓ 成片用" : "") +
      (select.length > 1 ? option.dataset.created : "");
    if (option.text !== text) option.text = text;
  }
  const caption = select.querySelector("selectedcontent");
  const label = select.selectedOptions[0]?.text;
  if (caption && label && caption.textContent !== label) caption.textContent = label;
  const single = card.querySelector("[data-single-version]");
  const chosen = !!select.value && clip.selected_video === select.value;
  // The cut uses the adopted take, else the latest. Adopting the latest only pins it, so the
  // button says so instead of offering to "set" what is already in use.
  const used = Array.from(select.options).some(option => option.value === clip.selected_video) ? clip.selected_video : select.options[0]?.value;
  const automatic = !chosen && !!select.value && select.value === used;
  adopt.textContent = chosen ? "取消固定" : automatic ? "固定用这版" : "设为成片";
  if (select.value) {
    adopt.textContent += " V" + (select.length - select.selectedIndex);
    // In the director's 拍摄, adopting is urgent only when the take on screen is not the one the cut uses.
    const settled = chosen || (automatic && !!card.closest("#mv2-video-workspace"));
    adopt.className = settled ? "secondary" : "primary";
    if (select.length === 1 && single.textContent !== select.options[0].text) single.textContent = select.options[0].text;
    const adopted = card.querySelector(".mv-desk-adopted");
    const selectedIndex = Array.from(select.options).findIndex(option => option.value === clip.selected_video);
    adopted.hidden = select.length < 2;
    adopted.textContent = selectedIndex < 0 ? "未设成片 · 默认 V" + select.length : "成片用 V" + (select.length - selectedIndex);
  }
  adopt.title = chosen ? "取消后成片改用最新版本" : automatic ? "现在成片自动用最新一版；固定后，以后再生成新版本也继续用这一版"
    : "成片、导出和连看都用这一版，相邻镜头也优先从它取帧";
}

function showTakeDetails(card, tray, request, board, index, cards, panels) {
  const history = tray.querySelector(".mv-frame-history");
  history.replaceChildren();
  const detail = tray.querySelector("[id^=mv-details-]");
  const detailToggle = card.querySelector("[data-result-details]");
  const inputsToggle = card.querySelector("[data-inputs]");
  const seed = request.result_seed ?? request.seed;
  showVideoMetadata(detail, {...request, result_seed:seed}, true);
  detailToggle.hidden = detail.hidden;
  detail.hidden = !panels.isOpen(detailToggle);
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
  const inlinePrompt = !!card.querySelector(".studio-inline-prompt");
  const provenance = document.createElement("div");
  if (inlinePrompt) {
    inputsToggle.textContent = "输入素材";
  } else {
    provenance.innerHTML = "<pre class='h3-prompt'></pre>";
    inputsToggle.textContent = inputs.revision == null ? "生成输入" : "生成输入 R" + inputs.revision;
    provenance.querySelector("pre").textContent = inputs.prompt ?? "此成片未保存提示词。";
  }
  (inputs.images || []).forEach((pic, i) => {
    if (inputs.excluded_images?.includes(i + 1)) return;
    const img = new Image();
    img.src = pic.url;
    img.alt = img.title = "图 " + (i + 1) + " · " + pic.name;
    provenance.append(img);
  });
  const source = request.first_frame?.job_id;
  if (source && index && board.clips[index-1].selected_video &&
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
  if (inlinePrompt && !provenance.childNodes.length) {
    if (panels.isOpen(inputsToggle)) inputsToggle.click();
    inputsToggle.hidden = true;
  } else {
    history.append(provenance);
  }
}

function renderTakeOptions(card, select, clip, videos) {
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
}

export function bindClipTakes(card, tray, board, index, {cards, path, video, sequenceKey, panels, refresh, tasks, updatePrompt, shots}) {
  const clip = board.clips[index];
  const heading = "镜 " + shotNumber(index);
  const select = card.querySelector("[data-history]");
  const updateQuality = bindUpscale(card, video, {path:path + "/clips/" + index, refresh, sequenceKey:sequenceKey + ":" + index});
  card.querySelector("[data-delete-video]").onclick = () => {
    const jobId = select.value;
    const description = select.selectedOptions[0].text;
    const related = select.takes.get(jobId)?.upscale ? "及其超分记录和文件" : "及其 MP4";
    confirmDelete("删除此成片", `删除${heading}的「${description}」${related}？此操作不可撤销。`, async () => {
      video.removeAttribute("src");
      video.load();
      try {
        const result = await api(path + "/clips/" + index + "/videos/" + encodeURIComponent(jobId), {method:"DELETE"});
        await refresh();
        return result;
      } catch (error) {
        if (select.value) refreshSelection();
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
    refreshSelection();
    for (const {takes:other} of shots) {
      if (other.select !== select && other.select.value) other.refreshSelection();
    }
  });
  function syncClip(updated) {
    if (updated.edit_number !== clip.edit_number) {
      Object.assign(clip, updated);
      updatePrompt();
    }
    clip.selected_video = updated.selected_video;
    markSelected(card, select, adopt, board, clip);
  }
  function syncQuality() {
    markSelected(card, select, adopt, board, clip);
    updateQuality();
  }
  function refreshSelection() {
    updatePrompt();
    syncQuality();
    if (!select.value) return;
    card.querySelector("[data-video-calls]").href = callsHref("job_id", select.value);
    showTakeDetails(card, tray, select.videoRequests.get(select.value), board, index, cards, panels);
  }
  select.onchange = refreshSelection;
  function updateHistory(videos, latest) {
    select.latestGeneration = latest;
    select.takes = new Map(videos.map(job => [job.id, job]));
    if (!videos.length && select.options.length) {
      select.replaceChildren();
      refreshSelection();
      select.parentElement.hidden = true;
      delete select.dataset.latest;
      const review = card.querySelector(".mv-regenerate-dialog");
      card.querySelector(":is([data-result-details],[data-inputs],[data-sequence])[aria-expanded=true]")?.click();
      if (review.open) {
        // The last take went away (deleted here or in another tab) and the editor was built on it.
        review.close();
        notice(heading + " 的成片已被删除（可能在其他页签），编辑窗口已关闭。提示词已存为草稿，其他设置没有保留。");
      }
      card.querySelector("[data-inputs]").hidden = true;
      card.querySelector("[data-result-details]").hidden = true;
      const preview = card.querySelector("[data-video-preview]");
      if (preview.getAttribute("aria-expanded") === "true") preview.click();
      video.removeAttribute("src");
      video.load();
      return;
    }
    const restoredInputs = videos.some(job => job.request.clip_inputs && !select.videoRequests?.get(job.id)?.clip_inputs);
    if (videos.length && (select.dataset.latest !== videos[0].id || select.options.length !== videos.length || restoredInputs)) {
      renderTakeOptions(card, select, clip, videos);
      refreshSelection();
    } else {
      syncQuality();
    }
  }
  return {select, refreshSelection, syncQuality, syncClip, updateHistory};
}
