import {api} from "./http.js";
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
  let activation;
  return {
    owner, poll: operations.refresh, refreshVideos: videos.refresh, refreshSnapshot,
    activate() {
      if (!active() || activation) return;
      activation = Promise.all([operations.refresh(), videos.refresh()]).finally(() => { activation = null; });
    },
    refresh(changedOwner, scope) {
      if ((!changedOwner || changedOwner === owner) && active()) {
        void operations.refresh();
        if (scope !== "operations") void videos.refresh();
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
    notify(change) { channel?.postMessage(change); },
    snapshot(path) { return current?.refreshSnapshot(path); },
    submit(path, body, previous, scope) {
      const submittedOwner = currentOwner() ?? current?.owner;
      const change = scope ? {owner:submittedOwner, scope} : submittedOwner;
      const pending = api(path, {method:"POST", headers:{"Content-Type":"application/json", "X-MV-Previous":previous},
        body:JSON.stringify(body)});
      tasks.notify(change);
      return pending.finally(() => {
        tasks.notify(change);
        if (current && current.owner === submittedOwner) void current.poll();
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
  if (channel) channel.onmessage = ({data}) => current?.refresh(data?.owner ?? data, data?.scope);
  // Re-read the open board's snapshot after something outside the shot desk changed its record.
  document.addEventListener("vr-mv-refresh", event => {
    const path = event.detail;
    if (path && !path.startsWith("/mv/")) return;
    void tasks.snapshot(path);
  });
  window.addEventListener("focus", () => current?.activate());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) current?.activate();
  });
  return tasks;
}
