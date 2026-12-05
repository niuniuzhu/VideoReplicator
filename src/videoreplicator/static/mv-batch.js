export async function readBatchProgress(board, options) {
  const item=board.run?.items.find(row=>row.state==="running" && row.job);
  if(item){
    try {
      const response=await fetch("/api/jobs/"+encodeURIComponent(item.job),options);
      if(response.ok)item.progress=(await response.json()).progress;
    } catch { /* Keep the queue summary available during a polling failure. */ }
  }
  return board;
}

const drafts = new Map();

// only: a Set of shot indexes to tick (拍摄's 重拍选区); the rest start skipped. It applies
// unless a queue is running, which the dialog then shows as usual.
export function openBatch(owner, version, clips, trigger = document.getElementById("mv-batch"), onState, {only} = {}) {
  const hash = location.hash;
  const dialog = document.getElementById("mv-batch-template").content.firstElementChild.cloneNode(true);
  const $ = name => dialog.querySelector("[data-" + name + "]");
  const shots = $("shots");
  const shotTemplate = document.getElementById("mv-batch-shot-template").content.firstElementChild;
  $("output").append(document.getElementById("mv-output-options").content.cloneNode(true));
  const outputFields = [$("model"), $("resolution"), $("ratio")];
  const path = "/api/mv/records/" + encodeURIComponent(owner) + "/versions/" + version + "/batch";
  const draftKey = owner + ":" + version;
  const close = () => dialog.close();
  $("close").onclick = close;
  window.addEventListener("hashchange", close, {once:true});
  dialog.onclose = () => {
    window.removeEventListener("hashchange", close);
    clearTimeout(timer);
    if (editing && board && !busy) saveDraft();
    dialog.remove();
    if (location.hash === hash && trigger.isConnected) trigger.focus({preventScroll:true});
  };
  document.body.append(dialog);
  dialog.showModal();
  const labels = {waiting:"待生成", waiting_source:"等待上一镜成片", source_failed:"上一镜成片不可用",
    resume:"继续查询", running:"生成中", skipped:"已跳过", done:"已完成", failed:"生成失败"};
  let board, choices, editing, busy = false, timer;

  async function request(suffix = "", body) {
    const options = body === undefined ? {} : {method:"POST",headers:{"Content-Type":"application/json","X-VideoReplicator":"1"},body:JSON.stringify(body)};
    const r = await fetch(path + suffix,options);
    const result = await r.json();
    if (!r.ok) throw new Error(result.detail || "请求失败");
    return result;
  }
  function feedback(message) {
    $("error").textContent = message;
    $("error").hidden = !message;
  }
  function draft() {
    editing = true;
    choices = board.shots.map((shot, index) => ({
      generate: !shot.existing && !shot.active,
      tail: clips[index]?.plan?.entry === "同镜续段",
      motion: false,
      ending_seconds: 0
    }));
  }
  function saveDraft() {
    drafts.set(draftKey, {choices, model:$("model").value, resolution:$("resolution").value,
      ratio:$("ratio").value, run:board.run?.id, state:board.state});
  }
  function summary() {
    const count = choices.filter(s => s.generate).length;
    const items = board.run?.items || [];
    const current = items.findIndex(s => ["failed", "source_failed", "running", "waiting_source"].includes(s.state));
    const finished = items.filter(s => s.state === "done").length;
    $("summary").textContent = editing ? count + " 镜待生成 · " + (choices.length-count) + " 镜跳过" :
      (board.state === "failed" ? "队列已暂停" : board.state === "done" ? "队列已完成" : "队列执行中") +
      " · 已生成 " + finished + "/" + count + (current >= 0 ? " · 分镜 " + (current+1) + (items[current].progress?" · "+items[current].progress:"") : "");
    $("action").textContent = editing ? `生成 ${count} 段视频` : board.state === "failed" ? "从当前镜继续" : board.state === "done" ? "配置下一次生成" :
      items[current]?.state === "waiting_source" ? "等待上一镜…" : "生成中…";
    $("action").disabled = busy || (editing ? !count : board.state === "running");
    for (const field of outputFields) field.disabled = busy || !editing;
    $("history").disabled = busy;
  }
  function syncRow(row, index) {
    const choice = choices[index];
    const previous = board.shots[index - 1];
    const canUseTail = previous && choice.generate &&
      (choices[index - 1].generate || previous.existing || previous.active);
    if (editing && !canUseTail) choice.tail = false;
    if (editing && !choice.tail) choice.motion = false;
    for (const input of row.querySelectorAll('input[type="checkbox"]')) {
      input.checked = choice[input.name];
      input.disabled = !editing || (input.name !== "generate" &&
        (!canUseTail || (input.name === "motion" && !choice.tail)));
    }
    const ending = row.querySelector('[name="ending_seconds"]');
    if (ending) ending.disabled = !editing || !choice.generate || !Number(ending.max);
  }
  shots.addEventListener("change", event => {
    const input = event.target;
    if (input.type !== "checkbox" || input.disabled) return;
    const row = input.closest(".shot");
    const index = Number(row.dataset.index);
    choices[index][input.name] = input.checked;
    syncRow(row, index);
    if (input.name === "generate" && row.nextElementSibling) syncRow(row.nextElementSibling, index + 1);
    summary();
  });
  shots.addEventListener("input", event => {
    const input = event.target;
    if (input.name === "ending_seconds" && !input.disabled) {
      choices[Number(input.closest(".shot").dataset.index)].ending_seconds = Number(input.value);
    }
  });
  function render() {
    $("history").hidden = !editing || board.state !== "done";
    $("reset").hidden = !editing && board.state !== "failed";
    $("reset").textContent = editing ? "重置选择" : "重新配置队列";
    $("project").textContent = board.name + " · 分镜方案 V" + version;
    $("output").hidden = false;
    $("model").value = board.run?.model ?? "h3";
    $("resolution").value = board.run?.resolution || "720p";
    $("ratio").value = board.run?.ratio || "adaptive";
    $("motion-hint").hidden = !editing || board.shots.length < 2;
    shots.replaceChildren(...board.shots.map((shot, i) => {
      const row = shotTemplate.cloneNode(true);
      row.dataset.index = i;
      row.querySelector("img").src = shot.image;
      const choice = choices[i];
      const state = editing ? "" : board.run.items[i].state;
      row.dataset.state = state;
      const status = editing ? (shot.active ? "单镜任务进行中" : "") :
        state === "skipped" && choice.job ? (choice.external ? "沿用单镜任务" : "沿用成片") : labels[state];
      row.querySelector("strong").textContent = "分镜 " + (i+1) + (status ? " · " + status : "");
      const entry = clips[i]?.plan?.entry;
      row.querySelector("small").textContent = shot.start + "–" + shot.end + " 秒" + (entry ? " · " + entry : "");
      row.querySelector('[name="generate"]').after(shot.existing ? "重新生成" : "生成");
      for (const input of row.querySelectorAll('input[type="checkbox"]')) {
        input.setAttribute("aria-label", `分镜 ${i + 1} ${input.parentElement.textContent}`);
      }
      if (editing && i) row.querySelector('[name="motion"]').setAttribute("aria-describedby", "batch-motion-hint");
      const ending = row.querySelector('[name="ending_seconds"]');
      if (i === board.shots.length - 1) {
        ending.max = Math.max(0, Math.floor((30 - (Number(shot.end) - Number(shot.start))) * 10 + 0.000001) / 10);
        ending.value = choice.ending_seconds || 0;
        ending.nextElementSibling.textContent = Number(ending.max) ? "原曲结束后继续表演 · 最多 " + ending.max + " 秒" : "本镜已达 30 秒，无法延长";
      } else {
        ending.parentElement.remove();
      }
      syncRow(row, i);
      return row;
    }));
    feedback(editing ? "" : board.run.error);
    summary();
  }
  function load(data, configure = !board) {
    onState?.(data);
    const opening = !board;
    board = data;
    const saved = drafts.get(draftKey);
    if (only && opening && board.state !== "running") {
      drafts.delete(draftKey);
      draft();
      choices.forEach((choice, i) => { choice.generate = only.has(i) && !board.shots[i].active; });
      return render();
    }
    const restore = configure && saved && saved.run === board.run?.id && saved.state === board.state && saved.choices.length === board.shots.length;
    drafts.delete(draftKey);
    if (restore) { editing = true; choices = saved.choices; }
    else if (board.run && !(configure && board.state === "done")) {editing = false; choices = board.run.items;}
    else draft();
    render();
    if(opening && !editing){
      const index=choices.findIndex(row=>["running","failed","waiting_source","source_failed"].includes(row.state));
      shots.children[index]?.scrollIntoView({block:"nearest"});
    }
    if (restore) {
      $("model").value = saved.model ?? "h3";
      $("resolution").value = saved.resolution;
      $("ratio").value = saved.ratio;
    }
  }
  async function refresh() {
    try {const data=await readBatchProgress(await request());if(dialog.open)load(data);}
    catch (e) {feedback(e.message);}
    if (dialog.open && (!board || board.state === "running")) timer = setTimeout(refresh,2000);
  }
  $("action").onclick = async () => {
    if (busy) return;
    if (!editing && board.state === "done") {load(board, true); return;}
    if (editing && [...shots.querySelectorAll("input")].some(input => !input.reportValidity())) return;
    busy = true; clearTimeout(timer); summary(); shots.inert = true;
    try {
      load(editing ? await request("",{previous:board.run?.id || "",model:$("model").value,resolution:$("resolution").value,ratio:$("ratio").value,
        shots:choices.map((shot, i) => {
          if (!shot.generate) return {...shot, ending_seconds:0};
          if (shot.tail && !choices[i-1].generate && board.shots[i-1].active) {
            return {...shot, source_job:board.shots[i-1].active};
          }
          return shot;
        })}) :
        await request("/"+board.run.id+"/resume",{}));
      if (dialog.open && board.state === "running") timer = setTimeout(refresh,1000);
    } catch (e) {
      feedback(e.message);
      $("error").scrollIntoView({block:"nearest"});
    }
    finally {busy = false; shots.inert = false; summary();}
  };
  $("reset").onclick = () => { drafts.delete(draftKey); draft(); render(); };
  $("history").onclick = () => {
    saveDraft();
    editing = false;
    choices = board.run.items;
    render();
    $("action").focus();
  };
  void refresh();
}

// Bookmarked links from the standalone batch page open the corresponding workspace.
if (location.pathname === "/static/mv-batch.html") {
  const query = new URLSearchParams(location.search);
  location.replace("/#mv/" + encodeURIComponent(query.get("record") || "") + "?version=" + encodeURIComponent(query.get("version") || ""));
}
