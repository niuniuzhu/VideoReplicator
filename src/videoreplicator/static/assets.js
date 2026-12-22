import {$, esc} from "./ui.js";
import {icon, isActiveJob, jobLogRow, names} from "./app.js";
export const assetQuality = $("asset-quality");
try {
  const saved = sessionStorage.getItem("vr-asset-quality");
  if (Array.from(assetQuality.options).some(option => option.value === saved)) assetQuality.value = saved;
} catch {}
assetQuality.onchange = () => {
  try { sessionStorage.setItem("vr-asset-quality", assetQuality.value); } catch {}
};

export function viewName(view) { return view ? "视角 " + (view + 1) : "主视角"; }
export function viewKey(index, view) { return view ? index + ":" + view : String(index); }
export function viewImages(data, index, view) {
  return data.images.filter(im => im.asset_index === index && (im.view_index || 0) === view);
}

export function renderAssetHistory(story, jobs) {
  const box = $("asset-history-list");
  const markup = jobs.map(job => {
    const asset = story.result.assets[job.request.asset_index];
    const angle = asset?.kind === "scene" ? " · " + viewName(job.request.view_index || 0) : "";
    const quality = job.request.quality;
    const label = quality ? Array.from(assetQuality.options).find(option => option.value === quality)?.text || quality : "模型默认";
    const detail = quality === undefined ? "" : " · " + label;
    const edit = job.request.edit_source ? " · 编辑候选图" : "";
    const summary = (asset?.name || "未知资产") + angle + edit + detail;
    let retry = "";
    if (edit && job.error) {
      const busy = jobs.some(j => j.request.asset_index === job.request.asset_index && isActiveJob(j));
      retry = `<button class="secondary" data-retry="${esc(job.id)}" ${busy ? "disabled" : ""}>重试编辑</button>`;
    }
    return jobLogRow(job, summary, retry, true);
  }).join("") || '<li class="muted">暂无生图记录</li>';
  if (box.dataset.markup === markup) return;
  const opened = new Set(Array.from(box.querySelectorAll("details[open]"), row => row.dataset.attempt));
  box.innerHTML = markup;
  box.dataset.markup = markup;
  box.querySelectorAll("details").forEach(row => row.open = opened.has(row.dataset.attempt));
}

export function renderSceneGroup(group, number, groups, jobs, data, disabled, view) {
  const index = group.asset_index;
  const complete = group.images.length > 0 && group.images.length === group.view_count && group.images.every(Boolean);
  const chosen = data.selected_scene_groups[index] === group.id;
  const latest = jobs.find(job => job.request.group_id === group.id);
  const retry = latest && ["failed", "interrupted"].includes(latest.status) && !complete;
  const views = data.scene_views[index] || [];
  const hole = group.images.findIndex(id => !id);
  const nextView = hole < 0 ? group.images.length : hole;

  // Older boards record image IDs only. Shared images survive deletion of this group.
  const exclusive = group.images.filter(id =>
    !groups.some(other => other.id !== group.id && other.images.includes(id)));
  const referencesGroup = record => record.selected_scene_groups?.[index] === group.id ||
    Object.values(record.selected_images || {}).some(id => exclusive.includes(id));
  const boards = data.boards.filter(referencesGroup);
  const busy = [...data.board_jobs, ...jobs].some(job =>
    isActiveJob(job) && (job.request.group_id === group.id || referencesGroup(job.request)));
  let reason = "";
  if (boards.length) reason = "分镜 " + boards.map(board => "v" + board.version_number).join("、") + " 已引用，无法删除。";
  else if (busy) reason = "生成任务正在使用此组。";

  const id = group.images[view];
  return `<section class="scene-group${chosen ? " chosen" : ""}"><h5>候选组 ${number}${chosen ? " · 已选用" : ""}</h5>
    ${id ? `<button class="scene-preview" data-gallery="${index}" data-group="${esc(group.id)}" data-view="${view}" title="${esc(views[view] || viewName(view))}" aria-label="查看候选组 ${number} · ${viewName(view)}原图">
      <img loading="lazy" src="/api/assets/${esc(id)}/image" alt=""></button>` : `<div class="scene-preview muted">${viewName(view)}暂无图片</div>`}
    ${!complete ? `<p class="muted">${latest ? esc(names[latest.status] || latest.status) : "未完成"} · 已有 ${group.images.filter(Boolean).length} / ${group.view_count || "待规划"} 个视角，全部生成后才能选用整组</p>` : ""}
    ${retry ? `<button class="secondary" data-retry="${esc(latest.id)}" ${disabled}>重试缺失视角</button>` : ""}
    ${!complete && !retry && latest?.request.edit_source && nextView < group.view_count ?
      `<button class="secondary" data-asset-index="${index}" data-group="${esc(group.id)}" data-view="${nextView}" ${disabled}>${hole < 0 ? "生成剩余机位" : "从缺失机位起生成新组"}</button>` : ""}
    <button class="secondary" data-pick-group="${esc(group.id)}" data-index="${index}" ${chosen ? "data-deselect" : ""} ${complete ? "" : "disabled"}>${chosen ? "取消选用" : "选用整组"}</button>
    <details><summary class="icon-button more-icon" aria-label="候选组 ${number} 更多操作" title="更多操作">${icon("more")}</summary><button class="icon-button danger" data-delete-group="${esc(group.id)}" aria-label="删除整组" title="删除整组" ${reason ? "disabled" : ""}>${icon("trash")}</button>
    ${reason ? `<small class="muted">${esc(reason)}</small>` : ""}</details></section>`;
}

