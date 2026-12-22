import {shotNumber} from "./ui.js";
import {notice} from "./app.js";
import {attachTrackControls, formatClipTime, mediaVolume, saveMediaVolume, showClipSequence} from "./media-player.js";
import {storedBlob} from "./mv-editor.js";

let closeBoardSequence;
export function closeActiveSequence() {
  closeBoardSequence?.();
}

function bindAudition(card, board, clip, heading) {
  const audition = card.querySelector("[data-audition]");
  audition.onclick = async () => {
    if (!board.song?.url) return notice("此版本缺少原曲", true);
    const dialog = document.createElement("dialog");
    dialog.className = "mv-frame-dialog";
    dialog.innerHTML = '<form method="dialog" class="section-heading"><h3></h3><button class="icon-button" title="关闭" aria-label="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></form><audio preload="metadata"></audio>';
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
        loading.textContent = "本镜的起点超出原曲时长。";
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
    document.getElementById("mv-audio")?.pause();
    dialog.showModal();
    try {
      const file = await storedBlob(board.song.url);
      if (!dialog.open) return;
      objectUrl = URL.createObjectURL(file);
      player.src = objectUrl + "#t=" + start + "," + end;
    } catch (error) { loading.textContent = error.message; }
  };
}

export function bindClipPlayback(card, tray, board, index, {cards, active, projectTitle, studio, sequenceKey, syncQuality}) {
  const heading = "镜 " + shotNumber(index);
  const select = card.querySelector("[data-history]");
  const preview = card.querySelector("[data-video-preview]");
  const previewPanel = tray.querySelector("[id^=mv-player-]");
  const video = previewPanel.querySelector("video");
  const promptToggle = card.querySelector("[data-prompt-disclosure]");
  const promptPanel = tray.querySelector("[id^=mv-read-]");
  const detailToggle = card.querySelector("[data-result-details]");
  const detailPanel = tray.querySelector(".mv-metadata");
  const inputsToggle = card.querySelector("[data-inputs]");
  const inputsPanel = tray.querySelector(".mv-frame-history");
  const recoveryToggle = card.querySelector("[data-recovery-toggle]");
  const recoveryPanel = tray.querySelector("[data-recovery-panel]");
  const sequence = card.querySelector("[data-sequence]");
  const sequencePanel = card.querySelector(".mv-inline-sequence");
  sequence.setAttribute("aria-controls", sequencePanel.id);
  sequence.setAttribute("aria-expanded", "false");
  const inlinePrompt = !studio.review;
  const panels = [
    [recoveryToggle, recoveryPanel, "中断任务"],
    [preview, previewPanel, "成片预览"],
    [detailToggle, detailPanel, "成片详情"], [inputsToggle, inputsPanel, inlinePrompt ? "输入素材" : "生成输入"],
    [sequence, sequencePanel, "连看"]
  ];
  if (!inlinePrompt) panels.push([promptToggle, promptPanel, "完整镜头提示词"]);
  let currentTrigger = null;
  let resumeAfterSequence = false;
  function showPanel(trigger) {
    if (card.inert) return;
    if (currentTrigger === sequence && trigger !== sequence) {
      stopSequence?.();
      stopSequence = null;
      window.removeEventListener("hashchange", closeSequence);
      closeBoardSequence = null;
      if (resumeAfterSequence && video.isConnected && active()) video.play().catch(() => {});
      resumeAfterSequence = false;
    }
    currentTrigger = trigger;
    for (const [control, panel] of panels) {
      if (control === preview) continue;
      panel.hidden = control !== trigger;
      control.setAttribute("aria-expanded", String(control === trigger));
    }
    preview.textContent = trigger === preview ? "收起" : "预览";
    tray.hidden = !trigger || trigger === sequence;
    sequence.setAttribute("aria-pressed", String(trigger === sequence));
    card.querySelector("[data-single-mode]").setAttribute("aria-pressed", String(trigger !== sequence));
    card.toggleAttribute("data-sequencing", trigger === sequence);
    if (!trigger && select.value) syncQuality();
    updatePanelTitle();
  }
  for (const [control] of panels) {
    if (control !== sequence) control.onclick = () => showPanel(currentTrigger === control ? null : control);
  }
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
  function closeSequence() { showPanel(null); }
  let stopSequence;
  sequence.onclick = () => {
    if (currentTrigger === sequence) return closePanel();
    if (card.inert) return;
    const histories = cards.map(item => item.querySelector("[data-history]"));
    if (!histories[index].value) return;
    resumeAfterSequence = !video.paused;
    document.getElementById("mv-output").querySelectorAll("video").forEach(player => player.pause());
    showPanel(sequence);
    const defaults = histories.map((history, i) => i === index ? history.value :
      history.takes?.has(board.clips[i].selected_video) ? board.clips[i].selected_video : history.options[0]?.value);
    stopSequence = showClipSequence(defaults, index, projectTitle || "", histories,
      sequenceKey, sequencePanel, studio?.shotUrl);
    closeBoardSequence = closeSequence;
    window.addEventListener("hashchange", closeSequence, {once:true});
  };
  function updatePanelTitle() {
    if (!currentTrigger) return;
    const title = panels.find(([control]) => control === currentTrigger)[2];
    const versioned = [promptToggle, detailToggle, inputsToggle].includes(currentTrigger) && select.value;
    tray.querySelector("h4").textContent = heading + (versioned ? " · 成片 V" + (select.length - select.selectedIndex) : "") + " · " + title;
  }
  attachTrackControls(video);
  bindAudition(card, board, board.clips[index], heading);
  return {close:closePanel, updateTitle:updatePanelTitle, isOpen:control => currentTrigger === control};
}
