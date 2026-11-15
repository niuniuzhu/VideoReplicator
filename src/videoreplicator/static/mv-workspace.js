const get = id => document.getElementById("mv-" + id);
const marks = {
  ready:'<path fill="currentColor" stroke="none" d="M6 3l14 9-14 9z"/>',
  idle:'<circle cx="12" cy="12" r="8"/>', queued:'<use href="#i-clock"/>',
  running:'<path d="M12 3a9 9 0 1 1-9 9"/>', failed:'<use href="#i-close"/>',
  interrupted:'<path d="M12 3 2 21h20z M12 9v5m0 2v2"/>', cancelled:'<path d="M5 12h14"/>'
};
function mark(kind, text = "") {
  return `<i data-mark="${kind}"><svg aria-hidden="true" viewBox="0 0 24 24">${marks[kind]}</svg>${text}</i>`;
}

export function createWorkspace(board, cards) {
  const output = get("output");
  get("title").parentElement.append(get("materials"));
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
  const filter = rail.querySelector("select");
  const labels = {idle:"待生成",queued:"排队中",running:"生成中",ready:"已有成片",failed:"失败",interrupted:"任务中断",cancelled:"已取消"};
  for (const [value,label] of Object.entries({all:"全部",...labels})) filter.add(new Option(label,value));
  const list = rail.querySelector("nav");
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
      (rows[current] || filter).focus({preventScroll:true});
    }
  };
  rail.onkeydown = event => {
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
      const state = card.querySelector("[data-clip-status]").dataset.state;
      const recover = !card.querySelector("[data-recovery-toggle]").hidden;
      const problem = recover || ["failed","error"].includes(state);
      const feedback = card.querySelector("[data-clip-status]");
      const kind = ["running","queued"].includes(state) ? (feedback.dataset.queued === "true" ? "queued" : "running")
        : recover ? "interrupted" : ({failed:"failed",error:"failed",cancelled:"cancelled",loading:"running"})[state] || (hasVideo ? null : "idle");
      const label = labels[kind];
      const status = row.lastElementChild;
      const icons = (hasVideo ? mark("ready",takes.length > 1 ? takes.length : "") : "") + (kind ? mark(kind,kind === "running" ? feedback.dataset.percent || "" : "") : "");
      if (status.dataset.icons !== icons) { status.innerHTML = icons; status.dataset.icons = icons; }
      row.title = [hasVideo && takes.length+" 版成片", kind && (feedback.textContent || label)].filter(Boolean).join(" · ");
      row.ariaLabel = "分镜 " + (index+1) + "，" + row.children[1].textContent + "，" + row.title;
      row.hidden = filter.value !== "all" && !(filter.value === "ready" && hasVideo)
        && !(filter.value === kind && state !== "loading");
      ready += Number(hasVideo);
      attention += Number(problem);
      if (!row.hidden) matches.push(index);
    });
    rail.querySelector("[data-summary]").textContent = filter.value === "all"
      ? cards.length + " 镜 · " + ready + " 镜有成片" + (attention ? " · " + attention + " 镜待处理" : "")
      : "显示 " + matches.length + " / " + cards.length + " 镜";
    rail.querySelector("[data-empty]").hidden = matches.length > 0;
    if (!matches.includes(current)) select(matches[0] ?? -1);
    updateToggle();
  }
  filter.onchange = update;

  function select(i) {
    if (i === undefined || i === current) return;
    if (current >= 0) {
      const previous = cards[current];
      const tray = previous.nextElementSibling;
      if (!tray.hidden) tray.querySelector("header button").click();
      previous.querySelectorAll("video").forEach(video => video.pause());
    }
    current = i;
    if (i >= 0) cards[i].querySelector(".mv-desk-player video").preload = "auto";
    cards.forEach((card, index) => {
      card.hidden = index !== i;
      rows[index].setAttribute("aria-current", index === i ? "true" : "false");
    });
    if (i >= 0) {
      try { sessionStorage.setItem(storageKey, String(i)); } catch {}
    }
    updateToggle();
  }
  return {
    mount(index, card, player, prompt) {
      const row = document.createElement("button");
      row.type = "button";
      row.innerHTML = "<b></b><span></span><small></small>";
      row.firstElementChild.textContent = String(index + 1).padStart(2,"0");
      row.children[1].textContent = board.clips[index].plan?.entry || "分镜 " + (index + 1);
      row.onclick = () => {
        select(index);
        if (rail.hasAttribute("data-open")) { expand(false); toggle.focus(); }
      };
      list.append(row);
      rows.push(row);
      player.classList.add("mv-desk-player");
      player.hidden = false;
      const actions = card.querySelector(".mv-history-actions");
      const adopted = document.createElement("span");
      adopted.className = "mv-desk-adopted muted";
      adopted.hidden = true;
      card.querySelector(".mv-take-picker").append(adopted);
      const download = actions.querySelector("[data-download]");
      download.querySelector("span").remove();
      actions.querySelector("[popovertarget]").before(download);
      actions.before(player);
      const excerpt = document.createElement("p");
      excerpt.className = "mv-desk-excerpt";
      excerpt.textContent = prompt.querySelector("pre").textContent;
      actions.before(excerpt);
      card.querySelector("[data-history]").addEventListener("change", update);
    },
    restore() {
      let saved = 0;
      try { saved = Number(sessionStorage.getItem(storageKey)); } catch {}
      select(cards[saved] ? saved : cards.length ? 0 : -1);
      update();
    },
    update
  };
}
