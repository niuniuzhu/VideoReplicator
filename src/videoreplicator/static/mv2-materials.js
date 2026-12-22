import {esc, readFileDataURL, shotNumber, time} from "./ui.js";
import {api, sendJSON} from "./http.js";
import {notice} from "./app.js";
import {link} from "./mv2-forms.js";
import {scriptSlots} from "./mv2-script.js";

// The shooting page's material bin: the board version's shared reference images
// (Picture 1…N). It is the inspector's second tab (本镜 | 素材): most of the time only
// the images the shot's prompt names matter, and those are listed on the 本镜 tab.
// Choosing a material swaps the viewer and the inspector to it; choosing a shot swaps
// them back.
const typeOf = ref => [ref.subject_type || ref.category, ref.layout].filter(Boolean).join(" · ");

export function picturesOf(clip) {
  const prompt = clip.revisions?.at(-1) || clip.prompt || "";
  const numbers = new Set([clip.picture, ...[...prompt.matchAll(/<Picture (\d+)>/g)].map(m => Number(m[1]))]);
  for (const n of clip.excluded_images || []) numbers.delete(n);
  return [...numbers].filter(Boolean).sort((a, b) => (a === clip.picture ? -1 : b === clip.picture ? 1 : a - b));
}

function describe(ref) {
  const [prompt = "", ...rest] = (ref.description || ref.asset?.instruction || "").trim().split(/\r?\n\s*\r?\n/);
  return {prompt: prompt.trim(), framing: rest.join("\n\n").trim()};
}

