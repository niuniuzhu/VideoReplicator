export function operationButton(button, state, idle, busy) {
  if (button.hasAttribute("aria-busy")) return;
  button.disabled = state?.status === "running";
  button.textContent = button.disabled ? busy : idle;
}

// A newer read or a stopped subscription makes any outstanding response obsolete.
function pollTaskState(path, interval, isCurrentRoute, receive, {active, onError} = {}) {
  let timer, sequence = 0, stopped = false;
  const current = () => !stopped && isCurrentRoute();
  function schedule() {
    timer = setTimeout(refresh, interval);
  }
  async function refresh() {
    if (!current()) return;
    clearTimeout(timer);
    const request = ++sequence;
    const latest = () => current() && request === sequence && (!active || active());
    try {
      const data = await api(path);
      if (latest()) receive(data);
    } catch (error) {
      if (latest()) onError?.(error);
    } finally {
      if (latest()) schedule();
    }
  }
  return {refresh, schedule, stop() {
    stopped = true;
    clearTimeout(timer);
  }};
}

function subscribe(tasks, owner, path, {isCurrentRoute, active, syncOperations, renderJobs, showRefreshError, refreshSnapshot}) {
  // Keep the last known operation locks if a read fails. Video read errors are shown on the shot.
  const operations = pollTaskState("/mv/records/" + owner + "/operations", 2000, isCurrentRoute, states => {
    tasks.states = states;
    syncOperations();
  });
  const videos = pollTaskState(path + "/videos", 3000, isCurrentRoute, renderJobs, {active, onError:showRefreshError});
  operations.schedule();
  return {
    poll: operations.refresh, refreshVideos: videos.refresh, refreshSnapshot,
    refresh(changedOwner) {
      if ((!changedOwner || changedOwner === owner) && active()) {
        void operations.refresh();
        void videos.refresh();
      }
    },
    stop() {
      operations.stop();
      videos.stop();
    }
  };
}

// One coordinator per MV workspace. Each board owns its timers and request counters.
export function createMVTasks(currentOwner, refreshRecords) {
  let current;
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("mv-task-state") : null;
  const tasks = {
    states: {},
    refreshEditor: null,
    notify(owner) { channel?.postMessage(owner); },
    snapshot(path) { return current?.refreshSnapshot(path); },
    submit(path, body, previous) {
      const owner = currentOwner();
      tasks.notify(owner);
      return api(path, {method:"POST", headers:{"Content-Type":"application/json", "X-MV-Previous":previous},
        body:JSON.stringify(body)}).finally(() => {
          tasks.notify(owner);
          void current?.poll();
        });
    },
    reset() {
      current?.stop();
      current = null;
      tasks.states = {};
      tasks.refreshEditor = null;
    },
    watch(owner, path, handlers) {
      current?.stop();
      current = subscribe(tasks, owner, path, handlers);
      return current.refreshVideos;
    }
  };
  document.addEventListener("vr-mv-refresh", event => {
    const path = event.detail;
    if (path && !path.startsWith("/mv/")) return;
    if (location.hash === "#mv") void refreshRecords().catch(error => notice(error.message, true));
    void tasks.snapshot(path);
  });
  if (channel) channel.onmessage = event => current?.refresh(event.data);
  window.addEventListener("focus", () => current?.refresh());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) current?.refresh();
  });
  return tasks;
}
