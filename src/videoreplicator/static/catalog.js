import {delegateClicks, esc, readFileDataURL} from "./ui.js";
import {api, sendJSON} from "./http.js";
import {action, date, empty, notice} from "./app.js";
export const AssetLibrary = (() => {
  const base = "/api/catalog";
  function refreshDeletedImages(paths) {
    for (const image of document.images) {
      if (!image.src) continue;
      const url = new URL(image.src);
      if (paths.includes(url.pathname)) {
        url.searchParams.set("deleted", Date.now());
        image.src = url.href;
      }
    }
  }
  const changes = new BroadcastChannel("vr-deleted-assets");
  changes.onmessage = (event) => {
    if (Array.isArray(event.data)) refreshDeletedImages(event.data);
  };
  function request(path = "", method = "GET", body) {
    return body === undefined
      ? api("/catalog" + path, {method, cache: "no-store", notify: false})
      : sendJSON("/catalog" + path, body, method, {cache: "no-store", notify: false});
  }
  function dialog(title) {
    const el = document.createElement("dialog");
    el.className = "catalog-dialog";
    el.setAttribute("aria-label", title);
    el.innerHTML =
      '<header class="dialog-heading"><h2></h2><button type="button" class="icon-button" data-close title="关闭" aria-label="关闭"><svg aria-hidden="true"><use href="#i-close"/></svg></button></header><section class="catalog-content"></section>';
    el.querySelector("h2").textContent = title;
    el.querySelector("[data-close]").onclick = () => el.close();
    el.addEventListener("close", () => el.remove(), { once: true });
    document.body.append(el);
    el.showModal();
    return el;
  }
  // Source kinds as stored in the catalog, named for what they are to the user.
  const KIND_LABELS = { "生成": "导演台生成", "上传": "手动上传", "MV 制作 v2": "拍摄截帧与上传帧", "旧版 MV": "旧版 MV", "故事制作": "故事制作" };
  // Copied projects share their first segments; keep the first and the last so two copies stay apart.
  const shortName = (name) => {
    const parts = String(name).split(" · ");
    return parts.length > 2 ? parts[0] + " · … · " + parts.at(-1) : name;
  };
  // counted, when given, hears the total for a page header; the list then names only problems.
  async function browse(container, { select, limit = 1, views, changed, counted, newSlot } = {}) {
    let page = 1,
      sequence = 0,
      timer;
    const chosen = new Map();
    container.innerHTML = `<form class="catalog-filters filter-bar"><label>搜索图片<input type="search" placeholder="输入图片名称"></label><label>来源项目<select data-project></select></label><label>素材来源<select data-kind></select></label><label class="catalog-shooting"><input type="checkbox" data-shooting>含拍摄截帧</label>
      <div class="catalog-size tab-strip segmented" role="group" aria-label="缩略图大小"><button type="button" data-size="s" aria-pressed="false">小</button><button type="button" data-size="m" aria-pressed="false">中</button><button type="button" data-size="l" aria-pressed="false">大</button></div></form>
      <ol class="catalog-order" aria-label="视角配图顺序" hidden></ol><p data-info role="status"></p><button class="secondary" type="button" data-retry hidden>重试</button><button class="text-button" type="button" data-reset hidden>清除筛选</button><div class="catalog-grid"></div><div class="catalog-pages"><button class="secondary" data-prev>上一页</button><span></span><button class="secondary" data-next>下一页</button></div>
      ${select ? '<footer class="catalog-submit"><span></span><a target="_blank" rel="noopener" hidden>查看选中原图</a><button class="primary">确认选用</button></footer>' : ""}`;
    const el = (s) => container.querySelector(s);
    // Thumbnail size is a per-browser preference shared by the page and the picker.
    const sizes = container.querySelector(".catalog-size");
    const applySize = (size) => {
      container.dataset.thumbSize = size;
      for (const option of sizes.children) option.setAttribute("aria-pressed", String(option.dataset.size === size));
    };
    let savedSize = "m";
    try { savedSize = localStorage.getItem("vr-catalog-size") || "m"; } catch {}
    applySize(["s", "m", "l"].includes(savedSize) ? savedSize : "m");
    sizes.onclick = (event) => {
      const option = event.target.closest("[data-size]");
      if (!option) return;
      applySize(option.dataset.size);
      try { localStorage.setItem("vr-catalog-size", option.dataset.size); } catch {}
    };
    const info = el("[data-info]"),
      grid = el(".catalog-grid"),
      project = el("[data-project]"),
      kind = el("[data-kind]");
    let nameField;
    if(newSlot){
      const label=document.createElement("label");
      label.className="catalog-slot-name";
      label.textContent="槽位名称";
      nameField=document.createElement("input");
      nameField.maxLength=255;
      nameField.required=true;
      label.append(nameField);
      el("footer").prepend(label);
      label.hidden=true;
      el("footer button").textContent="添加到槽位 "+newSlot;
    }
    function selection() {
      if (!select) return;
      el("footer span").textContent = "已选 " + chosen.size + " / " + limit;
      const preview = el("footer a");
      preview.hidden = !chosen.size;
      if (chosen.size)
        preview.href = base + "/" + [...chosen.keys()].at(-1) + "/image";
      el("footer button").disabled = grid.inert || !chosen.size || (views && chosen.size !== limit);
      if (views) {
        const order = el(".catalog-order");
        order.hidden = false;
        const images = [...chosen.values()];
        order.innerHTML = views.map((view, i) => {
          const asset = images[i];
          const label = esc(view || "视角 " + (i + 1));
          return `<li><strong>${i + 1} · ${label}</strong>${asset ? `<img src="${base}/${asset.id}/thumbnail" alt=""><span>${esc(asset.name)}</span>
            <div><button class="secondary" type="button" data-order="up" data-index="${i}" aria-label="前移 ${esc(asset.name)}" ${i===0?"disabled":""}>前移</button>
            <button class="secondary" type="button" data-order="down" data-index="${i}" aria-label="后移 ${esc(asset.name)}" ${i===images.length-1?"disabled":""}>后移</button>
            <button class="secondary" type="button" data-order="remove" data-index="${i}" aria-label="移除 ${esc(asset.name)}">移除</button></div>` : "<span>待选图</span>"}</li>`;
        }).join("");
      }
      grid
        .querySelectorAll("[data-image]")
        .forEach((b) =>
          b.setAttribute("aria-pressed", String(chosen.has(b.dataset.image))),
        );
    }
    el(".catalog-order").onclick = event => {
      const button = event.target.closest("[data-order]");
      if (!button || grid.inert) return;
      const images = [...chosen.values()], index = Number(button.dataset.index);
      const [asset] = images.splice(index, 1);
      if (button.dataset.order !== "remove") images.splice(index + (button.dataset.order === "up" ? -1 : 1), 0, asset);
      chosen.clear();
      images.forEach(item => chosen.set(item.id, item));
      selection();
      el(".catalog-order button:not(:disabled)")?.focus();
    };
    let items = [];
    delegateClicks(grid, {
      "[data-image]": (button) => {
        const asset = items.find((item) => item.id === button.dataset.image);
        if (!select) {
          return detail(asset, load);
        }
        if (chosen.has(asset.id)) chosen.delete(asset.id);
        else {
          if (limit === 1) chosen.clear();
          if (chosen.size === limit) {
            info.textContent = "最多选择 " + limit + " 张";
            return;
          }
          chosen.set(asset.id, asset);
        }
        if(nameField){
          nameField.closest("label").hidden=!chosen.size;
          nameField.value=chosen.size?asset.name:"";
        }
        selection();
      },
    });
    el("[data-reset]").onclick = () => {
      el("form").reset();
      page = 1;
      load();
    };
    el("[data-retry]").onclick = () => load();
    async function load() {
      const seq = ++sequence,
        filter = {
          q: el("input").value,
          project: project.value,
          kind: kind.value,
          page,
          shooting: el("[data-shooting]").checked,
        };
      const filtered = !!(filter.q.trim() || filter.project || filter.kind || filter.shooting);
      el("[data-reset]").hidden = !filtered;
      el("[data-retry]").hidden = true;
      grid.inert = true;
      grid.setAttribute("aria-busy","true");
      if (!items.length && !grid.children.length) {
        grid.innerHTML = '<div class="catalog-skeleton" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span><span></span></div>';
      }
      info.textContent = "正在读取图片…";
      if (select) el("footer button").disabled = true;
      el(".catalog-pages").hidden = true;
      try {
        const data = await request("?" + new URLSearchParams(filter));
        if (seq !== sequence || !container.isConnected) return;
        function opts(node, values, val) {
          node.replaceChildren(
            new Option("全部", ""),
            ...values.map(([k, v]) => new Option(v, k)),
          );
          node.value = val;
        }
        opts(project, Object.entries(data.projects), filter.project);
        opts(
          kind,
          data.kinds.map((v) => [v, KIND_LABELS[v] || v]),
          filter.kind,
        );
        const issues = data.issues.length ? data.issues.length + " 条历史记录无法导入" : "";
        counted?.(data.total);
        info.textContent = counted ? issues : "共 " + data.total + " 张图片" + (issues && " · " + issues);
        page = data.page;
        items = data.items;
        grid.innerHTML =
          items
            .map(
              (a) =>
                `<button type="button" data-image="${a.id}" ${select && a.missing ? "disabled" : ""}>${a.missing ? '<span class="catalog-missing">缺失资产</span>' : `<img loading="lazy" src="${base}/${a.id}/thumbnail" alt="">`}<strong>${esc(a.name)}</strong><small title="${esc(a.origins.join("、"))}">${esc(a.origins.map(shortName).join("、"))}<span>${esc(date(a.created))}</span></small></button>`,
            )
            .join("") || empty(
              filtered ? "没有符合条件的图片" : "资产库还没有图片",
              filtered ? "调整或清除筛选条件查看全部图片。" : "上传图片，或在制作中生成参考图后，就能在这里选用。",
              "image",
            );
        el(".catalog-pages span").textContent = page + " / " + data.pages;
        el("[data-prev]").disabled = page === 1;
        el("[data-next]").disabled = page === data.pages;
        el(".catalog-pages").hidden = data.pages === 1;
        grid.inert = false;
        grid.removeAttribute("aria-busy");
        selection();
      } catch (e) {
        if (seq !== sequence || !container.isConnected) return;
        grid.removeAttribute("aria-busy");
        info.textContent = (items.length ? "加载失败。下方保留上一次结果，重试后可操作。" : "加载图片失败。") + e.message;
        el("[data-retry]").hidden = false;
      }
    }
    el("form").onsubmit = (e) => {
      e.preventDefault();
      page = 1;
      load();
    };
    el("input").oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        page = 1;
        load();
      }, 180);
    };
    project.onchange = kind.onchange = el("[data-shooting]").onchange = () => {
      page = 1;
      load();
    };
    el("[data-prev]").onclick = () => {
      page--;
      load();
    };
    el("[data-next]").onclick = () => {
      page++;
      load();
    };
    if (select)
      el("footer button").onclick = async (e) => {
        if(nameField && !nameField.value.trim()){nameField.focus();nameField.reportValidity();return;}
        const button = e.currentTarget;
        button.disabled = true;
        try {
          for (const id of chosen.keys()) {
            const a = await request("/" + id);
            if (a.missing) throw Error("缺失资产，请重新选图");
          }
          await select([...chosen.values()],nameField?.value.trim());
        } catch (error) {
          info.textContent = error.message;
          button.disabled = false;
          selection();
        }
      };
    if (changed) changed(load);
    await load();
  }
  async function detail(asset, refresh) {
    const d = dialog(asset.name),
      panel = d.querySelector("section");
    panel.innerHTML = '<p role="status" class="muted">正在读取图片信息…</p>';
    try {
      const a = await request("/" + asset.id);
      panel.innerHTML = `${a.missing ? "<p>缺失资产</p>" : `<a href="${base}/${a.id}/image" target="_blank" rel="noopener"><img class="catalog-preview" src="${base}/${a.id}/image" alt="${esc(a.name)}"></a>`}
      <p class="catalog-meta">${a.width} × ${a.height} · ${esc(a.mime)} · ${esc(asset.origins.join("、"))}</p>
      ${a.sources
        .filter((s) => s.instruction)
        .map(
          (s) =>
            `<details><summary>生图提示词${s.script ? " · 剧本第 " + esc(s.script) + " 稿" : ""}</summary><p class="catalog-prompt">${esc(s.instruction)}</p></details>`,
        )
        .join("")}
      <details><summary>引用位置（${a.locations.length}）</summary>${a.locations.length ? `<ul class="catalog-locations">${a.locations.map((x) => "<li>" + esc(x) + "</li>").join("")}</ul>` : "<p class=\"muted\">暂无引用</p>"}</details>
      <form><label>资产名称<input maxlength="255" required value="${esc(a.name)}" ${a.missing ? "readonly" : ""}></label><button class="secondary" ${a.missing ? 'disabled title="缺失资产无法重命名"' : ""}>保存名称</button></form>
      <div class="catalog-actions">${a.missing ? "" : `<a class="secondary" href="${base}/${a.id}/image?download=true">下载原图</a>`}<button class="destructive" data-delete>永久删除</button></div><p role="status"></p>`;
      const renameForm = panel.querySelector("form");
      if (renameForm) renameForm.onsubmit = async (e) => {
        e.preventDefault();
        if (a.missing) return;
        const save = renameForm.querySelector("button");
        const name = panel.querySelector("input").value.trim();
        save.disabled = true;
        try {
          await request("/" + a.id, "PATCH", { name });
          d.close();
          await refresh();
          notice("已重命名为「" + name + "」");
        } catch (err) {
          panel.querySelector("[role=status]").textContent = err.message;
        } finally {
          save.disabled = false;
        }
      };
      panel.querySelector("[data-delete]").onclick = async () => {
        try {
          const latest = await request("/" + a.id);
          const confirm = dialog("永久删除图片？"),
            content = confirm.querySelector("section");
          content.innerHTML = `<p>删除「${esc(latest.name)}」后，${latest.locations.length} 个引用位置将显示「缺失资产」。此操作不可撤销。</p><div class="dialog-actions"><button type="button" class="secondary" data-cancel autofocus>取消</button><button type="button" class="destructive" data-confirm>确认永久删除</button></div><p role="status"></p>`;
          content.querySelector("[data-cancel]").onclick = () => confirm.close();
          content.querySelector("[data-confirm]").onclick = async (e) => {
            e.target.disabled = true;
            try {
              await request("/" + a.id, "DELETE");
              const paths = [
                base + "/" + a.id + "/image",
                base + "/" + a.id + "/thumbnail",
                "/api/mv2/assets/" + a.id,
              ];
              for (const origin of latest.sources) {
                if (origin.source.startsWith("/api/"))
                  paths.push(origin.source);
                else if (origin.source.startsWith("asset_"))
                  paths.push("/api/assets/" + origin.source + "/image");
                else paths.push("/api/mv2/assets/" + origin.source);
              }
              refreshDeletedImages(paths);
              changes.postMessage(paths);
              confirm.close();
              d.close();
              await refresh();
              notice("已永久删除「" + latest.name + "」");
            } catch (err) {
              content.querySelector("[role=status]").textContent = err.message;
              e.target.disabled = false;
            }
          };
        } catch (err) {
          panel.querySelector("[role=status]").textContent = err.message;
        }
      };
    } catch (err) {
      panel.textContent = err.message;
    }
  }
  async function pick(title, apply, limit = 1, currentAsset, newSlot, onClose) {
    const d = dialog(title);
    if (onClose) d.addEventListener("close", onClose, {once:true});
    if (currentAsset) {
      const current = document.createElement("div");
      current.className = "catalog-current";
      current.innerHTML = `${currentAsset.missing ? "" : `<img src="/api/mv2/assets/${encodeURIComponent(currentAsset.id)}" alt="">`}<span>当前用图 · ${esc(currentAsset.name)}${currentAsset.missing ? "（图片缺失）" : ""}</span>`;
      d.querySelector("header").after(current);
    }
    await browse(d.querySelector("section"), {
      limit: Array.isArray(limit) ? limit.length : limit,
      views: Array.isArray(limit) ? limit : undefined,
      newSlot,
      select: async (items, name) => {
        await apply(items, name);
        d.close();
      },
    });
  }
  async function uploadFile(file) {
    const data = await readFileDataURL(file);
    return request("", "POST", { name: file.name, data });
  }
  async function page() {
    const root = document.querySelector("#catalog-view");
    root.innerHTML =
      '<header class="page-head"><h1>资产库</h1><span class="page-count" data-count></span><div class="page-actions"><button type="button" class="icon-button" data-refresh title="刷新资产库" aria-label="刷新资产库"><svg aria-hidden="true"><use href="#i-refresh"/></svg></button><button class="primary" data-upload-btn>上传图片</button></div><input hidden type="file" multiple accept="image/png,image/jpeg,image/webp"></header><p role="status"></p><section></section>';
    const file = root.querySelector("input");
    const uploadBtn = root.querySelector("[data-upload-btn]");
    let refresh;
    uploadBtn.onclick = () => file.click();
    const refreshBtn = root.querySelector("[data-refresh]");
    refreshBtn.onclick = () => action(refreshBtn, () => refresh?.());
    file.onchange = async () => {
      const files = [...(file.files || [])];
      if (!files.length) return;
      const status = root.querySelector("[role=status]");
      status.classList.remove("error");
      uploadBtn.disabled = true;
      // One bad file does not stop the rest; the list shows what made it in and the status names what did not.
      const failed = [];
      try {
        for (let i = 0; i < files.length; i++) {
          status.textContent = files.length > 1 ? `正在上传第 ${i + 1} / ${files.length} 张…` : "正在上传…";
          try { await uploadFile(files[i]); }
          catch (e) { failed.push(files[i].name + "（" + e.message + "）"); }
        }
        const saved = files.length - failed.length;
        status.classList.toggle("error", failed.length > 0);
        if (saved) await refresh();
        status.textContent = !failed.length ? (files.length > 1 ? `已入库 ${files.length} 张图片` : "图片已入库")
          : (saved ? `已入库 ${saved} 张，${failed.length} 张失败：` : "上传失败：") + failed.join("；");
      } catch (e) {
        status.textContent = e.message;
        status.classList.add("error");
      } finally {
        uploadBtn.disabled = false;
        file.value = "";
      }
    };
    const count = root.querySelector("[data-count]");
    await browse(root.querySelector("section"), {
      changed: (fn) => (refresh = fn),
      counted: (total) => (count.textContent = total + " 张图片"),
    });
  }
  document.addEventListener(
    "error",
    (e) => {
      const image = e.target;
      if (
        !(image instanceof HTMLImageElement) ||
        !/(\/api\/(catalog|assets|mv2\/assets)\/|\/api\/mv\/records\/[^/]+\/media\/)/.test(
          image.src,
        ) ||
        image.nextElementSibling?.classList.contains("catalog-missing")
      )
        return;
      image.alt = "缺失资产";
      image.hidden = true;
      const msg = document.createElement("span");
      msg.className = "catalog-missing";
      msg.textContent = "缺失资产";
      image.after(msg);
      image.addEventListener("load", () => { image.hidden = false; msg.remove(); }, { once: true });
    },
    true,
  );
  return { page, pick, uploadFile };
})();
