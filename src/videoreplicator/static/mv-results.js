import {createWorkspace} from "./mv-workspace.js";
import {mountClipCard} from "./mv-clip-card.js";
import {operationButton} from "./mv-tasks.js";
import {openBoardImage} from "./mv-board-image.js";
import {openBatch} from "./mv-batch.js";
import {closeActiveSequence} from "./mv-clip-playback.js";

const get = id => document.getElementById("mv-" + id);
export {get as mvElement};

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
function updateOperationControls(boardNumber, states, hasOwner, activeVideo) {
  const listeningScope = "listening/" + boardNumber;
  const analysisSelect = get("analysis-version");
  const version = states.version;
  const listening = states[listeningScope];
  const versionBusy = Object.entries(states).some(([scope, task]) => task.status === "running" &&
    (scope === "version" || scope === listeningScope || scope.startsWith("rewrite/" + boardNumber + "/")));
  get("delete-version").disabled = versionBusy || activeVideo;
  get("delete").disabled = activeVideo || Object.values(states).some(task => task.status === "running");
  if (hasOwner) operationButton(get("generate"), version, "生成新版本分镜", "正在生成新版本分镜…");
  operationButton(get("analysis-new"), listening, "重新分析听感", "正在分析听感…");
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
}

function watchBoardTasks(board, {tasks, currentOwner}, {path, cards, desk, shots,
  active, isCurrentRoute, refreshSnapshot}) {
  function syncOperations() {
    const activeVideo = cards.some(card => card.querySelector("[data-generate]").dataset.active === "true" || card.dataset.upscaling === "true");
    updateOperationControls(board.number, tasks.states, currentOwner(), activeVideo);
    for (const shot of shots) shot.editor.syncRewriteFeedback();
    tasks.refreshEditor?.();
  }
  syncOperations();
  function renderJobs(jobs) {
    shots.forEach((shot, index) => {
      shot.editor.update(jobs);
      shot.renderJobs(jobs.filter(job => job.request.clip_index === index));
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
  return tasks.watch(board.record_id, path, {
    isCurrentRoute, active, syncOperations, renderJobs, showRefreshError, refreshSnapshot
  });
}

function bindBoardSnapshots(board, {tasks, currentOwner, nameBusy, syncImages, projectTitle, onVersionMissing, studio},
  {path, active, shots, refresh}) {
  const ownerPath = "/mv/records/" + board.record_id;
  let snapshotRead = 0;
  function applySnapshot(snapshot) {
    if (snapshot.images.some((image, i) => image.url !== board.images[i].url)) syncImages(board.images, snapshot.images);
    board.images = snapshot.images;
    board.image_history = snapshot.image_history;
    snapshot.clips.forEach((updated, index) => shots[index]?.takes.syncClip(updated));
    tasks.refreshEditor?.();
    studio?.onSnapshot?.(snapshot);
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
  // The director desk's material bin replaces one shared image for this version.
  studio?.connect?.({
    path,
    apply(snapshot) {
      if (!active()) return;
      snapshotRead++;
      applySnapshot(snapshot);
      void refresh();
    },
    replaceShared(number, trigger) {
      openBoardImage(board, path, snapshot => {
        if (!active()) return;
        snapshotRead++;
        applySnapshot(snapshot);
        void refresh();
      }, trigger, {sharedSlot: number});
    }
  });
  return async function refreshSnapshot(changedPath) {
    if (!active() || (changedPath && changedPath !== ownerPath && !changedPath.startsWith(ownerPath + "/"))) return;
    const read = ++snapshotRead;
    const isLatest = () => active() && read === snapshotRead;
    const priorName = get("title").textContent;
    try {
      const record = await api(ownerPath + "?version=" + board.number);
      if (!isLatest()) return;
      if (!projectTitle && currentOwner() && !nameBusy() && priorName === get("title").textContent) {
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
      if (!isLatest() || error.status !== 404) return;
      if (onVersionMissing) { void onVersionMissing(); return; }
      if (!currentOwner()) { get("result").hidden = true; return; }
      try {
        const latest = await api(ownerPath);
        if (isLatest()) location.replace("#mv/" + board.record_id + "?version=" + latest.number);
      } catch (missing) { if (isLatest() && missing.status === 404) location.hash = "#mv"; }
    }
  };
}

export function displayBoard(board, options) {
  const {tasks, currentOwner, refreshRecords, projectTitle, initialShot, studio} = options;
  const initialHash = location.hash;
  const isCurrentRoute = studio?.isCurrent ?? (() => location.hash === initialHash);
  closeActiveSequence();
  get("batch").onclick = () => openBatch(board.record_id, board.number, board.clips);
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
    if (analyze.onclick !== analyzeHandler || !isCurrentRoute() || get("analysis-options").hidden) return;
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
      if (isCurrentRoute() && get("delete-version").onclick === deleteVersion) {
        if (result.next_version) location.replace(`#mv/${board.record_id}?version=${result.next_version}`);
        else if (currentOwner()) location.replace("#mv-studio");
        else {
          get("result").hidden = true;
          await refreshRecords();
        }
      }
      return {...result, message:`已删除分镜版本 V${board.number}${result.next_version ? "。" : " 及整条制作记录。"}`};
    });
  };
  const cards = [];
  const desk = createWorkspace(board, cards, studio);
  const shots = [];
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
  const active = () => cards[0]?.isConnected && isCurrentRoute() && !get("result").hidden;
  const refreshSnapshot = bindBoardSnapshots(board, options, {path, active, shots, refresh:() => refresh()});
  const refresh = watchBoardTasks(board, options, {
    path, cards, desk, shots, active, isCurrentRoute, refreshSnapshot
  });
  const workspace = {cards, shots, path, active, projectTitle, studio, refresh, tasks, updateJumpStatus, desk};
  board.clips.forEach((_, index) => shots.push(mountClipCard(board, index, workspace)));
  desk.restore(initialShot);
  refresh();
}
