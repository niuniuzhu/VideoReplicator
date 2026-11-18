const get = id => document.getElementById("mv-" + id);
const marks = {
  ready:'<path fill="currentColor" stroke="none" d="M6 3l14 9-14 9z"/>',
  idle:'<circle cx="12" cy="12" r="8"/>', queued:'<use href="#i-clock"/>',
  running:'<path d="M12 3a9 9 0 1 1-9 9"/>', failed:'<use href="#i-close"/>',
  interrupted:'<path d="M12 3 2 21h20z M12 9v5m0 2v2"/>', cancelled:'<path d="M5 12h14"/>'
};
function mark(kind, text = "") {
  return `<i data-mark="${kind}"${kind === "ready" && !text ? " data-single" : ""}><svg aria-hidden="true" viewBox="0 0 24 24">${marks[kind]}</svg>${text}</i>`;
}

const upscaleStates = ["running","queued","failed","interrupted","succeeded","cancelled"];
const upscaleLabels = {running:"处理中",queued:"排队中",failed:"失败",interrupted:"查询中断",succeeded:"已完成",cancelled:"已取消"};
function upscaleStatus(takes) {
  const details = [];
  let state, percent, running = 0;
  for (const [index, option] of Array.from(takes.options).entries()) {
    const take = takes.takes?.get(option.value);
    for (const job of take?.upscales || (take?.upscale ? [take.upscale] : [])) {
      const meta = job.request.remote_metadata;
      let kind = job.status;
      if (job.can_resume_query) kind = "interrupted";
      else if (kind === "running" && (meta?.remote_status === "queued" || job.progress === "远端排队中")) kind = "queued";
      if (!upscaleStates.includes(kind)) continue;
      const progress = meta?.progress_percent;
      let label = upscaleLabels[kind];
      if (kind === "running") {
        running++;
        percent = Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : null;
        if (percent != null) label += " " + percent + "%";
      }
      details.push(`V${takes.length-index} · ${Number(job.request.scale.toFixed(4))}× 超分${label}`);
      if (!state || upscaleStates.indexOf(kind) < upscaleStates.indexOf(state)) state = kind;
    }
  }
  if (!state) return {icon:"", details:""};
  let badge = "";
  if (state === "running") {
    const known = running === 1 && percent != null;
    const arc = known ? percent + " 100" : "12 21.333";
    badge = `<circle class="upscale-ring-track" cx="18.5" cy="17.5" r="4.5"/><circle cx="18.5" cy="17.5" r="4.5" fill="none" pathLength="100" stroke-dasharray="${arc}" transform="rotate(-90 18.5 17.5)"/>`;
  } else if (state !== "succeeded") {
    const glyph = {queued:"M18.5 14.5v3l2 1",failed:"M18.5 14.5v3.5m0 2v.1",
      interrupted:"M17 15.5v4m3-4v4",cancelled:"M16.5 17.5h4"}[state];
    badge = `<circle class="upscale-badge" cx="18.5" cy="17.5" r="5"/><path d="${glyph}"/>`;
  }
  return {state, icon:`<i data-mark="upscale" data-upscale-state="${state}"><svg aria-hidden="true" viewBox="0 0 24 24"><use href="#i-upscale"/>${badge}</svg></i>`,
    details:details.join("\n")};
}

