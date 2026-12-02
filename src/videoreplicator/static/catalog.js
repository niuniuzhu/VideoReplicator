const AssetLibrary = (() => {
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
  async function request(path = "", method = "GET", body) {
    const r = await fetch(base + path, {
      method,
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-VideoReplicator": "1" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) {
      const error = await r.json().catch(() => ({}));
      throw Error(
        typeof error.detail === "string"
          ? error.detail
          : "请求失败，请重新选择",
      );
    }
    return r.json();
  }
  function dialog(title) {
    const el = document.createElement("dialog");
    el.className = "catalog-dialog";
    el.setAttribute("aria-label", title);
    el.innerHTML =
      '<header class="dialog-heading"><h2></h2><button class="secondary" data-close>关闭</button></header><section class="catalog-content"></section>';
    el.querySelector("h2").textContent = title;
    el.querySelector("[data-close]").onclick = () => el.close();
    el.addEventListener("close", () => el.remove(), { once: true });
    document.body.append(el);
    el.showModal();
    return el;
  }
  async function browse(container, { select, limit = 1, changed, newSlot } = {}) {
    let page = 1,
      sequence = 0,
      timer;
    const chosen = new Map();
    container.innerHTML = `<form class="catalog-filters"><label>搜索图片<input type="search" placeholder="输入图片名称"></label><label>来源项目<select data-project></select></label><label>素材来源<select data-kind></select></label>
      <div class="catalog-size tab-strip segmented" role="group" aria-label="缩略图大小"><button type="button" data-size="s" aria-pressed="false">小</button><button type="button" data-size="m" aria-pressed="false">中</button><button type="button" data-size="l" aria-pressed="false">大</button></div></form>
      <p data-info role="status"></p><div class="catalog-grid"></div><div class="catalog-pages"><button class="secondary" data-prev>上一页</button><span></span><button class="secondary" data-next>下一页</button></div>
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
      el("footer button").disabled = !chosen.size;
      grid
        .querySelectorAll("[data-image]")
        .forEach((b) =>
          b.setAttribute("aria-pressed", String(chosen.has(b.dataset.image))),
        );
    }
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
    async function load() {
      const seq = ++sequence,
        filter = {
          q: el("input").value,
          project: project.value,
          kind: kind.value,
          page,
        };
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
          data.kinds.map((v) => [v, v]),
          filter.kind,
        );
        info.textContent =
          "共 " +
          data.total +
          " 张图片" +
          (data.issues.length
            ? " · " + data.issues.length + " 条历史记录无法导入"
            : "");
        page = data.page;
        items = data.items;
        grid.innerHTML =
          items
            .map(
              (a) =>
                `<button type="button" data-image="${a.id}" ${select && a.missing ? "disabled" : ""}>${a.missing ? '<span class="catalog-missing">缺失资产</span>' : `<img loading="lazy" src="${base}/${a.id}/thumbnail" alt="">`}<strong>${esc(a.name)}</strong><small>${esc(a.origins.join("、"))}</small></button>`,
            )
            .join("") || "<p>没有符合条件的图片。</p>";
        el(".catalog-pages span").textContent = page + " / " + data.pages;
        el("[data-prev]").disabled = page === 1;
        el("[data-next]").disabled = page === data.pages;
        el(".catalog-pages").hidden = data.pages === 1;
        selection();
      } catch (e) {
        if (seq === sequence) info.textContent = e.message;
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
    project.onchange = kind.onchange = () => {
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
          chosen.clear();
          await load();
          info.textContent = error.message;
          selection();
        }
      };
    if (changed) changed(load);
    await load();
  }
  async function detail(asset, refresh) {
    const d = dialog(asset.name),
      panel = d.querySelector("section");
    try {
      const a = await request("/" + asset.id);
      panel.innerHTML = `${a.missing ? "<p>缺失资产</p>" : `<a href="${base}/${a.id}/image" target="_blank" rel="noopener"><img class="catalog-preview" src="${base}/${a.id}/image" alt="${esc(a.name)}"></a>`}
      <p>${a.width} × ${a.height} · ${esc(a.mime)} · ${esc(asset.origins.join("、"))}</p>
      ${a.sources
        .filter((s) => s.instruction)
        .map(
          (s) =>
            `<details><summary>生图提示词${s.script ? " · 剧本 V" + esc(s.script) : ""}</summary><p>${esc(s.instruction)}</p></details>`,
        )
        .join("")}
      <details><summary>引用位置（${a.locations.length}）</summary>${a.locations.map((x) => "<p>" + esc(x) + "</p>").join("") || "<p>暂无引用</p>"}</details>
      <form><label>资产名称<input maxlength="255" required value="${esc(a.name)}"></label><button class="secondary">保存名称</button></form>
      <div class="catalog-actions">${a.missing ? "" : `<a href="${base}/${a.id}/image?download=true">下载原图</a>`}<button class="danger" data-delete>永久删除</button></div><p role="status"></p>`;
      panel.querySelector("form").onsubmit = async (e) => {
        e.preventDefault();
        try {
          await request("/" + a.id, "PATCH", {
            name: panel.querySelector("input").value,
          });
          d.close();
          await refresh();
        } catch (err) {
          panel.querySelector("[role=status]").textContent = err.message;
        }
      };
      panel.querySelector("[data-delete]").onclick = async () => {
        try {
          const latest = await request("/" + a.id);
          const confirm = dialog("永久删除图片？"),
            content = confirm.querySelector("section");
          content.innerHTML = `<p>删除「${esc(latest.name)}」后，${latest.locations.length} 个引用位置将显示「缺失资产」。此操作不可撤销。</p><button class="danger">确认永久删除</button><p role="status"></p>`;
          content.querySelector("button").onclick = async (e) => {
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
      limit,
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
      '<header class="section-heading"><h1>资产库</h1><button class="primary">上传图片</button><input hidden type="file" accept="image/png,image/jpeg,image/webp"></header><p role="status"></p><section></section>';
    const file = root.querySelector("input");
    let refresh;
    root.querySelector("button").onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files[0];
      if (!f) return;
      const status = root.querySelector("[role=status]");
      try {
        status.textContent = "正在上传…";
        await uploadFile(f);
        await refresh();
        status.textContent = "图片已入库";
      } catch (e) {
        status.textContent = e.message;
      } finally {
        file.value = "";
      }
    };
    await browse(root.querySelector("section"), {
      changed: (fn) => (refresh = fn),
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
      const msg = document.createElement("span");
      msg.className = "catalog-missing";
      msg.textContent = "缺失资产";
      image.after(msg);
      image.addEventListener("load", () => msg.remove(), { once: true });
    },
    true,
  );
  return { page, pick, uploadFile };
})();
