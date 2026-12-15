import {api} from "./http.js";
import {createWorkspace} from "./mv-workspace.js";
import {mountClipCard} from "./mv-clip-card.js";
import {openBoardImage} from "./mv-board-image.js";
import {closeActiveSequence} from "./mv-clip-playback.js";

// The shot desk under the director desk's 拍摄 and 成片 steps: one card per shot in #mv-result,
// kept in step with the version's snapshot and video jobs.
const get = id => document.getElementById("mv-" + id);
export {get as mvElement};

function watchBoardTasks(board, {tasks}, {path, cards, desk, shots,
  active, isCurrentRoute, refreshSnapshot}) {
  function syncOperations() {
    for (const shot of shots) shot.editor.syncRewriteFeedback();
    tasks.refreshEditor?.();
  }
  syncOperations();
  // A failed read concerns every shot, so it shows above the card on screen, whichever shot that is,
  // and goes away with the next successful read.
  let refreshError;
  function renderJobs(jobs) {
    refreshError?.remove();
    refreshError = null;
    shots.forEach((shot, index) => {
      shot.editor.update(jobs);
      shot.renderJobs(jobs.filter(job => job.request.clip_index === index));
    });
    desk.update();
    syncOperations();
  }
  function showRefreshError(error) {
    const output = cards[0]?.parentElement;
    if (!output) return;
    if (!refreshError) {
      refreshError = document.createElement("p");
      refreshError.className = "studio-line-note is-warn mv-refresh-error";
      refreshError.setAttribute("role", "status");
      (output.closest(".mv-desk") || output).before(refreshError);
    }
    refreshError.textContent = "读取生成状态失败：" + error.message + " 正在自动重试，显示的可能不是最新状态。";
  }
  return tasks.watch(board.record_id, path, {
    isCurrentRoute, active, syncOperations, renderJobs, showRefreshError, refreshSnapshot
  });
}

function bindBoardSnapshots(board, {tasks, syncImages, onVersionMissing, studio},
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
    try {
      const record = await api(ownerPath + "?version=" + board.number);
      if (!isLatest()) return;
      applySnapshot(record.snapshot);
      void refresh();
    } catch (error) {
      if (isLatest() && error.status === 404) void onVersionMissing();
    }
  };
}

export function displayBoard(board, options) {
  const {tasks, projectTitle, initialShot, studio} = options;
  const initialHash = location.hash;
  const isCurrentRoute = studio?.isCurrent ?? (() => location.hash === initialHash);
  closeActiveSequence();
  get("output").replaceChildren();
  const path = "/mv/records/" + board.record_id + "/versions/" + board.number;
  const cards = [];
  const desk = createWorkspace(board, cards, studio);
  const shots = [];

  const active = () => cards[0]?.isConnected && isCurrentRoute() && !get("result").hidden;
  const refreshSnapshot = bindBoardSnapshots(board, options, {path, active, shots, refresh:() => refresh()});
  const refresh = watchBoardTasks(board, options, {
    path, cards, desk, shots, active, isCurrentRoute, refreshSnapshot
  });
  const workspace = {cards, shots, path, active, projectTitle, studio, refresh, tasks, desk};
  board.clips.forEach((_, index) => shots.push(mountClipCard(board, index, workspace)));
  desk.restore(initialShot);
  refresh();
}
