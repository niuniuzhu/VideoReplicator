import {esc, shotNumber, time} from "./ui.js";
import {post} from "./http.js";
import {badge, confirmDelete, notice, state} from "./app.js";
import {img, holdPage} from "./mv2-forms.js";

// 分镜: the shot list as a grid of shots — the picture each shot opens on, its span of the song,
// its plan and prompt. A shot can get a first frame made from its reference pictures; takes that
// name no first frame of their own then start from it. Each card's 去拍摄 link opens the shot in 拍摄.
const STATE = {done: "已有成片", old: "用的旧图 · 可重拍", failed: "生成失败", running: "生成中"};
const RATIOS = [["16:9", "横 16:9"], ["9:16", "竖 9:16"], ["1:1", "方 1:1"]];

export function showStoryboard(view, p, tree, n, {url, post, current, reload, boardCutState, onBoardCutUpdate, onCutFinished}) {
  let board = p.boards[n - 1], revision = p.updated, running = false, stopping = false;
  const isCutting = () => boardCutState?.()?.state === "running" || p.running?.label === "切分镜";
  const cuttingNow = isCutting();
  const prompt = text => (text || "").replace(/<Picture (\d+)>/g, "图 $1").replace(/\s+/g, " ").trim();
  const missing = () => board.clips.flatMap((clip, i) => clip.opening_frame ? [] : [i]);
  const picture = (clip, i) => {
    const frame = clip.opening_frame, ref = board.refs[clip.picture - 1];
    if (frame?.asset && !frame.asset.missing)
      return `${img(frame.asset).replace(' loading="lazy"', ' decoding="async"')}<figcaption class="studio-shot-frame">首帧</figcaption>`;
    // Without a first frame the card shows its main reference, dimmed and labelled, so a
    // character sheet is not mistaken for the shot's picture.
    return ref?.asset ? `${img(ref.asset).replace(' loading="lazy"', ' decoding="async" data-ref-stand-in')}<figcaption class="studio-shot-frame is-ref">参考图 · 还没有首帧</figcaption>`
      : '<span class="studio-shot-blank">没有参考图</span>';
  };
  const frameActions = (clip, i) => `<button type="button" class="secondary" data-frame="${i}">${clip.opening_frame ? "重新生成首帧" : "生成首帧"}</button>
    ${clip.opening_frame ? `<button type="button" class="text-button" data-frame-remove="${i}">不用首帧</button>` : ""}`;
  view.innerHTML = `<p class="studio-line-note is-running" data-cut-running role="status" ${cuttingNow ? "" : "hidden"}>
      <span class="v2-spinner is-sm" aria-hidden="true"></span>
      <span>正在后台切分新分镜… 完成后会自动切换到新分镜，当前分镜可继续浏览。</span></p>
    ${tree.stale(n) ? `<p class="studio-line-note is-warn"><svg aria-hidden="true"><use href="#i-alert"/></svg>
      <span>切镜之后，参考图又换过。已拍的镜头不受影响；想让所有镜头用新图，可以重新切镜。</span>
      ${cuttingNow ? '<button type="button" class="secondary" disabled>正在切分镜…</button>' : `<a class="secondary" href="${esc(url("storyboard/" + n + "?cut=1"))}">重新切镜</a>`}</p>` : ""}
    <div class="studio-frame-bar">
      <p>首帧按镜头的参考图和设定画出，拍摄时作为视频的起始画面。</p>
      <label>画幅<select data-frame-ratio>${RATIOS.map(([v, l]) => `<option value="${v}" ${v === (board.frame_ratio || "16:9") ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <button type="button" class="secondary" data-frames-all></button>
      <span role="status" data-frames-status></span></div>
    <ol class="studio-storyboard">${board.clips.map((clip, i) => {
      const ref = board.refs[clip.picture - 1];
      const span = clip.end - clip.start;
      // Same title rule as the shooting timeline: the opening clause of the shot's plan.
      const opening = clip.plan?.opening || clip.plan?.action || clip.plan?.reason || clip.prompt || "";
      const title = opening.trim().split(/[，。；;\n]/u, 1)[0] || "参考图 " + clip.picture;
      return `<li><article class="studio-shot-card" aria-labelledby="shot-card-${i}" data-shot-card="${i}">
        <figure>${picture(clip, i)}</figure>
        <header><b>${shotNumber(i)}</b><span id="shot-card-${i}" title="${esc(title)}">${esc(title)}</span></header>
        <span class="studio-shot-state" data-shot-state="${i}" hidden></span>
        <small><button type="button" class="text-button v2-cue-time" data-time="${clip.start}" title="从此处试听原曲">${time(clip.start)}–${time(clip.end)}</button> · ${span.toFixed(1)} 秒${clip.plan?.entry ? " · " + esc(clip.plan.entry) : ""}${ref ? " · 主参考 图 " + clip.picture + " " + esc(ref.name) : ""}</small>
        <p id="shot-prompt-${i}">${esc(prompt(clip.prompt))}</p>
        <span role="status" class="studio-shot-note" data-frame-status="${i}"></span>
        <footer><button type="button" class="text-button" data-expand aria-expanded="false" aria-controls="shot-prompt-${i}" hidden>展开全文</button>
          <span class="studio-shot-frame-actions" data-frame-actions="${i}">${frameActions(clip, i)}</span>
          <a href="${esc(url("board/" + n + "/" + (i + 1)))}" aria-label="去拍摄镜 ${i + 1}">去拍摄<svg aria-hidden="true"><use href="#i-next"/></svg></a></footer></article></li>`;
    }).join("")}</ol>`;
  const all = view.querySelector("[data-frames-all]"), allStatus = view.querySelector("[data-frames-status]");
  const cutBanner = view.querySelector("[data-cut-running]");
  onBoardCutUpdate?.(() => {
    const stillCutting = isCutting();
    if (cutBanner) cutBanner.hidden = !stillCutting;
    if (!stillCutting) onCutFinished?.();
  });
  const ratio = view.querySelector("[data-frame-ratio]");
  const card = i => view.querySelector(`[data-shot-card="${i}"]`);
  const paintBar = () => {
    const left = missing().length;
    all.textContent = running
      ? (stopping ? "正在停止…" : "停止")
      : left ? `为其余 ${left} 个镜头生成首帧` : `按当前画幅重新生成全部首帧（${board.clips.length}）`;
    all.disabled = stopping;
    all.classList.toggle("primary", !running && left === board.clips.length);
    all.classList.toggle("secondary", running || left !== board.clips.length);
    view.querySelectorAll("[data-frame],[data-frame-remove]").forEach(button => button.disabled = running);
  };
  const paintCard = i => {
    const clip = board.clips[i];
    card(i).querySelector("figure").innerHTML = picture(clip, i);
    card(i).querySelector("[data-frame-actions]").innerHTML = frameActions(clip, i);
  };
  const adopt = updated => { board = updated.boards[n - 1]; revision = updated.updated; p = updated; };
  async function generate(i) {
    const status = card(i).querySelector("[data-frame-status]");
    status.textContent = "正在生成首帧，约需半分钟…";
    try {
      adopt(await post(`boards/${n}/shots/${i + 1}/first-frame`, {ratio: ratio.value}));
      if (!current()) return false;
      status.textContent = "";
      paintCard(i);
      return true;
    } catch (error) {
      status.textContent = "首帧生成失败：" + error.message;
      return false;
    }
  }
  paintBar();
  // The prompt shows three lines; a card whose prompt runs longer can open in place.
  for (const shot of view.querySelectorAll(".studio-shot-card")) {
    const text = shot.querySelector("p");
    shot.querySelector("[data-expand]").hidden = text.scrollHeight <= text.clientHeight + 1;
  }
  all.onclick = async () => {
    if (running) { stopping = true; paintBar(); return; }
    const left = missing();
    const runBatch = async queue => {
      running = true; stopping = false; paintBar();
      const release = holdPage();
      let made = 0, failed = 0;
      try {
        for (const [k, i] of queue.entries()) {
          if (stopping || !current()) break;
          allStatus.textContent = `正在生成第 ${k + 1} / ${queue.length} 个首帧…`;
          if (await generate(i)) made++; else failed++;
        }
      } finally { release(); }
      running = stopping = false;
      if (!current()) {
        // The queue runs on this page only; leaving it stops after the frame in progress, so say what is left.
        const left = queue.length - made - failed;
        if (left) notice(`已离开分镜页，首帧批量生成已停止：生成 ${made} 个${failed ? `，失败 ${failed} 个` : ""}，还有 ${left} 个未生成。回到分镜页可继续。`);
        return;
      }
      allStatus.textContent = `已生成 ${made} 个首帧` + (failed ? `，${failed} 个失败，可在对应镜头重试` : "");
      paintBar();
    };
    if (!left.length) {
      confirmDelete(
        "重新生成全部首帧",
        `将按「${ratio.options[ratio.selectedIndex]?.textContent || ratio.value}」重新生成全部 ${board.clips.length} 个镜头的首帧，旧首帧仍会保留在资产库中。`,
        () => { void runBatch(board.clips.map((_, i) => i)); return {message: "已开始重新生成全部首帧"}; },
        "开始重新生成",
        "取消",
        "primary",
      );
      return;
    }
    if (left.length === 1) return void runBatch(left);
    confirmDelete(`为其余 ${left.length} 个镜头生成首帧？`,
      `将按「${ratio.options[ratio.selectedIndex]?.textContent || ratio.value}」逐个生成 ${left.length} 张首帧（每张一次图片生成调用）。生成在本页进行，离开分镜页会停下，已生成的会保留。`,
      () => { void runBatch(left); return {message: ""}; }, "开始生成", "取消", "primary");
  };
  view.querySelector(".studio-storyboard").addEventListener("click", async event => {
    const expand = event.target.closest("[data-expand]");
    if (expand) {
      const open = expand.closest(".studio-shot-card").classList.toggle("is-open");
      expand.setAttribute("aria-expanded", String(open));
      expand.textContent = open ? "收起" : "展开全文";
      return;
    }
    const make = event.target.closest("[data-frame]"), drop = event.target.closest("[data-frame-remove]");
    if (make) {
      const i = Number(make.dataset.frame);
      const run = async () => {
        running = true; paintBar();
        await generate(i);
        running = false;
        if (current()) paintBar();
      };
      // Replacing a frame spends a picture generation; the first one for a shot needs no question.
      if (!board.clips[i].opening_frame) return void run();
      confirmDelete("重新生成镜 " + shotNumber(i) + " 的首帧？",
        `将按「${ratio.options[ratio.selectedIndex]?.textContent || ratio.value}」生成一张新首帧（一次图片生成调用）并替换当前首帧，旧首帧仍保留在资产库中。`,
        () => { void run(); return {message: ""}; }, "重新生成", "取消", "primary");
    } else if (drop) {
      const i = Number(drop.dataset.frameRemove);
      confirmDelete(
        "移除镜头首帧",
        `确认取消「镜 ${shotNumber(i)}」的首帧绑定吗？原图仍会保留在资产库中。`,
        async () => {
          try {
            adopt(await post(`boards/${n}/shots/${i + 1}/first-frame?expected=${encodeURIComponent(p.updated || revision)}`, undefined, "DELETE"));
            if (!current()) return {message: "已移除首帧"};
            paintCard(i); paintBar();
            return {message: "已移除首帧"};
          } catch (error) {
            card(i).querySelector("[data-frame-status]").textContent = error.message;
            if (/已更新|刷新/.test(error.message)) reload();
            throw error;
          }
        },
        "不用首帧",
      );
    }
  });
  // Images replaced since a video was made: their earlier versions are in the image history.
  const replaced = post("boards/" + n + "/workspace", {}).then(record =>
    new Set(Object.values(record.snapshot.image_history || {}).flat().map(image => image.url))).catch(() => new Set());
  return {
    async progress(known) {
      const old = await replaced;
      for (const badge of view.querySelectorAll("[data-shot-state]")) {
        const i = Number(badge.dataset.shotState);
        const stale = known.used.get(i)?.urls.some(u => old.has(u));
        const state = known.shots.running.has(i) ? "running" : known.shots.done.has(i) ? (stale ? "old" : "done") : known.shots.failed.has(i) ? "failed" : "";
        badge.hidden = !state;
        badge.dataset.state = state;
        badge.textContent = STATE[state] || "";
      }
    },
  };
}
