import {$, shotNumber} from "./ui.js";
import {api, sendJSON} from "./http.js";
import {source, state} from "./app.js";
export async function readBatchProgress(board, options) {
  const item=board.run?.items.find(row=>row.state==="running" && row.job);
  if(item){
    try {
      item.progress=(await api("/jobs/"+encodeURIComponent(item.job),options)).progress;
    } catch { /* Keep the queue summary available during a polling failure. */ }
  }
  return board;
}

const drafts = new Map();

// only: a Set of shot indexes to tick (拍摄's 重拍选区); the rest start skipped. It applies
// unless a queue is running, which the dialog then shows as usual.
export function openBatch(owner, version, clips, trigger, onState, {only} = {}) {
  const hash = location.hash;
  const dialog = document.getElementById("mv-batch-template").content.firstElementChild.cloneNode(true);
  const $ = name => dialog.querySelector("[data-" + name + "]");
  const shots = $("shots");
  const shotTemplate = document.getElementById("mv-batch-shot-template").content.firstElementChild;
  $("output").prepend(document.getElementById("mv-output-options").content.cloneNode(true));
  const outputFields = [$("model"), $("resolution"), $("ratio"), $("seed-mode")];
  const path = "/mv/records/" + encodeURIComponent(owner) + "/versions/" + version + "/batch";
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
    return body === undefined ? api(path + suffix) : sendJSON(path + suffix, body, "POST", {notify:false});
  }
  // The dialog polls every second or two: live regions change only when their text does, so a
  // screen reader hears an error once and the queue's progress at each change of state.
  function feedback(message) {
    message ||= "";
    if ($("error").textContent !== message) $("error").textContent = message;
    $("error").hidden = !message;
  }
  function announce(text) {
    if ($("announce").textContent !== text) $("announce").textContent = text;
  }
  function draft() {
    editing = true;
    choices = board.shots.map((shot, index) => ({
      generate: !shot.existing && !shot.active,
      tail: clips[index]?.plan?.entry === "同镜续段",
      motion: false,
      next_opening: false,
      ending_seconds: 0
    }));
  }
  function saveDraft() {
    drafts.set(draftKey, {choices, model:$("model").value, resolution:$("resolution").value,
      ratio:$("ratio").value, seed_mode:$("seed-mode").value, run:board.run?.id, state:board.state});
  }
  function applyOutputDefaults(source) {
    $("model").value = source?.model ?? "h3";
    $("resolution").value = source?.resolution || "720p";
    $("ratio").value = source?.ratio || board.frame_ratio || "adaptive";
    $("seed-mode").value = source?.seed_mode || "random";
  }
  function syncSeedOption() {
    const field = $("seed-mode");
    const reuse = field.options[1];
    $("seed-summary").hidden = !editing;
    if (!editing) {
      reuse.disabled = false;
      return;
    }
    const anySelected = choices.some(s => s.generate);
    const reusable = board.shots.some((shot, i) => (!anySelected || choices[i].generate) && Boolean(shot?.seed));
    reuse.disabled = !reusable;
    if (!reusable && field.value === "reuse") field.value = "random";
    const selected = board.shots.filter((_, i) => choices[i].generate);
    const reuseSeed = field.value === "reuse";
    const takes = selected.filter(s => reuseSeed && s.seed_source === "take").length;
    const defaults = selected.filter(s => reuseSeed && s.seed_source === "board").length;
    $("seed-summary").textContent = `沿用成片 ${takes} 镜 · 分镜默认 ${defaults} 镜 · 随机 ${selected.length-takes-defaults} 镜`;
  }
  $("seed-mode").onchange = syncSeedOption;
  function summary() {
    const count = choices.filter(s => s.generate).length;
    // Shots that already have a take get another one: say how many, since each costs a generation.
    const again = choices.filter((s, i) => s.generate && board.shots[i]?.existing).length;
    const items = board.run?.items || [];
    const current = items.findIndex(s => ["failed", "source_failed", "running", "waiting_source"].includes(s.state));
    const finished = items.filter(s => s.state === "done").length;
    const stopped = !editing && board.state === "failed" && board.run?.stopped;
    $("summary").textContent = editing ? count + " 镜待生成" + (again ? "（其中 " + again + " 镜已有成片，会再生成一版）" : "") + " · " + (choices.length-count) + " 镜跳过" :
      (stopped ? "队列已暂停 · 已提交的镜头会继续生成完" : board.state === "failed" ? "队列已暂停" : board.state === "done" ? "队列已完成" : "队列执行中") +
      " · 已生成 " + finished + "/" + count + (current >= 0 ? " · 镜 " + shotNumber(current) + (items[current].progress?" · "+items[current].progress:"") : "");
    announce(editing ? "" : $("summary").textContent.split(" · ").slice(0, 2).join(" · "));
    $("action").textContent = editing ? `生成 ${count} 段视频` : stopped ? "继续队列" : board.state === "failed" ? "重试此镜" : board.state === "done" ? "配置下一次生成" :
      items[current]?.state === "waiting_source" ? "等待上一镜…" : "生成中…";
    $("action").disabled = busy || (editing ? !count : board.state === "running");
    // Running: pause after the current shot. Paused on a failure: leave that shot and go on.
    const secondary = !editing && (board.state === "running" ? "stop" : board.state === "failed" && !stopped ? "skip" : "");
    $("secondary").hidden = !secondary;
    $("secondary").dataset.mode = secondary;
    $("secondary").textContent = secondary === "stop" ? "暂停队列" : "跳过此镜继续";
    $("secondary").disabled = busy;
    for (const field of outputFields) field.disabled = busy || !editing;
    syncSeedOption();
    $("history").disabled = busy;
  }
  function syncRow(row, index) {
    const shot = board.shots[index];
    const choice = choices[index];
    const previous = board.shots[index - 1];
    const nextShot = board.shots[index + 1];
    const canUseTail = previous && choice.generate &&
      (choices[index - 1].generate || previous.existing || previous.active);
    const hasNextOpening = Boolean(nextShot?.opening_frame);
    const canUseNextOpening = hasNextOpening && choice.generate;
    if (editing && !canUseTail) choice.tail = false;
    if (editing && !choice.tail) choice.motion = false;
    if (editing && !canUseNextOpening) choice.next_opening = false;
    for (const input of row.querySelectorAll('input[type="checkbox"]')) {
      input.checked = Boolean(choice[input.name]);
      if (input.name === "next_opening") {
        input.parentElement.hidden = !hasNextOpening && !choice.next_opening;
        input.disabled = !editing || !canUseNextOpening;
      } else {
        input.disabled = !editing || (input.name !== "generate" &&
          (!canUseTail || (input.name === "motion" && !choice.tail)));
      }
    }
    const sourceHint = row.querySelector("[data-frame-source]");
    if (sourceHint) {
      if (!choice.generate) {
        sourceHint.textContent = "";
        sourceHint.hidden = true;
        sourceHint.dataset.override = "";
      } else {
        const parts = [];
        const override = Boolean(choice.tail && shot.opening_frame);
        if (override) parts.push("首帧：改接上一镜尾帧（覆盖分镜首帧）");
        else if (choice.tail) parts.push("首帧：接上一镜尾帧");
        else if (shot.opening_frame) parts.push("首帧：沿用分镜首帧");
        if (choice.next_opening) parts.push(`尾帧：接镜 ${shotNumber(index + 1)} 分镜首帧`);
        sourceHint.textContent = parts.join(" · ");
        sourceHint.hidden = !parts.length;
        sourceHint.dataset.override = override ? "true" : "";
      }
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
    $("project").textContent = board.name;
    $("output").hidden = false;
    if (!editing) applyOutputDefaults(board.run);
    $("motion-hint").hidden = !editing || board.shots.length < 2;
    let bulkBar = dialog.querySelector("[data-bulk-bar]");
    if (!bulkBar) {
      bulkBar = document.createElement("div");
      bulkBar.className = "batch-bulk-bar";
      bulkBar.dataset.bulkBar = "";
      bulkBar.innerHTML = `<button type="button" class="text-button" data-bulk="missing">仅选缺片</button>
        <button type="button" class="text-button" data-bulk="all">全选</button>
        <button type="button" class="text-button" data-bulk="none">全不选</button>
        <button type="button" class="text-button" data-bulk="tail">全部接尾帧</button>
        <button type="button" class="text-button" data-bulk="next-opening">全部接下一镜首帧</button>`;
      shots.before(bulkBar);
      bulkBar.onclick = event => {
        const mode = event.target.closest("[data-bulk]")?.dataset.bulk;
        if (!mode || !editing) return;
        board.shots.forEach((shot, i) => {
          if (shot.active) return;
          if (mode === "all") choices[i].generate = true;
          else if (mode === "none") { choices[i].generate = false; choices[i].tail = false; choices[i].motion = false; choices[i].next_opening = false; }
          else if (mode === "missing") choices[i].generate = !shot.existing;
          else if (mode === "tail" && i > 0 && choices[i].generate) choices[i].tail = true;
          else if (mode === "next-opening" && choices[i].generate && board.shots[i + 1]?.opening_frame) choices[i].next_opening = true;
        });
        render();
      };
    }
    bulkBar.hidden = !editing || board.shots.length < 2;
    const bulkNextOpening = bulkBar.querySelector('[data-bulk="next-opening"]');
    if (bulkNextOpening) bulkNextOpening.hidden = !board.shots.some((_, i) => board.shots[i + 1]?.opening_frame);
    // Rows are rebuilt; a focused checkbox or field is focused again in its new row.
    const focused = shots.contains(document.activeElement) && document.activeElement;
    const focusKey = focused && [focused.closest(".shot")?.dataset.index, focused.name];
    shots.replaceChildren(...board.shots.map((shot, i) => {
      const row = shotTemplate.cloneNode(true);
      row.dataset.index = i;
      row.querySelector("img").src = shot.opening_frame || shot.image;
      const choice = choices[i];
      const state = editing ? "" : board.run.items[i].state;
      row.dataset.state = state;
      const status = editing ? (shot.active ? "单镜任务进行中" : "") :
        state === "skipped" && choice.job ? (choice.external ? "沿用单镜任务" : "沿用成片") : labels[state];
      row.querySelector("strong").textContent = "镜 " + shotNumber(i) + (status ? " · " + status : "");
      const entry = clips[i]?.plan?.entry;
      row.querySelector("small").textContent = shot.start + "–" + shot.end + " 秒" + (entry ? " · " + entry : "");
      row.querySelector('[name="generate"]').after(shot.existing ? "重新生成" : "生成");
      for (const input of row.querySelectorAll('input[type="checkbox"]')) {
        input.setAttribute("aria-label", `镜 ${shotNumber(i)} ${input.parentElement.textContent}`);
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
    if (focusKey) shots.querySelector(`.shot[data-index="${focusKey[0]}"] [name="${focusKey[1]}"]`)?.focus({preventScroll:true});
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
      applyOutputDefaults(board.run);
      choices.forEach((choice, i) => { choice.generate = only.has(i) && !board.shots[i].active; });
      return render();
    }
    const restore = configure && saved && saved.run === board.run?.id && saved.state === board.state && saved.choices.length === board.shots.length;
    drafts.delete(draftKey);
    if (restore) { editing = true; choices = saved.choices; applyOutputDefaults(saved); }
    else if (board.run && !(configure && board.state === "done")) {editing = false; choices = board.run.items;}
    else { draft(); applyOutputDefaults(board.run); }
    render();
    if(opening && !editing){
      const index=choices.findIndex(row=>["running","failed","waiting_source","source_failed"].includes(row.state));
      shots.children[index]?.scrollIntoView({block:"nearest"});
      // 重拍选区 only configures a queue that is not running; say so instead of dropping it silently.
      if(only && board.state==="running")feedback("队列正在执行，这次选的镜头没有加入。可以先暂停队列，再重新配置。");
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
        seed_mode:$("seed-mode").value,
        shots:choices.map((shot, i) => {
          if (!shot.generate) return {...shot, next_opening:false, ending_seconds:0};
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
  $("secondary").onclick = async () => {
    const mode = $("secondary").dataset.mode;
    if (busy || !mode) return;
    busy = true; clearTimeout(timer); summary();
    try {
      load(await request("/" + board.run.id + "/" + mode, {}));
      if (dialog.open && board.state === "running") timer = setTimeout(refresh, 1000);
    } catch (e) {
      feedback(e.message);
    } finally { busy = false; summary(); }
  };
  $("reset").onclick = () => { drafts.delete(draftKey); draft(); applyOutputDefaults({}); render(); };
  $("history").onclick = () => {
    saveDraft();
    editing = false;
    choices = board.run.items;
    render();
    $("action").focus();
  };
  void refresh();
}

// Bookmarked links from the retired standalone batch page; the router sends them on to the director desk.
if (location.pathname === "/static/mv-batch.html") {
  const query = new URLSearchParams(location.search);
  location.replace("/#mv/" + encodeURIComponent(query.get("record") || "") + "?version=" + encodeURIComponent(query.get("version") || ""));
}