export function mountMaterials(desk, p, board, v, snapshot, {url}, signal) {
  const refs = board.refs;
  let images = snapshot.images, clips = snapshot.clips, history = snapshot.image_history || {}, shot = 0, open = 0, api;
  const slots = scriptSlots(p, board.script);
  const slotOf = ref => slots.findIndex(s => ref.slot_id ? s.slot_id === ref.slot_id : s.name === ref.name);
  const imageOf = (n, clip) => (clip?.image_overrides?.[n] || images[n - 1])?.url || "";
  // Every shot receives all shared images unless it replaced or removed one,
  // matching mv_clip.clip_inputs and the shared-image replacement on the server.
  const usesOf = n => clips.map((clip, i) => ({clip, i}))
    .filter(({clip}) => !clip.image_overrides?.[n] && !clip.excluded_images?.includes(n));
  // What the model receives for a shot: every shared image it did not remove,
  // plus its own extra images — not only the ones its prompt names.
  const sentOf = clip => refs.filter((_, j) => !clip.excluded_images?.includes(j + 1)).length
    + picturesOf(clip).filter(n => !refs[n - 1]).length;

  // 本镜 | 素材: the same two tabs head each shot's inspector and the bin that covers it.
  const tabs = here => `<div class="studio-insp-tabs" role="tablist" aria-label="检视器">${[["shot", "本镜"], ["bin", "素材 · " + refs.length]].map(([key, label]) =>
    `<button type="button" role="tab" data-insp-tab="${key}" aria-selected="${key === here}" tabindex="${key === here ? 0 : -1}">${label}</button>`).join("")}</div>`;
  const setTab = (key, focus) => {
    if (key === "bin") desk.dataset.inspector = "bin"; else delete desk.dataset.inspector;
    // The shot panel's own tabs stay in view on a phone, where the bin opens below them.
    desk.querySelectorAll("#mv-output .studio-insp-tabs [data-insp-tab]").forEach(tab => {
      tab.setAttribute("aria-selected", String(tab.dataset.inspTab === key));
      tab.tabIndex = tab.dataset.inspTab === key ? 0 : -1;
    });
    if (!focus) return;
    const scope = key === "bin" ? bin : desk.querySelector("#mv-output > article:not([hidden]) .studio-shot-panel");
    scope?.querySelector(`[data-insp-tab="${key}"]`)?.focus({preventScroll: true});
  };
  desk.querySelector(":scope > .studio-bin")?.remove();
  desk.querySelector(":scope > .studio-material")?.remove();
  const bin = document.createElement("aside");
  bin.className = "studio-bin";
  bin.setAttribute("aria-label", "分镜素材");
  const needs = p.scripts[board.script - 1]?.document?.references?.length;
  bin.innerHTML = `<header>${tabs("bin")}
      <button type="button" class="icon-button" popovertarget="studio-bin-menu" aria-label="素材操作" title="素材操作"><svg aria-hidden="true"><use href="#i-more"/></svg></button></header>
    <div id="studio-bin-menu" popover class="studio-bin-menu">
      ${link(url("refs?v=" + board.script), "参考图")}${link(url("storyboard/" + v + "?cut=1"), "重新切镜")}${needs ? link(url("refs?v=" + board.script + "&filter=needs"), "按剧本补图") : ""}</div>
    <p class="studio-bin-hint" aria-live="polite"></p>
    <div class="studio-bin-list">${refs.map((ref, i) => `<button type="button" class="studio-bin-item" data-material="${i + 1}" aria-pressed="false" title="图 ${i + 1} · ${esc(ref.name)}">
      <span class="studio-bin-thumb"><img alt="" data-material-image="${i + 1}"><b>${i + 1}</b><em hidden>主</em></span>
      <span class="studio-bin-name">${esc(ref.name)}</span><small>${esc(typeOf(ref))}</small></button>`).join("")}</div>`;
  const material = document.createElement("section");
  material.className = "studio-material";
  material.setAttribute("aria-label", "素材详情");
  desk.append(bin, material);
  const menu = bin.querySelector("[popover]");
  menu.addEventListener("toggle", event => {
    if (event.newState !== "open") return;
    const rect = bin.querySelector("[popovertarget]").getBoundingClientRect();
    menu.style.left = Math.max(8, rect.left) + "px";
    menu.style.top = rect.bottom + 4 + "px";
  }, {signal});

  function paintImages() {
    for (const image of desk.querySelectorAll("[data-material-image]")) {
      const src = imageOf(Number(image.dataset.materialImage));
      if (src && image.getAttribute("src") !== src) image.src = src;
    }
    for (const image of desk.querySelectorAll("[data-shot-material]")) {
      const [i, n] = image.dataset.shotMaterial.split("/").map(Number);
      const src = imageOf(n, clips[i]);
      if (src && image.getAttribute("src") !== src) image.src = src;
    }
  }

  // Each shot inspector lists the materials its prompt uses.
  function paintShotMaterials() {
    desk.querySelectorAll("#mv-output > article").forEach((card, i) => {
      const clip = clips[i];
      const panel = card.querySelector(".studio-shot-panel");
      if (!clip || !panel) return;
      if (!panel.querySelector(":scope > .studio-insp-tabs")) panel.insertAdjacentHTML("afterbegin", tabs(desk.dataset.inspector === "bin" ? "bin" : "shot"));
      let section = panel.querySelector(".studio-shot-materials");
      const numbers = picturesOf(clip);
      const sent = sentOf(clip);
      const frame = clip.first_frame?.planned ? clip.first_frame : null;
      const signature = numbers.join() + "/" + sent + "/" + (frame?.url || "");
      if (section?.dataset.signature === signature) return;
      section?.remove();
      section = document.createElement("section");
      section.className = "studio-shot-materials";
      section.dataset.signature = signature;
      const extraSent = sent > numbers.length ? `（共发 ${sent} 张）` : "";
      const frameTile = frame
        ? `<a class="studio-shot-first-tile" href="${esc(url("storyboard/" + v))}" title="首帧 · 点击去分镜页更换或不用"><span class="studio-bin-thumb"><img alt="镜 ${shotNumber(i)} 首帧" src="${esc(frame.url)}"><b class="is-first">首帧</b></span><span>首帧</span></a>`
        : "";
      const refTiles = numbers.map(n => {
        const thumb = `<span class="studio-bin-thumb"><img alt="" data-shot-material="${i}/${n}"><b>${n}</b></span>`;
        if (!refs[n - 1]) return `<span class="studio-shot-extra" title="图 ${n} 是本镜专用参考图，在镜头编辑器中管理">${thumb}<span>图 ${n}</span></span>`;
        const own = clip.image_overrides?.[n] ? "专用·" : "";
        const title = `查看图 ${n} · ${refs[n - 1].name}${n === clip.picture ? "（主参考）" : ""}`;
        return `<button type="button" data-material="${n}" title="${esc(title)}">${thumb}<span>${own}${esc(refs[n - 1].name)}</span></button>`;
      }).join("");
      section.innerHTML = `<header class="studio-shot-mat-head"><h4>输入素材</h4><small class="muted">${numbers.length} 张参考图${extraSent}${frame ? " · 含首帧" : ""}</small></header>
        <div class="studio-shot-mat-strip">${frameTile}${refTiles}</div>`;
      panel.querySelector(".clip-heading")?.after(section);
    });
  }

  // While a material is open, the timeline keeps only the shots using it bright.
  function paintTimeline() {
    const directory = desk.querySelector(".mv-directory");
    if (!directory) return;
    const using = open ? usesOf(open).map(u => u.i) : [];
    directory.toggleAttribute("data-material-focus", !!open);
    directory.querySelectorAll("nav button").forEach((row, i) => row.classList.toggle("is-material-use", using.includes(i)));
  }

  function paintBin() {
    const clip = clips[shot];
    const used = open ? [] : clip ? picturesOf(clip) : [];
    for (const item of bin.querySelectorAll("[data-material]")) {
      const n = Number(item.dataset.material);
      item.setAttribute("aria-pressed", String(n === open));
      item.classList.toggle("is-used", used.includes(n));
      item.querySelector("em").hidden = open || clip?.picture !== n;
    }
    bin.querySelector(".studio-bin-hint").textContent = open
      ? "用在 " + usesOf(open).length + " 个镜头"
      : clip ? "镜 " + shotNumber(shot) + " 点名 " + used.length + " 张 · 发送 " + sentOf(clip) + " 张" : "";
  }

  function showMaterial(n, trigger, focus = true) {
    open = n;
    viewing = null;
    const ref = refs[n - 1], uses = usesOf(n), {prompt, framing} = describe(ref);
    const slot = slotOf(ref);
    material.innerHTML = `<div class="studio-stage"><img data-stage-image data-material-image="${n}" alt="${esc(ref.name)}"></div>
      <div class="studio-shot-panel">
        <button type="button" class="text-button studio-material-back" data-material-back><svg aria-hidden="true"><use href="#i-back"/></svg>返回镜 ${shotNumber(shot)}</button>
        <header><h3>${esc(ref.name)}</h3><p class="muted">图 ${n} · ${esc(typeOf(ref) || "参考图")}${ref.aspect_ratio ? " · " + esc(ref.aspect_ratio) : ""}</p></header>
        <div class="v2-tools"><button type="button" class="secondary" data-material-replace ${api ? "" : "disabled"}><svg aria-hidden="true"><use href="#i-refresh"/></svg>替换本版共用图</button>
          ${link(url((slot >= 0 ? "refs/" + (slot + 1) : "refs") + "?v=" + board.script), slot >= 0 ? "到槽位 " + (slot + 1) + " 重新生成 ›" : "管理素材槽位 ›")}</div>
        ${(history[n] || []).length ? `<section><h4>替换记录 · ${history[n].length}</h4><p class="muted">点一张查看，可以恢复为本版共用图。</p>
          <div class="studio-material-history"><button type="button" data-material-version="current" aria-pressed="true"><img alt="" data-material-image="${n}"><span>当前</span></button>
          ${history[n].map((item, i) => `<button type="button" data-material-version="${i}" aria-pressed="false" title="${esc(item.name)}"><img alt="" src="${esc(item.url)}"><span>${i ? "替换前 " + (history[n].length - i) : "原图"}</span></button>`).join("")}</div>
          <div class="v2-tools" data-material-restore-bar hidden><button type="button" class="secondary" data-material-restore>恢复这张为本版共用图</button><span role="status"></span></div></section>` : ""}
        <section><h4>用到这张的镜头 · ${uses.length}</h4><p class="muted">这些镜头生成时都会带上这张共用图，替换后需要重新生成视频；已换成本镜专用图或移除此图的镜头不受影响。</p>
          <div class="studio-material-uses">${uses.map(({clip, i}) => `<button type="button" data-material-shot="${i}">
            <img alt="" data-shot-material="${i}/${clip.picture}"><span><b>镜 ${shotNumber(i)}</b> ${esc(desk.querySelectorAll(".mv-directory nav button")[i]?.dataset.description || "")}
            <small>${time(clip.start)} – ${time(clip.end)}</small></span>${clip.picture === n ? '<span class="badge">主参考</span>' : ""}</button>`).join("") || '<p class="muted">本版没有镜头用到这张图。</p>'}</div></section>
        ${prompt ? `<section><h4>生图提示词</h4><p class="v2-prose">${esc(prompt)}</p>${framing ? `<details><summary>构图要求</summary><p class="v2-prose">${esc(framing)}</p></details>` : ""}</section>` : ""}
      </div>`;
    desk.dataset.material = n;
    paintImages();
    paintBin();
    paintTimeline();
    if (!focus) return;
    if (trigger?.closest(".studio-bin")) trigger.focus({preventScroll: true});
    else material.querySelector("[data-material-back]").focus({preventScroll: true});
  }

  function closeMaterial(focusShot) {
    if (!open) return;
    open = 0;
    delete desk.dataset.material;
    material.replaceChildren();
    paintBin();
    paintTimeline();
    if (focusShot) desk.querySelectorAll(".mv-directory nav button")[shot]?.focus({preventScroll: true});
  }

  // Viewing an earlier image of this slot; restoring re-uploads it as the shared image.
  let viewing = null;
  function viewVersion(button) {
    const index = button.dataset.materialVersion;
    viewing = index === "current" ? null : history[open][Number(index)];
    for (const option of material.querySelectorAll("[data-material-version]")) option.setAttribute("aria-pressed", String(option === button));
    const stage = material.querySelector("[data-stage-image]");
    if (viewing) { stage.removeAttribute("data-material-image"); stage.src = viewing.url; }
    else { stage.dataset.materialImage = open; paintImages(); }
    const bar = material.querySelector("[data-material-restore-bar]");
    bar.hidden = !viewing;
    bar.querySelector("[role=status]").textContent = "";
  }
  async function restore(button) {
    if (!viewing || !api) return;
    const n = open, status = button.nextElementSibling;
    button.disabled = true;
    status.textContent = "正在恢复…";
    try {
      const blob = await (await fetch(viewing.url)).blob();
      const affected = clips.flatMap((clip, i) => clip.image_overrides?.[n] || clip.excluded_images?.includes(n) ? [] : [i]);
      api.apply(await sendJSON(api.path + "/images/" + n,
        {data: await readFileDataURL(blob), name: viewing.name, expected_url: images[n - 1].url, expected_shots: affected},
        "PUT", {notify: false}));
      notice("已恢复图 " + n + " 的共用图");
    } catch (error) {
      status.textContent = error.message;
      button.disabled = false;
    }
  }

  // <Picture N> in a shot's prompt opens that material.
  function linkPrompts() {
    for (const pre of desk.querySelectorAll("#mv-output .studio-inline-prompt pre")) {
      // Rewriting the text triggers the observer again; skip text already processed.
      if (pre.dataset.linked === pre.textContent || !pre.textContent.includes("<Picture ")) continue;
      const fragment = document.createDocumentFragment();
      for (const [i, part] of pre.textContent.split(/<Picture (\d+)>/).entries()) {
        if (i % 2 === 0) { if (part) fragment.append(part); continue; }
        if (!refs[part - 1]) { fragment.append("<Picture " + part + ">"); continue; }
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "studio-picture-chip";
        chip.dataset.material = part;
        chip.title = "<Picture " + part + "> · 查看素材";
        chip.textContent = "图" + part + (refs[part - 1] ? " " + refs[part - 1].name : "");
        fragment.append(chip);
      }
      pre.replaceChildren(fragment);
      pre.dataset.linked = pre.textContent;
    }
  }
  // The generate dialog edits the raw prompt, where images are <Picture N>;
  // a line under it names each one the prompt mentions.
  const legendObservers = [];
  function paintLegend(legend, text) {
    const numbers = [...new Set([...text.matchAll(/<Picture (\d+)>/g)].map(m => Number(m[1])))].sort((a, b) => a - b);
    legend.hidden = !numbers.length;
    const prefix = document.createElement("span");
    prefix.className = "studio-picture-legend-title";
    prefix.textContent = "图号对照";
    legend.replaceChildren(prefix, ...numbers.map(n => {
      const item = document.createElement("span");
      item.className = "studio-picture-legend-item";
      const code = document.createElement("code");
      code.textContent = "#" + n;
      item.append(code, " " + (refs[n - 1] ? refs[n - 1].name : "本镜专用图 " + n));
      return item;
    }));
  }
  function bindLegends() {
    for (const dialog of desk.querySelectorAll("#mv-output dialog.mv-regenerate-dialog:not([data-legend])")) {
      const field = dialog.querySelector("[data-run-prompt]");
      if (!field) continue;
      dialog.dataset.legend = "";
      const legend = document.createElement("p");
      legend.className = "studio-picture-legend";
      legend.hidden = true;
      field.after(legend);
      const paint = () => paintLegend(legend, field.value);
      // Rewrites and restored revisions set the text without an input event.
      for (const name of ["input", "focusin", "click"]) dialog.addEventListener(name, paint, {signal});
      const observer = new MutationObserver(paint);
      observer.observe(dialog, {attributes: true, attributeFilter: ["open"]});
      legendObservers.push(observer);
    }
  }
  const prompts = new MutationObserver(() => { linkPrompts(); bindLegends(); });
  prompts.observe(desk.querySelector("#mv-output"), {subtree: true, childList: true});
  signal.addEventListener("abort", () => {
    prompts.disconnect();
    legendObservers.forEach(o => o.disconnect());
    delete desk.dataset.inspector;
    desk.querySelectorAll("#mv-output .studio-insp-tabs").forEach(tabs => tabs.remove());
  });

  // Left/Right move between the two tabs, as in any tab list.
  desk.addEventListener("keydown", event => {
    const tab = event.target.closest?.("[data-insp-tab]");
    if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    setTab(tab.dataset.inspTab === "bin" ? "shot" : "bin", true);
  }, {signal});
  desk.addEventListener("click", event => {
    const tab = event.target.closest("[data-insp-tab]");
    if (tab && desk.contains(tab)) { setTab(tab.dataset.inspTab, true); return; }
    const target = event.target.closest("button[data-material],[data-material-back],[data-material-shot],[data-material-replace],[data-material-version],[data-material-restore],.mv-directory nav button");
    if (!target || !desk.contains(target)) return;
    if (target.matches(".mv-directory nav button")) closeMaterial(false);
    else if (target.hasAttribute("data-material-back")) closeMaterial(true);
    else if (target.hasAttribute("data-material-replace")) api?.replaceShared(open, target);
    else if (target.dataset.materialVersion) viewVersion(target);
    else if (target.hasAttribute("data-material-restore")) restore(target);

    else if (target.dataset.materialShot) {
      closeMaterial(false);
      desk.querySelectorAll(".mv-directory nav button")[Number(target.dataset.materialShot)]?.click();
    } else {
      const n = Number(target.dataset.material);
      if (!refs[n - 1]) return;
      if (n === open) closeMaterial(true); else showMaterial(n, target);
    }
  }, {signal});

  paintShotMaterials();
  paintImages();
  paintBin();
  linkPrompts();
  bindLegends();
  return {
    shot(i) { shot = i; if (!open) paintBin(); },
    connect(next) { api = next; material.querySelector("[data-material-replace]")?.removeAttribute("disabled"); },
    snapshot(next) {
      images = next.images;
      clips = next.clips;
      history = next.image_history || {};
      paintShotMaterials();
      paintImages();
      if (open) showMaterial(open, null, false); else paintBin();
    }
  };
}
