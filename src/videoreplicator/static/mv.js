(() => {
  const get = id => document.getElementById("mv-" + id);
  const images = [];
  const stack = get("stack");
  const gallery = get("gallery");
  const add = get("add");
  const group = get("images");
  const audio = get("audio");
  let song;
  let savedSong;
  let currentRecord = null;
  let viewGeneration = 0;
  let expanded = false;
  let nameEditing = false;
  let nameSaving = false;
  let nameBeforeEdit = "";

  const row = group.closest(".mv-row");
  function showImages(open) {
    expanded = open && images.length > 0;
    if (!expanded) gallery.querySelector(".mv-replacement")?.classList.remove("mv-replacement");
    group.classList.toggle("expanded", expanded);
    group.classList.toggle("populated", images.length > 0);
    stack.hidden = !images.length || expanded;
    stack.setAttribute("aria-expanded", String(expanded));
    gallery.inert = !expanded;
    add.hidden = images.length >= 9;
    add.inert = images.length > 0 && !expanded;
    get("add-more").hidden = expanded || !images.length || add.hidden;
  }

  function layout() {
    get("image-count").textContent = images.length + " / 9";
    images.forEach((card, i) => {
      card.style.setProperty("--col", i);
      card.style.setProperty("--layer", 10 - i);
      card.title = "<Picture " + (i + 1) + "> " + card.firstChild.alt;
      card.lastChild.setAttribute("aria-label", "移除参考图 " + (i + 1) + "：" + card.firstChild.alt);
    });
    add.style.setProperty("--col", images.length);
    const slots = Math.min(9, images.length + 1);
    const available = Math.max(0, row.clientWidth - group.parentElement.offsetWidth);
    group.style.setProperty("--cols", slots);
    group.style.setProperty("--available-step", available / Math.max(1, slots - 1) + "px");
    stack.setAttribute("aria-label", "展开 " + images.length + " 张参考图");
    showImages(expanded);
  }

  new ResizeObserver(layout).observe(row);

  function appendPhoto(file, savedUrl) {
    const card = document.createElement("div");
    card.className = "mv-photo";
    const img = document.createElement("img");
    img.alt = file.name;
    const reader = new FileReader();
    reader.onload = () => { img.src = reader.result; };
    reader.onerror = img.onerror = () => {
      const index = images.indexOf(card);
      if (index < 0) return;
      images.splice(index, 1);
      card.remove();
      layout();
      notice("无法预览图片：" + file.name, true);
    };
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.onclick = event => {
      const index = images.indexOf(card);
      images.splice(index, 1);
      card.remove();
      if (reader.readyState === FileReader.LOADING) reader.abort();
      layout();
      if (event.detail) images[index]?.classList.add("mv-replacement");
      else (images[index]?.lastChild || add).focus();
    };
    card.append(img, remove);
    gallery.append(card);
    images.push(card);
    if (savedUrl) img.src = savedUrl;
    else reader.readAsDataURL(file);
  }

  stack.onclick = () => {
    showImages(true);
    gallery.querySelector("button")?.focus();
  };
  group.onpointerenter = event => {
    if (event.pointerType === "mouse") showImages(true);
  };
  group.onpointermove = event => {
    const replacement = gallery.querySelector(".mv-replacement");
    if (replacement && !replacement.contains(event.target)) replacement.classList.remove("mv-replacement");
  };
  group.onpointerleave = () => {
    if (!group.querySelector(":focus-visible")) showImages(false);
  };
  group.onfocusout = event => {
    if (event.relatedTarget && !group.contains(event.relatedTarget)) showImages(false);
  };
  document.addEventListener("pointerdown", event => {
    if (expanded && !group.contains(event.target)) showImages(false);
  });
  group.onkeydown = event => {
    if (event.key === "Escape" && expanded) {
      showImages(false);
      stack.focus();
    }
  };
  add.onclick = get("add-more").onclick = () => get("image-input").click();
  get("image-input").onchange = event => {
    const files = Array.from(event.target.files);
    event.target.value = "";
    if (!files.length) return;
    if (images.length + files.length > 9) return notice("最多可添加 9 张参考图。", true);
    if (files.some(file => !/\.(png|jpe?g|webp)$/i.test(file.name)))
      return notice("请选择 PNG、JPEG 或 WebP 参考图。", true);
    files.forEach(file => appendPhoto(file));
    layout();
  };

  function validate() {
    const seed = get("seed").value.trim();
    get("seed-value").textContent = seed || "随机";
    let message = "";
    if (seed && (!/^\d{1,20}$/.test(seed) || BigInt(seed) > 18446744073709551615n))
      message = "种子须为 0 至 18446744073709551615 的整数，留空则随机。";
    get("feedback").textContent = message;
    return !message;
  }
  get("seed").oninput = validate;
  const shotMenu = get("shot-menu");
  const shotSummary = shotMenu.querySelector("summary");
  const choices = shotMenu.querySelectorAll("button");
  for (const choice of choices) {
    choice.onclick = () => {
      setLimit(Number(choice.value));
      shotMenu.open = false;
      shotSummary.focus();
    };
  }
  shotMenu.onkeydown = event => {
    if (event.key === "Escape" && shotMenu.open) {
      shotMenu.open = false;
      shotSummary.focus();
    }
  };
  document.addEventListener("pointerdown", event => {
    if (shotMenu.open && !shotMenu.contains(event.target)) shotMenu.open = false;
  });
  get("audio-add").onclick = get("audio-change").onclick = () => get("audio-input").click();
  get("audio-input").onchange = event => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    if (!/\.(mp3|wav|flac)$/i.test(file.name)) return notice("请选择 MP3、WAV 或 FLAC 歌曲。", true);
    if (audio.src) URL.revokeObjectURL(audio.src);
    song = file;
    savedSong = null;
    audio.src = URL.createObjectURL(file);
    get("audio-change").textContent = file.name;
    get("audio-add").hidden = true;
    get("player").hidden = false;
    validate();
  };
  audio.onloadedmetadata = validate;
  async function songPCM(file) {
    const rate = 16000;
    const decoder = new OfflineAudioContext(1, 1, rate);
    const decoded = await decoder.decodeAudioData(await file.arrayBuffer());
    const frames = decoded.length;
    const context = new OfflineAudioContext(1, frames, rate);
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    source.start();
    const samples = (await context.startRendering()).getChannelData(0);
    const bytes = new Uint8Array(frames * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < frames; i++)
      view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return {duration: frames / rate, pcm: btoa(binary)};
  }
  const generate = get("generate");
  let fullPrompt = "";
  let shotObserver;
  const jumpList = get("jumps");
  const jumpStrip = get("jump-strip");
  const jumpPrev = get("jump-prev");
  const jumpNext = get("jump-next");
  function updateJumpControls() {
    const maxScroll = jumpList.scrollWidth - jumpList.clientWidth;
    const gap = parseFloat(getComputedStyle(jumpStrip).columnGap) || 0;
    const reservedControls = 2 * (parseFloat(getComputedStyle(jumpPrev).width) + gap);
    const needsControls = maxScroll > 1 || jumpList.scrollWidth > jumpStrip.clientWidth - reservedControls;
    const hasOverflow = !get("result").hidden && needsControls;
    jumpPrev.hidden = jumpNext.hidden = !hasOverflow;
    jumpPrev.disabled = !hasOverflow || jumpList.scrollLeft <= 1;
    jumpNext.disabled = !hasOverflow || jumpList.scrollLeft >= maxScroll - 1;
  }
  function scrollJumps(direction) {
    jumpList.scrollBy({
      left: direction * Math.max(136 * 2, jumpList.clientWidth * 0.75),
      behavior:matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"
    });
  }
  jumpPrev.onclick = () => scrollJumps(-1);
  jumpNext.onclick = () => scrollJumps(1);
  jumpList.addEventListener("scroll", updateJumpControls, {passive:true});
  window.addEventListener("resize", updateJumpControls);
  new ResizeObserver(updateJumpControls).observe(jumpList);
  const backToShots = get("back-to-shots");
  function updateBackToShots() {
    updateJumpControls();
    const active = get("jumps").querySelector('[aria-current="location"]');
    const activeIndex = Number(active?.dataset.clipIndex || 0);
    backToShots.hidden = get("result").hidden || activeIndex === 0;
  }
  window.addEventListener("scroll", updateBackToShots, {passive:true});
  backToShots.onclick = () => {
    const version = get("version");
    version.focus({preventScroll:true});
    version.scrollIntoView({block:"start", behavior:matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"});
  };

  function asDataURL(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("素材读取失败"));
      reader.readAsDataURL(blob);
    });
  }

  async function storedBlob(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error("读取已保存的素材失败，请重新打开记录。");
    return response.blob();
  }

  function resetForm() {
    resetNameEditor();
    images.length = 0;
    gallery.replaceChildren();
    showImages(false);
    layout();
    audio.pause();
    if (audio.src.startsWith("blob:")) URL.revokeObjectURL(audio.src);
    audio.removeAttribute("src");
    audio.load();
    song = savedSong = null;
    get("player").hidden = true;
    get("audio-add").hidden = false;
    get("prompt").value = "";
    get("seed").value = "";
    setLimit(15);
    validate();
    get("result").hidden = true;
    backToShots.hidden = true;
  }

  function setLimit(limit) {
    for (const option of choices) option.setAttribute("aria-pressed", String(Number(option.value) === limit));
    get("max-shot-value").textContent = limit + " 秒";
  }

  async function refreshRecords() {
    const records = await api("/mv/records");
    if (location.hash !== "#mv") return;
    get("list").innerHTML = records.length ? records.map(record => `<article class="panel mv-record">
      <a href="#mv/${encodeURIComponent(record.id)}">${esc(record.name)}</a>
      <span class="muted">${record.versions} 个版本 · ${date(record.updated_at)}</span>
      <a class="secondary" href="#mv/${encodeURIComponent(record.id)}">进入编辑</a>
      <button type="button" class="icon-button danger" data-remove="${esc(record.id)}" aria-label="删除 ${esc(record.name)}" title="删除记录">${icon("trash")}</button>
    </article>`).join("") : '<p class="muted">暂无制作记录。</p>';
  }

  delegateClicks(get("list"), {
    "[data-remove]": button => removeRecord(button.dataset.remove, button.closest("article").querySelector("a").textContent),
  });

  function removeRecord(id, name) {
    confirmDelete("删除 MV 制作记录", `删除「${name}」及其所有分镜版本、素材和已生成的视频？`, async () => {
      const result = await api("/mv/records/" + id, {method:"DELETE"});
      if (currentRecord === id) location.hash = "#mv";
      else { get("result").hidden = true; await refreshRecords(); }
      return result;
    });
  }

  function showNameEditor(open) {
    get("title").hidden = open;
    get("name-editor").hidden = !open;
    get("edit-name").hidden = !currentRecord || open;
  }
  function resetNameEditor() {
    nameEditing = false;
    get("name").disabled = false;
    get("name-editor").hidden = true;
    get("title").hidden = false;
    get("edit-name").hidden = true;
  }
  function beginNameEdit() {
    if (!currentRecord || nameSaving) return;
    nameBeforeEdit = get("title").textContent;
    get("name").value = nameBeforeEdit;
    nameEditing = true;
    showNameEditor(true);
    get("name").focus({preventScroll:true});
    get("name").select();
  }
  function cancelNameEdit() {
    if (!nameEditing) return;
    nameEditing = false;
    get("name").value = nameBeforeEdit;
    showNameEditor(false);
    get("edit-name").focus();
  }
  async function commitNameEdit(returnFocus = false) {
    if (!nameEditing || nameSaving) return;
    const id = currentRecord;
    const value = get("name").value;
    if (!id || value === nameBeforeEdit) {
      nameEditing = false;
      showNameEditor(false);
      if (returnFocus && id) get("edit-name").focus();
      return;
    }
    nameEditing = false;
    nameSaving = true;
    get("name").disabled = true;
    try {
      const result = await api("/mv/records/" + id, {method:"PATCH", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({name:value})});
      if (currentRecord !== id) return;
      get("title").textContent = result.name;
      get("name").value = result.name;
      nameBeforeEdit = result.name;
      showNameEditor(false);
      notice("记录名称已保存。");
      if (returnFocus) get("edit-name").focus();
    } catch (error) {
      if (currentRecord !== id) return;
      nameEditing = true;
      get("name").disabled = false;
      showNameEditor(true);
      get("name").focus();
      notice(error.message, true);
    } finally {
      nameSaving = false;
      get("name").disabled = false;
    }
  }
  get("edit-name").onclick = beginNameEdit;
  get("name").onblur = () => { if (nameEditing) void commitNameEdit(); };
  get("name").onkeydown = event => {
    if (event.key === "Enter") { event.preventDefault(); void commitNameEdit(true); }
    else if (event.key === "Escape") { event.preventDefault(); cancelNameEdit(); }
  };
  document.addEventListener("pointerdown", event => {
    if (nameEditing && !get("name-editor").contains(event.target)) void commitNameEdit();
  });

  get("delete").onclick = () => removeRecord(currentRecord, get("title").textContent);
  get("version").onchange = () => { location.hash = `mv/${currentRecord}?version=${get("version").value}`; };

  window.openMVView = async hash => {
    const generation = ++viewGeneration;
    const [path, query] = hash.split("?");
    const id = path.split("/")[1] || null;
    const composer = generate.closest(".mv-composer");
    if (currentRecord || id) resetForm();
    currentRecord = id;
    get("history").hidden = !!id;
    get("back").hidden = !id;
    get("detail-tools").hidden = true;
    get("title").textContent = "MV制作";
    get("edit-name").hidden = true;
    get("name-editor").hidden = true;
    generate.textContent = id ? "生成新版本" : "生成分镜";
    composer.hidden = !!id;
    if (!id) return refreshRecords();
    const version = new URLSearchParams(query).get("version");
    const record = await api("/mv/records/" + encodeURIComponent(id) + (version ? "?version=" + encodeURIComponent(version) : ""));
    if (generation !== viewGeneration || location.hash !== "#" + hash) return;
    const snapshot = record.snapshot;
    get("title").textContent = get("name").value = record.name;
    get("edit-name").hidden = false;
    get("version").replaceChildren(...record.versions.map(v => new Option("V" + v.number + " · " + date(v.created_at), v.number)));
    get("version").value = record.number;
    for (const picture of snapshot.images) appendPhoto(picture, picture.url);
    layout();
    savedSong = snapshot.song;
    audio.src = savedSong.url;
    get("audio-change").textContent = savedSong.name;
    get("player").hidden = false;
    get("audio-add").hidden = true;
    get("prompt").value = snapshot.instruction;
    get("seed").value = snapshot.seed;
    setLimit(snapshot.max_shot);
    validate();
    displayBoard({...snapshot, record_id:id, number:record.number});
    get("result").hidden = get("detail-tools").hidden = composer.hidden = false;
    updateBackToShots();
  };

  function displayBoard(board) {
    fullPrompt = board.prompt;
    shotObserver?.disconnect();
    get("output").replaceChildren();
    get("jumps").replaceChildren();
    get("jumps").scrollLeft = 0;
    const path = "/mv/records/" + board.record_id + "/versions/" + board.number;
    const cards = [];
    const jumpButtons = [];
    let requestedShot = null;
    let requestedShotTimer;
    const formatClipTime = value => {
      const centiseconds = Math.max(0, Math.round(Number(value) * 100));
      const minutes = Math.floor(centiseconds / 6000);
      const seconds = Math.floor(centiseconds / 100) % 60;
      const fraction = centiseconds % 100;
      const suffix = fraction ? "." + String(fraction).padStart(2, "0").replace(/0$/, "") : "";
      return String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0") + suffix;
    };
    const setActiveShot = index => {
      jumpButtons.forEach((button, i) => {
        if (i === index) button.setAttribute("aria-current", "location");
        else button.removeAttribute("aria-current");
      });
      jumpButtons[index]?.scrollIntoView({block:"nearest", inline:"nearest"});
      updateBackToShots();
    };
    const syncActiveShot = () => {
      if (requestedShot !== null) {
        const rect = cards[requestedShot].getBoundingClientRect();
        const anchor = Math.max(get("shot-nav").getBoundingClientRect().bottom + 16, innerHeight * 0.24);
        if (rect.top <= anchor && rect.bottom > anchor) {
          requestedShot = null;
          clearTimeout(requestedShotTimer);
        } else {
          setActiveShot(requestedShot);
          return;
        }
      }
      const anchor = Math.max(get("shot-nav").getBoundingClientRect().bottom + 16, innerHeight * 0.24);
      let index = cards.findIndex(card => {
        const rect = card.getBoundingClientRect();
        return rect.top <= anchor && rect.bottom > anchor;
      });
      if (index < 0) {
        index = cards.reduce((closest, card, current) =>
          Math.abs(card.getBoundingClientRect().top - anchor) < Math.abs(cards[closest].getBoundingClientRect().top - anchor)
            ? current : closest, 0);
      }
      if (cards.length) setActiveShot(index);
    };
    shotObserver = new IntersectionObserver(syncActiveShot, {
      rootMargin:"-18% 0px -68% 0px",
      threshold:0
    });
    let timer;
    let sequence = 0;
    const hash = location.hash;
    const active = () => cards[0]?.isConnected && location.hash === hash && !get("result").hidden;
    async function refresh() {
      clearTimeout(timer);
      const run = ++sequence;
      try {
        const jobs = await api(path + "/videos");
        if (run !== sequence || !active()) return;
        cards.forEach((card, index) => {
          const history = jobs.filter(job => job.request.clip_index === index);
          const latest = history[0];
          const pending = ["queued", "running"].includes(latest?.status);
          card.querySelector("[data-generate]").disabled = pending || card.dataset.submitting === "true";
          const videos = history.filter(job => job.status === "succeeded");
          const status = card.querySelector("[data-clip-status]");
          const latestVideo = videos[0];
          const ratio = latestVideo?.request.ratio === "adaptive" ? "自适应" : latestVideo?.request.ratio;
          status.dataset.state = latest?.status || "idle";
          status.textContent = latest?.error || (pending
            ? latest.progress || (latest.status === "queued" ? "排队中" : "生成中")
            : latest?.status === "succeeded"
              ? `已生成 · ${videos.length} 个版本 · ${latestVideo?.request.resolution || "分辨率未知"} · ${ratio || "比例未知"}`
              : latest?.status === "failed" ? "生成失败 · 可重新生成"
                : latest?.status === "interrupted" ? "任务中断 · 可重新生成" : "尚未生成");
          if (pending || latest?.error) status.setAttribute("role", "status");
          else status.removeAttribute("role");
          const select = card.querySelector("[data-history]");
          if (videos.length && select.dataset.latest !== videos[0].id) {
            select.replaceChildren(...videos.map((job, i) => {
              const r = job.request;
              const seed = r.result_seed || board.seed || "随机";
              return new Option(`第 ${videos.length-i} 次成片 · ${r.resolution} · ${r.ratio === "adaptive" ? "自适应" : r.ratio} · 种子 ${seed}`, job.id);
            }));
            select.dataset.latest = videos[0].id;
            select.closest("[data-results]").hidden = false;
            select.onchange();
          }
        });
        if (jobs.some(job => ["queued","running"].includes(job.status))) timer = setTimeout(refresh, 3000);
      } catch (error) {
        if (run !== sequence || !active()) return;
        const status = cards[0]?.querySelector("[data-clip-status]");
        if (status) {
          status.dataset.state = "failed";
          status.setAttribute("role", "status");
          status.textContent = error.message;
        }
        timer = setTimeout(refresh, 5000);
      }
    }
    board.clips.forEach((clip, index) => {
      const card = document.createElement("article");
      card.className = "panel prompt-card";
      card.dataset.clipIndex = index;
      const heading = "分镜 " + (index + 1);
      const duration = Math.max(0, Number(clip.end) - Number(clip.start)).toFixed(2).replace(/\.?0+$/, "");
      card.innerHTML = `<div class="section-heading clip-heading"><div><h3 tabindex="-1">${heading}</h3>
        <p class="clip-meta muted"><span>原曲 ${formatClipTime(clip.start)}–${formatClipTime(clip.end)}</span><span>${duration} 秒</span><span>参考图 ${esc(clip.picture)}</span></p></div>
        <span class="clip-status" data-clip-status data-state="loading">读取生成状态…</span></div>
        <div class="mv-prompt-tools">
          <details class="mv-prompt-disclosure" data-prompt-disclosure ${index === 0 ? "open" : ""}>
            <summary>完整英文提示词</summary><pre class="h3-prompt" lang="en"></pre>
          </details>
          <button class="icon-button mv-prompt-copy" data-copy aria-label="复制本段提示词" title="复制本段提示词">${icon("copy")}</button>
        </div>
        <div class="clip-output-row">
          <fieldset class="clip-output-settings"><legend>视频输出</legend>
            <label>分辨率 <select data-resolution><option>480p</option><option selected>720p</option><option>1080p</option></select></label>
            <label>画面比例 <select data-ratio><option value="adaptive">自适应</option>${["16:9","4:3","1:1","3:4","9:16","21:9"].map(r => `<option>${r}</option>`).join("")}</select></label>
          </fieldset>
          <button class="primary" data-generate>生成视频</button>
        </div>
        <div data-results hidden>
          <div class="clip-actions"><label>历史成片 <select data-history></select></label>
            <a data-download download>下载 MP4</a></div>
          <video controls preload="metadata" aria-label="${heading}成片"></video>
        </div>`;
      card.querySelector("pre").textContent = clip.prompt;
      const title = card.querySelector("h3");
      title.id = "mv-shot-title-" + (index + 1);
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "secondary";
      jump.dataset.clipIndex = index;
      const number = document.createElement("span");
      number.className = "mv-jump-number";
      number.textContent = String(index + 1).padStart(2, "0");
      const time = document.createElement("span");
      time.className = "mv-jump-time";
      time.textContent = formatClipTime(clip.start) + "–" + formatClipTime(clip.end);
      jump.append(number, time);
      jump.setAttribute("aria-label", "跳转到" + heading + "，原曲 " + formatClipTime(clip.start) + " 至 " + formatClipTime(clip.end));
      jump.setAttribute("aria-controls", title.id);
      jump.onclick = () => {
        requestedShot = index;
        clearTimeout(requestedShotTimer);
        requestedShotTimer = setTimeout(() => {
          requestedShot = null;
          syncActiveShot();
        }, 1500);
        setActiveShot(index);
        card.querySelector("[data-prompt-disclosure]").open = true;
        title.focus({preventScroll:true});
        card.scrollIntoView({block:"start", behavior:matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"});
      };
      get("jumps").append(jump);
      jumpButtons.push(jump);
      shotObserver.observe(card);
      card.querySelector("[data-copy]").onclick = () => copyPrompt(clip.prompt, "本段提示词已复制");
      const button = card.querySelector("[data-generate]");
      const status = card.querySelector("[data-clip-status]");
      const select = card.querySelector("[data-history]");
      select.onchange = () => {
        const url = "/api/jobs/" + encodeURIComponent(select.value) + "/video";
        card.querySelector("video").src = url + "?preview=true";
        card.querySelector("[data-download]").href = url;
      };
      button.onclick = async () => {
        button.disabled = true;
        card.dataset.submitting = "true";
        status.dataset.state = "running";
        status.setAttribute("role", "status");
        status.textContent = "正在提交…";
        try {
          await post(path + "/clips/" + index + "/videos", {
            resolution:card.querySelector("[data-resolution]").value, ratio:card.querySelector("[data-ratio]").value
          });
          delete card.dataset.submitting;
          await refresh();
        } catch (error) {
          delete card.dataset.submitting;
          status.dataset.state = "failed";
          status.setAttribute("role", "status");
          status.textContent = error.message;
          button.disabled = false;
        }
      };
      cards.push(card);
      get("output").append(card);
    });
    refresh();
  }
  generate.onclick = () => action(generate, async () => {
    if (!validate()) return;
    if ((!song && !savedSong) || !images.length) {
      get("feedback").textContent = "请先添加参考图并选择歌曲。";
      return;
    }
    const composer = generate.closest(".mv-composer");
    const id = currentRecord;
    const generation = viewGeneration;
    const hash = location.hash;
    composer.inert = true;
    get("detail-tools").inert = true;
    generate.textContent = "正在生成分镜…";
    try {
      const pictures = images.map(card => card.firstChild);
      if (pictures.some(img => !img.naturalWidth)) throw new Error("参考图仍在加载，请稍后重试。");
      const source = song || await storedBlob(savedSong.url);
      const songName = song?.name || savedSong.name;
      const body = {max_shot: Number(shotMenu.querySelector('[aria-pressed="true"]').value),
        instruction:get("prompt").value, seed:get("seed").value.trim(), song_name:songName,
        image_names:pictures.map(img => img.alt)};
      body.images = await Promise.all(pictures.map(async img => img.src.startsWith("data:") ? img.src : asDataURL(await storedBlob(img.src))));
      Object.assign(body, await songPCM(source));
      body.song_data = (await asDataURL(source)).split(",")[1];
      const result = await post(id ? "/mv/records/" + id + "/versions" : "/mv/storyboard", body);
      if (generation !== viewGeneration || location.hash !== hash) return;
      if (id) location.hash = `mv/${id}?version=${result.number}`;
      else {
        displayBoard(result);
        get("result").hidden = false;
        updateBackToShots();
        await refreshRecords();
        notice("分镜已保存为新记录 V1。");
      }
    } catch (error) {
      if (generation === viewGeneration && location.hash === hash) get("feedback").textContent = error.message;
    } finally {
      composer.inert = false;
      get("detail-tools").inert = false;
      generate.textContent = currentRecord ? "生成新版本" : "生成分镜";
    }
  });
  get("copy").onclick = () => copyPrompt(fullPrompt, "分镜提示词已复制");
  audio.onerror = () => { get("feedback").textContent = "无法预览这首歌曲，点击文件名可更换。"; };
})();