export function createWorkspace(board, cards) {
  const output = get("output");
  let shell = output.closest(".mv-desk");
  if (!shell) {
    shell = document.createElement("div");
    shell.className = "mv-desk";
    output.before(shell);
    shell.append(output);
  }
  shell.querySelector("aside")?.remove();
  const rail = document.createElement("aside");
  rail.className = "mv-directory";
  rail.setAttribute("aria-label", "分镜目录");
  rail.innerHTML = '<header><h2>分镜目录</h2><select aria-label="筛选分镜"></select></header><p class="muted" data-summary></p><nav aria-label="选择工作分镜"></nav><p data-empty hidden>没有符合条件的分镜</p>';
  shell.prepend(rail);
  rail.querySelector("h2").textContent = "分镜目录 · " + board.clips.length;
  const filter = rail.querySelector("select");
  const labels = {idle:"待生成",queued:"排队中",running:"生成中",ready:"已有成片",failed:"失败",interrupted:"任务中断",cancelled:"已取消"};
  for (const [value,label] of Object.entries({all:"全部",...labels})) filter.add(new Option(label,value));
  const list = rail.querySelector("nav");
  const tip = document.createElement("div");
  tip.className = "mv-directory-tip";
  tip.popover = "manual";
  tip.setAttribute("aria-hidden","true"); // The row's accessible name already includes this detail.
  rail.append(tip);
  function showFocusTip(row) {
    if (!row.querySelector("[data-mark=upscale]") || !row.matches(":focus-visible")) return tip.hidePopover();
    tip.textContent = row.title;
    tip.showPopover({source:row});
  }
  list.addEventListener("focusin", event => showFocusTip(event.target));
  list.addEventListener("focusout", () => tip.hidePopover());
  rail.id = "mv-shot-directory";
  let toggle = get("directory-toggle");
  if (!toggle) {
    toggle = document.createElement("button");
    toggle.id = "mv-directory-toggle";
    toggle.className = "secondary";
    toggle.setAttribute("aria-controls",rail.id);
    get("jumps").after(toggle);
  }
  function expand(open) {
    rail.toggleAttribute("data-open",open);
    toggle.setAttribute("aria-expanded",String(open));
  }
  expand(false);
  toggle.onclick = () => {
    expand(!rail.hasAttribute("data-open"));
    if (rail.hasAttribute("data-open")) {
      rail.scrollIntoView({block:"nearest"});
      rows[current]?.scrollIntoView({block:"nearest",container:"nearest"});
      (rows[current] || filter).focus({preventScroll:true});
    }
  };
  rail.onkeydown = event => {
    if (event.key === "Escape") tip.hidePopover();
    if (event.key === "Escape" && rail.hasAttribute("data-open")) { expand(false); toggle.focus(); }
  };
  const rows = [];
  const storageKey = "mv-workspace-shot:" + board.record_id + ":" + board.number;
  let current = -1;
  let matches = [];
  const prev = get("jump-prev"), next = get("jump-next"), picker = get("jumps");
  prev.onclick = () => select(matches[matches.indexOf(current)-1]);
  next.onclick = () => select(matches[matches.indexOf(current)+1]);
  picker.onchange = () => select(matches.includes(picker.selectedIndex) ? picker.selectedIndex : matches[0] ?? -1);
  function updateToggle() {
    const position = matches.indexOf(current);
    prev.disabled = position <= 0;
    next.disabled = position < 0 || position === matches.length - 1;
    picker.selectedIndex = current;
    const row = rows[current];
    if (!row) {
      toggle.textContent = "分镜目录 ▾";
      toggle.setAttribute("aria-label","打开分镜目录，更改筛选");
      return;
    }
    toggle.innerHTML = `分镜 ${current+1}/${cards.length} ${row.lastElementChild.innerHTML} ▾`;
    toggle.setAttribute("aria-label","选择分镜，" + row.ariaLabel);
  }

  function update() {
    let ready = 0, attention = 0;
    matches = [];
    cards.forEach((card, index) => {
      const row = rows[index];
      const takes = card.querySelector("[data-history]");
      const hasVideo = takes.options.length > 0;
      const thumbnail = row.querySelector("img");
      const resolution = row.querySelector("[data-resolution-badge]");
      resolution.textContent = hasVideo ? ["V" + (takes.length - takes.selectedIndex), card.dataset.previewResolution].filter(Boolean).join(" · ") : "";
      resolution.hidden = !hasVideo || !resolution.textContent;
      resolution.title = card.dataset.previewDimensions || "";
      const clip = board.clips[index];
      const reference = (clip.image_overrides?.[clip.picture] || board.images?.[clip.picture - 1])?.url || "";
      const source = takes.value ? "/api/mv/records/" + encodeURIComponent(board.record_id) +
        "/frame-sources/" + encodeURIComponent(takes.value) + "/first_frame?thumbnail=true" : reference;
      if (thumbnail.dataset.source !== source || thumbnail.dataset.reference !== reference) {
        thumbnail.dataset.source = source;
        thumbnail.dataset.reference = reference;
        thumbnail.hidden = !source;
        row.toggleAttribute("data-reference", !!source && !takes.value);
        if (source) thumbnail.src = source;
        else thumbnail.removeAttribute("src");
      }
      const state = card.querySelector("[data-clip-status]").dataset.state;
      const recover = !card.querySelector("[data-recovery-toggle]").hidden;
      const problem = recover || ["failed","error"].includes(state);
      const feedback = card.querySelector("[data-clip-status]");
      const kind = ["running","queued"].includes(state) ? (feedback.dataset.queued === "true" ? "queued" : "running")
        : recover ? "interrupted" : ({failed:"failed",error:"failed",cancelled:"cancelled",loading:"running"})[state] || (hasVideo ? null : "idle");
      const label = labels[kind];
      const status = row.lastElementChild;
      const upscale = upscaleStatus(takes);
      const icons = (kind ? mark(kind) : "") + (upscale.state === "succeeded" ? "" : upscale.icon);
      if (status.dataset.icons !== icons) { status.innerHTML = icons; status.dataset.icons = icons; }
      row.title = [row.dataset.description, formatClipTime(clip.start), hasVideo && takes.length+" 版成片", hasVideo && card.dataset.previewDimensions, kind && (feedback.textContent || label), upscale.details].filter(Boolean).join(" · ");
      row.ariaLabel = "分镜 " + (index+1) + "，" + row.title;
      if (row === document.activeElement && tip.matches(":popover-open")) showFocusTip(row);
      row.hidden = filter.value !== "all" && !(filter.value === "ready" && hasVideo)
        && !(filter.value === kind && state !== "loading");
      ready += Number(hasVideo);
      attention += Number(problem);
      if (!row.hidden) matches.push(index);
    });
    rail.querySelector("[data-summary]").textContent = filter.value === "all"
      ? cards.length + " 镜 · " + ready + " 镜有成片" + (attention ? " · " + attention + " 镜待处理" : "")
      : "显示 " + matches.length + " / " + cards.length + " 镜";
    rail.querySelector("[data-summary]").hidden = filter.value === "all" && ready === cards.length && !attention;
    rail.querySelector("[data-empty]").hidden = matches.length > 0;
    if (!matches.includes(current)) select(matches[0] ?? -1);
    updateToggle();
  }
  filter.onchange = update;

  function select(i) {
    if (i === undefined || i === current) return;
    if (current >= 0) {
      const previous = cards[current];
      previous.querySelector("[data-sequence][aria-expanded=true]")?.click();
      const tray = previous.nextElementSibling;
      if (!tray.hidden) tray.querySelector("header button").click();
      previous.querySelectorAll("video").forEach(video => video.pause());
    }
    current = i;
    if (i >= 0) {
      const video = cards[i].querySelector(".mv-desk-player video");
      video.preload = "auto";
      video.currentTime = 0;
    }
    cards.forEach((card, index) => {
      card.hidden = index !== i;
      rows[index].setAttribute("aria-current", index === i ? "true" : "false");
    });
    if (i >= 0) {
      rows[i].scrollIntoView({block:"nearest",container:"nearest"});
      try { sessionStorage.setItem(storageKey, String(i)); } catch {}
    }
    updateToggle();
  }
  return {
    mount(index, card, player, prompt) {
      const row = document.createElement("button");
      row.type = "button";
      row.innerHTML = `<b></b><span class="mv-shot-cover">${icon("video")}<img alt="" width="256" height="144" loading="lazy" decoding="async" hidden><em>参考图</em><span data-resolution-badge hidden></span></span><time></time><small></small>`;
      const thumbnail = row.querySelector("img");
      thumbnail.onerror = () => {
        const reference = thumbnail.dataset.reference;
        if (reference && thumbnail.getAttribute("src") !== reference) {
          row.setAttribute("data-reference", "");
          thumbnail.src = reference;
        } else {
          thumbnail.hidden = true;
          row.removeAttribute("data-reference");
        }
      };
      row.firstElementChild.textContent = String(index + 1).padStart(2,"0");
      const clip = board.clips[index];
      const opening = clip.plan?.opening || clip.plan?.action || clip.plan?.reason || clip.prompt || "";
      const description = opening.trim().split(/[，。；;\n]/u, 1)[0] || "参考图 " + clip.picture;
      const shotSummary = card.querySelector(".mv-cut-reason summary");
      if (shotSummary) {
        shotSummary.querySelector("span").textContent = description;
        shotSummary.title = description;
      }
      row.dataset.description = description;
      const caption = document.createElement("span");
      caption.className = "mv-shot-caption";
      caption.textContent = description.replace(/^[\d. ––-]+s?:\s*|<Picture \d+>/gi,"").trim() || description;
      row.insertBefore(caption,row.lastElementChild);
      row.querySelector("time").textContent = formatClipTime(clip.start);
      row.querySelector("time").title = formatClipTime(clip.start);
      row.onclick = () => {
        select(index);
        if (rail.hasAttribute("data-open")) { expand(false); toggle.focus(); }
      };
      list.append(row);
      rows.push(row);
      player.classList.add("mv-desk-player");
      player.hidden = false;
      const actions = card.querySelector(".mv-history-actions");
      card.querySelector(".mv-inline-sequence").before(player);
      const excerpt = document.createElement("p");
      excerpt.className = "mv-desk-excerpt";
      excerpt.textContent = description.replace(/^#+\s*/,"");
      const reference = (clip.image_overrides?.[clip.picture] || board.images?.[clip.picture-1])?.url;
      if (reference) {
        const image = document.createElement("img");
        image.alt = "本镜参考图";
        image.src = reference;
        excerpt.prepend(image);
      }
      actions.before(excerpt);
      card.querySelector("[data-history]").addEventListener("change", update);
      card.addEventListener("previewresolution", update);
    },
    restore() {
      let saved = 0;
      try { saved = Number(sessionStorage.getItem(storageKey)); } catch {}
      select(cards[saved] ? saved : cards.length ? 0 : -1);
      update();
      requestAnimationFrame(() => rows[current]?.scrollIntoView({block:"nearest",container:"nearest"}));
    },
    update
  };
}