function renderAssetCard(asset, index, data, attempts) {
  const jobs = data.asset_jobs.filter(j => j.request.asset_index === index);
  const active = jobs.some(isActiveJob);
  const description = `<div class="asset-description"><h4>${esc(asset.name)}</h4><p>${esc(asset.design)}</p></div>`;
  const disabled = !data.image_configured || active ? "disabled" : "";
  if (asset.kind === "scene") {
    const groups = data.scene_groups.filter(g => g.asset_index === index);
    const selected = groups.find(group => group.id === data.selected_scene_groups[index]);
    const cover = (selected || groups.find(group => group.images.some(Boolean)))?.images.find(Boolean);
    return `<article class="asset-card scene-asset"><div class="asset-description"><h4>${esc(asset.name)}</h4>
      <details class="scene-description"><summary title="展开或收起场景描述"><span>${esc(asset.design)}</span></summary></details></div>
      <div class="asset-actions">${groups.length ? `<button class="candidate-entry" data-scene-groups="${index}">${cover ? `<img loading="lazy" src="/api/assets/${esc(cover)}/image" alt="">` : ""}<span>查看候选组（${groups.length}）${selected ? "<small>✓ 已选用一组</small>" : ""}</span></button>` : ""}
      <div class="asset-buttons"><button class="secondary" data-asset-index="${index}" ${disabled}>${active ? "生成中…" : groups.length ? "生成新候选组" : "规划并生成场景图"}</button></div></div></article>`;
  }
  const images = viewImages(data,index,0);
  const cover = images.find(image => image.id === data.selected_images[index]) || images[0];
  const latest = jobs[0];
  const failed = !active && latest && latest.id === attempts.get(index) && ["failed","interrupted"].includes(latest.status);
  return `<article class="asset-card">${description}<div class="asset-actions">
    ${failed ? `<div data-failed-attempt><span role="status">候选图生成${names[latest.status]}</span>
      <button class="secondary" data-retry="${esc(latest.id)}" data-asset-index="${index}" ${disabled}>重试</button>
      <button class="icon-button" data-asset-detail="${esc(latest.id)}" aria-label="查看失败详情">${icon("eye")}</button></div>` : ""}
    ${cover ? `<button class="candidate-entry" data-gallery="${index}" data-view="0"><img src="/api/assets/${esc(cover.id)}/image" loading="lazy" alt="">
      <span>查看候选图（${images.length}）${cover.id === data.selected_images[index] ? "<small>✓ 已选用</small>" : ""}</span></button>` : ""}
    <div class="asset-buttons"><button class="secondary" data-asset-index="${index}" ${failed ? "hidden" : ""} ${disabled}>${active ? "生成中…" : "生成候选图"}</button></div></div></article>`;
}

export function renderAssetCards(story, data, attempts) {
  const types = {character: "角色", scene: "场景", prop: "道具"};
  const cards = story.result.assets.map((asset, index) => ({asset, index}));
  const sections = Object.entries(types).map(([kind, label]) => {
    const group = cards.filter(item => item.asset.kind === kind);
    if (!group.length) return "";
    const markup = group.map(({asset,index})=>renderAssetCard(asset,index,data,attempts).replace("</div></div></article>",
      `<button class="secondary" data-library-index="${index}">从资产库选</button></div></div></article>`));
    return `<section class="asset-group"><h3>${label}</h3><div class="asset-cards">${markup.join("")}</div></section>`;
  });
  const hint = data.image_configured ? "" : '<p class="muted">生图模型尚未就绪。请检查配置文件中的 [models.image]，配置完成后刷新页面即可生成候选图。</p>';
  const box = $("asset-list");
  const markup = hint + sections.join("");
  if (box.dataset.markup !== markup) {
    box.innerHTML = markup;
    box.dataset.markup = markup;
  }
}
