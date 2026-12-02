import {link} from "./mv2-forms.js";
import {scriptSlots} from "./mv2-script.js";

// The shooting page's material bin: the board version's shared reference images
// (Picture 1…N) beside the timeline. Choosing one swaps the viewer and the
// inspector to that material; choosing a shot swaps them back.
const pad = i => String(i + 1).padStart(2, "0");
const typeOf = ref => [ref.subject_type || ref.category, ref.layout].filter(Boolean).join(" · ");

function picturesOf(clip) {
  const prompt = clip.revisions?.at(-1) || clip.prompt || "";
  const numbers = new Set([clip.picture, ...[...prompt.matchAll(/<Picture (\d+)>/g)].map(m => Number(m[1]))]);
  for (const n of clip.excluded_images || []) numbers.delete(n);
  return [...numbers].filter(Boolean).sort((a, b) => (a === clip.picture ? -1 : b === clip.picture ? 1 : a - b));
}

function describe(ref) {
  const [prompt = "", ...rest] = (ref.description || ref.asset?.instruction || "").trim().split(/\r?\n\s*\r?\n/);
  return {prompt: prompt.trim(), framing: rest.join("\n\n").trim()};
}

export function mountMaterials(desk, p, board, v, snapshot, {url}) {
  const refs = board.refs;
  let images = snapshot.images, clips = snapshot.clips, shot = 0, open = 0, replace;
  const slots = scriptSlots(p, board.script);
  const slotOf = ref => slots.findIndex(s => ref.slot_id ? s.slot_id === ref.slot_id : s.name === ref.name);
  const imageOf = (n, clip) => (clip?.image_overrides?.[n] || images[n - 1])?.url || "";
  const usesOf = n => clips.map((clip, i) => ({clip, i})).filter(({clip}) => picturesOf(clip).includes(n));

  desk.querySelector(":scope > .studio-bin")?.remove();
  desk.querySelector(":scope > .studio-material")?.remove();
  const bin = document.createElement("aside");
  bin.className = "studio-bin";
  bin.setAttribute("aria-label", "分镜 V" + v + " 素材");
  bin.innerHTML = `<header><h2>素材</h2><span>${refs.length}</span></header><p class="studio-bin-hint" aria-live="polite"></p>
    <div class="studio-bin-list">${refs.map((ref, i) => `<button type="button" class="studio-bin-item" data-material="${i + 1}" aria-pressed="false" title="图 ${i + 1} · ${esc(ref.name)}">
      <span class="studio-bin-thumb"><img alt="" data-material-image="${i + 1}"><b>${i + 1}</b><em hidden>主</em></span>
      <span class="studio-bin-name">${esc(ref.name)}</span><small>${esc(typeOf(ref))}</small></button>`).join("")}</div>
    <footer>${link(url("refs?v=" + board.script), "管理素材槽位 ›")}</footer>`;
  const material = document.createElement("section");
  material.className = "studio-material";
  material.setAttribute("aria-label", "素材详情");
  desk.append(bin, material);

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
      let section = panel.querySelector(".studio-shot-materials");
      const numbers = picturesOf(clip);
      const signature = numbers.join();
      if (section?.dataset.signature === signature) return;
      section?.remove();
      section = document.createElement("section");
      section.className = "studio-shot-materials";
      section.dataset.signature = signature;
      section.innerHTML = `<h4>本镜素材 · ${numbers.length}</h4><div>${numbers.map(n => `<button type="button" data-material="${n}" title="查看图 ${n} · ${esc(refs[n - 1]?.name || "")}">
        <span class="studio-bin-thumb"><img alt="" data-shot-material="${i}/${n}"><b>${n}</b></span>
        <span>${n === clip.picture ? "主参考 · " : ""}${esc(refs[n - 1]?.name || "参考图 " + n)}</span></button>`).join("")}</div>`;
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
      : clip ? "镜 " + pad(shot) + " 用到 " + used.length + " 张" : "";
  }

  function showMaterial(n, trigger, focus = true) {
    open = n;
    const ref = refs[n - 1], uses = usesOf(n), {prompt, framing} = describe(ref);
    const slot = slotOf(ref);
    material.innerHTML = `<div class="studio-stage"><img data-stage-image data-material-image="${n}" alt="${esc(ref.name)}"></div>
      <div class="studio-shot-panel">
        <button type="button" class="text-button studio-material-back" data-material-back><svg aria-hidden="true"><use href="#i-back"/></svg>返回镜 ${pad(shot)}</button>
        <header><h3>${esc(ref.name)}</h3><p class="muted">图 ${n} · ${esc(typeOf(ref) || "参考图")}${ref.aspect_ratio ? " · " + esc(ref.aspect_ratio) : ""}</p></header>
        <div class="v2-tools"><button type="button" class="secondary" data-material-replace ${replace ? "" : "disabled"}><svg aria-hidden="true"><use href="#i-refresh"/></svg>替换本版共用图</button>
          ${link(url((slot >= 0 ? "refs/" + (slot + 1) : "refs") + "?v=" + board.script), slot >= 0 ? "到槽位 " + (slot + 1) + " 重新生成 ›" : "管理素材槽位 ›")}</div>
        <section><h4>用到这张的镜头 · ${uses.length}</h4><p class="muted">替换后，这些镜头需要重新生成视频。</p>
          <div class="studio-material-uses">${uses.map(({clip, i}) => `<button type="button" data-material-shot="${i}">
            <img alt="" data-shot-material="${i}/${clip.picture}"><span><b>镜 ${pad(i)}</b> ${esc(desk.querySelectorAll(".mv-directory nav button")[i]?.dataset.description || "")}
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

  desk.addEventListener("click", event => {
    const target = event.target.closest("[data-material],[data-material-back],[data-material-shot],[data-material-replace],.mv-directory nav button");
    if (!target || !desk.contains(target)) return;
    if (target.matches(".mv-directory nav button")) closeMaterial(false);
    else if (target.hasAttribute("data-material-back")) closeMaterial(true);
    else if (target.hasAttribute("data-material-replace")) replace?.(open, target);
    else if (target.dataset.materialShot) {
      closeMaterial(false);
      desk.querySelectorAll(".mv-directory nav button")[Number(target.dataset.materialShot)]?.click();
    } else {
      const n = Number(target.dataset.material);
      if (n === open) closeMaterial(true); else showMaterial(n, target);
    }
  });

  paintShotMaterials();
  paintImages();
  paintBin();
  return {
    shot(i) { shot = i; if (!open) paintBin(); },
    connect(api) { replace = api.replaceShared; material.querySelector("[data-material-replace]")?.removeAttribute("disabled"); },
    snapshot(next) {
      images = next.images;
      clips = next.clips;
      paintShotMaterials();
      paintImages();
      if (open) showMaterial(open, null, false); else paintBin();
    }
  };
}
