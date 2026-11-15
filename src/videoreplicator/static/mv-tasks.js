export function operationButton(button, state, idle, busy) {
  if (button.hasAttribute("aria-busy")) return;
  button.disabled = state?.status === "running";
  button.textContent = button.disabled ? busy : idle;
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
    watch(owner, path, {active, syncOperations, renderJobs, showRefreshError, refreshSnapshot}) {
      const hash = location.hash;
      let operationTimer, videoTimer;
      let operationSequence = 0, videoSequence = 0;
      const watching = () => current === session && location.hash === hash;

      async function poll() {
        clearTimeout(operationTimer);
        const attempt = ++operationSequence;
        try {
          const states = await api("/mv/records/" + owner + "/operations");
          if (!watching() || attempt !== operationSequence) return;
          tasks.states = states;
          syncOperations();
        } catch { /* Keep active tasks locked during transient read failures. */ }
        if (watching() && attempt === operationSequence) operationTimer = setTimeout(poll, 2000);
      }

      async function refreshVideos() {
        clearTimeout(videoTimer);
        const run = ++videoSequence;
        const latest = () => watching() && run === videoSequence && active();
        try {
          const jobs = await api(path + "/videos");
          if (latest()) renderJobs(jobs);
        } catch (error) {
          if (latest()) showRefreshError(error);
        } finally {
          if (latest()) videoTimer = setTimeout(refreshVideos, 3000);
        }
      }

      const session = {
        poll, refreshSnapshot,
        refresh(changedOwner) {
          if ((!changedOwner || changedOwner === owner) && active()) {
            void poll();
            void refreshVideos();
          }
        },
        stop() { clearTimeout(operationTimer); clearTimeout(videoTimer); }
      };
      current?.stop();
      current = session;
      operationTimer = setTimeout(poll, 2000);
      return refreshVideos;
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
