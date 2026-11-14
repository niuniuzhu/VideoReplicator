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
  let operationStates = {};
  let operationTimer;
  let refreshOperations;
  let refreshEditor;
  let refreshBoardState;
  let refreshSnapshot;
  document.addEventListener("vr-mv-refresh", event => {
    const path = event.detail;
    if (path && !path.startsWith("/mv/")) return;
    if (location.hash === "#mv") void refreshRecords().catch(error => notice(error.message, true));
    void refreshSnapshot?.(path);
  });
  const taskChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("mv-task-state") : null;
  if (taskChannel) taskChannel.onmessage = event => refreshBoardState?.(event.data);
  window.addEventListener("focus", () => refreshBoardState?.());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshBoardState?.();
  });

  function submitOperation(path, body, previous) {
    const owner = currentRecord;
    taskChannel?.postMessage(owner);
    return api(path, {method:"POST", headers:{"Content-Type":"application/json", "X-MV-Previous":previous},
      body:JSON.stringify(body)}).finally(() => {
        taskChannel?.postMessage(owner);
        void refreshOperations?.();
      });
  }

  function operationButton(button, state, idle, busy) {
    if (button.hasAttribute("aria-busy")) return;
    button.disabled = state?.status === "running";
    button.textContent = button.disabled ? busy : idle;
  }
  let viewGeneration = 0;
  let recordsRequest = 0;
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
      card.dataset.number = i + 1;
      card.title = "<Picture " + (i + 1) + "> " + card.firstChild.alt;
      card.querySelector(".mv-photo-change").setAttribute("aria-label", "替换参考图 " + (i + 1) + "：" + card.firstChild.alt);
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
      if (index < 0 || card.firstChild !== img) return;
      images.splice(index, 1);
      card.remove();
      layout();
      notice("无法预览图片：" + file.name, true);
    };
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = get("image-input").accept;
    picker.hidden = true;
    const change = document.createElement("button");
    change.type = "button";
    change.className = "mv-photo-change";
    change.innerHTML = "<span>替换</span>";
    change.onclick = () => picker.click();
    picker.onchange = async () => {
      const replacement = picker.files[0];
      picker.value = "";
      if (!replacement || change.disabled) return;
      if (!/\.(png|jpe?g|webp)$/i.test(replacement.name)) return notice("请选择 PNG、JPEG 或 WebP 参考图。", true);
      change.disabled = true;
      try {
        const preview = new Image();
        preview.alt = replacement.name;
        preview.src = await asDataURL(replacement);
        await preview.decode();
        if (!images.includes(card)) return;
        card.firstChild.replaceWith(preview);
        layout();
        notice(currentRecord ? "参考图已替换，生成新版本分镜后生效。" : "参考图已替换。");
      } catch {
        if (images.includes(card)) notice("无法读取这张图片，已保留原参考图。", true);
      } finally {
        change.disabled = false;
      }
    };
    const remove = document.createElement("button");
    remove.className = "mv-photo-remove";
    remove.type = "button";
    remove.textContent = "×";
    remove.onclick = event => {
      const index = images.indexOf(card);
      images.splice(index, 1);
      card.remove();
      if (reader.readyState === FileReader.LOADING) reader.abort();
      layout();
      if (event.detail) images[index]?.classList.add("mv-replacement");
      else (images[index]?.lastChild || images.at(-1)?.lastChild || add).focus();
    };
    card.append(img, change, picker, remove);
    gallery.append(card);
    images.push(card);
    if (savedUrl) img.src = savedUrl;
    else reader.readAsDataURL(file);
  }

  get("close-images").onclick = () => {
    showImages(false);
    stack.focus();
  };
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
    validate();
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
  const strategy = get("strategy");
  const strategyInfo = get("strategy-info");
  strategyInfo.onkeydown = event => {
    if (event.key === "Escape" && strategyInfo.open) {
      strategyInfo.open = false;
      strategyInfo.querySelector("summary").focus();
    }
  };
  document.addEventListener("pointerdown", event => {
    if (strategyInfo.open && !strategyInfo.contains(event.target)) strategyInfo.open = false;
  });
  get("audio-add").onclick = get("audio-change").onclick = () => get("audio-input").click();
  get("audio-input").onchange = event => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    if (!/\.(mp3|wav|flac)$/i.test(file.name)) return notice("请选择 MP3、WAV 或 FLAC 歌曲。", true);
    if (audio.src.startsWith("blob:")) URL.revokeObjectURL(audio.src);
    get("analysis-options").hidden = true;
    song = file;
    savedSong = null;
    audio.src = URL.createObjectURL(file);
    get("track-name").textContent = get("track-name").title = file.name;
    if (currentRecord) notice("已更换歌曲，生成新版分镜后保存。");
    get("audio-add").hidden = true;
    get("player").hidden = false;
    validate();
  };
  attachTrackControls(audio);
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
  const promptField = get("prompt");
  let promptKey;
  let savedInstruction;
  function restorePrompt(scope, instruction) {
    promptKey = "vr-mv-prompt:" + scope;
    savedInstruction = instruction;
    promptField.value = instruction;
    try {
      promptField.value = localStorage.getItem(promptKey) ?? instruction;
    } catch {}
  }
  promptField.addEventListener("input", () => {
    if (!promptKey) return;
    try {
      if (promptField.value === savedInstruction) localStorage.removeItem(promptKey);
      else localStorage.setItem(promptKey, promptField.value);
    } catch {
      notice("浏览器无法保存本地草稿，请在刷新前复制提示词。", true);
    }
  });
  let shotObserver;
  let onShotScroll;
  const backToShots = get("back-to-shots");
  function updateBackToShots() {
    backToShots.hidden = get("result").hidden || get("jumps").selectedIndex <= 0;
  }
  window.addEventListener("scroll", () => { if (!get("view").hidden && !get("result").hidden) onShotScroll?.(); }, {passive:true});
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
    get("analysis-options").hidden = true;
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
    shotMenu.value = "15";
    strategy.value = "planned";
    validate();
    get("result").hidden = true;
    backToShots.hidden = true;
  }



  async function refreshRecords() {
    const request = ++recordsRequest;
    const current = () => request === recordsRequest && location.hash === "#mv";
    let records;
    try {
      records = await api("/mv/records");
    } catch (error) {
      if (current()) throw error;
      return;
    }
    if (!current()) return;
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
    void refreshSnapshot?.();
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
      const result = await api("/mv/records/" + id, {method:"PATCH", headers:{"Content-Type":"application/json", "X-Previous-Name":encodeURIComponent(nameBeforeEdit)},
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

  get("materials").onclick = () => {
    const open = get("composer").hidden;
    get("composer").hidden = !open;
    get("materials").setAttribute("aria-expanded", String(open));
    if (!open) audio.pause();
  };
  get("delete").onclick = () => removeRecord(currentRecord, get("title").textContent);
  let focusVersionHash = "";
  get("version").onchange = () => {
    focusVersionHash = `#mv/${currentRecord}?version=${get("version").value}`;
    location.hash = focusVersionHash;
  };
  get("retry-load").onclick = () => window.openMVView(location.hash.slice(1));

  window.openMVView = async hash => {
    clearTimeout(operationTimer);
    refreshOperations = null;
    refreshBoardState = null;
    refreshSnapshot = null;
    operationStates = {};
    refreshEditor = null;
    get("operation-status").replaceChildren();
    const generation = ++viewGeneration;
    const [path, query] = hash.split("?");
    const id = path.split("/")[1] || null;
    const restoreVersionFocus = focusVersionHash === "#" + hash || document.activeElement === get("retry-load");
    focusVersionHash = "";
    get("load-state").hidden = !id;
    get("load-message").classList.remove("is-error");
    get("retry-load").hidden = true;
    const composer = generate.closest(".mv-composer");
    if (currentRecord || id) resetForm();
    currentRecord = id;
    get("history").hidden = !!id;
    get("back").hidden = !id;
    get("detail-tools").hidden = true;
    get("materials").hidden = true;
    get("materials").setAttribute("aria-expanded","false");
    get("title").textContent = id ? "MV 制作" : "新建 MV";
    get("edit-name").hidden = true;
    get("name-editor").hidden = true;
    generate.textContent = id ? "生成新版本分镜" : "生成分镜";
    generate.disabled = !!id;
    get("analysis-new").disabled = false;
    composer.hidden = !!id;
    if (!id) {
      void syncBrowserTasks();
      restorePrompt("new", "");
      return refreshRecords();
    }
    const version = new URLSearchParams(query).get("version");
    get("load-message").textContent = version ? "正在读取分镜 V" + version + "…" : "正在读取 MV 制作记录…";
    let record;
    try {
      record = await api("/mv/records/" + encodeURIComponent(id) + (version ? "?version=" + encodeURIComponent(version) : ""));
    } catch (error) {
      if (generation !== viewGeneration || location.hash !== "#" + hash) return;
      get("load-message").textContent = "无法读取此分镜版本。" + error.message;
      get("load-message").classList.add("is-error");
      get("retry-load").hidden = false;
      if (restoreVersionFocus) get("retry-load").focus();
      return;
    }
    if (generation !== viewGeneration || location.hash !== "#" + hash) return;
    get("load-state").hidden = true;
    const snapshot = record.snapshot;
    get("title").textContent = get("name").value = record.name;
    get("edit-name").hidden = false;
    get("version").replaceChildren(...record.versions.map(v => new Option("V" + v.number + " · " + date(v.created_at), v.number)));
    get("version").value = record.number;
    for (const picture of snapshot.images) appendPhoto(picture, picture.url);
    layout();
    savedSong = snapshot.song;
    storedBlob(snapshot.song.url).then(file => {
      if (viewGeneration === generation && savedSong === snapshot.song)
        audio.src = URL.createObjectURL(file);
    }).catch(error => {
      if (viewGeneration === generation && savedSong === snapshot.song) notice(error.message, true);
    });
    get("track-name").textContent = get("track-name").title = savedSong.name;
    get("player").hidden = false;
    get("audio-add").hidden = true;
    restorePrompt(id + ":" + record.number, snapshot.instruction ?? "");
    get("seed").value = snapshot.seed;
    shotMenu.value = String(snapshot.max_shot);
    strategy.value = snapshot.strategy || (snapshot.clips?.some(clip => clip.plan) ? "planned" : "classic");
    validate();
    operationStates = record.operations || {};
    displayBoard({...snapshot, record_id:id, number:record.number});
    get("result").hidden = get("detail-tools").hidden = get("materials").hidden = false;
    get("materials").textContent = "素材与参数 · " + snapshot.song.name + " · " + snapshot.images.length + " 张参考图";
    updateBackToShots();
    if (restoreVersionFocus) {
      get("version").focus({preventScroll:true});
      get("version").scrollIntoView({block:"center"});
    }
  };

  function setupFramePicker(card, board, index) {
    const panel = card.querySelector("[data-frames]");
    const toggle = card.querySelector("[data-frame-toggle]");
    const values = {};
    let motion;
    const roles = {first_frame:"首帧", last_frame:"尾帧"};
    const base = "/mv/records/" + board.record_id + "/frame-sources";
    const refreshers = [];
    const restorers = [];
    let revision = 0;
    let jobs = [];
    function updateSummary() {
      toggle.textContent = Object.entries(roles).map(([role, label], i) => {
        const source = panel.children[i]?.querySelector("[data-choice] > span");
        return label + "：" + (values[role] && source ? source.textContent : "未设置");
      }).join("　");
    }
    function thumbnail(job, edge) {
      const img = new Image();
      img.alt = "";
      img.loading = "lazy";
      img.src = "/api" + base + "/" + encodeURIComponent(job.id) + "/" + edge;
      return img;
    }
    function sourceName(job, edge) {
      return `V${job.version} · 分镜 ${job.clip_index + 1} · ${date(job.created_at)} · ${roles[edge]}`;
    }
    for (const [role, label] of Object.entries(roles)) {
      const first = role === "first_frame";
      const preferred = first ? "last_frame" : "first_frame";
      const neighbor = index + (first ? -1 : 1);
      const slot = document.createElement("div");
      slot.innerHTML = `<strong>${label} · ${first ? "接上一个画面" : "接到下一个画面"}</strong>
        <div data-choice></div><div class="mv-frame-actions">
        <button type="button" class="secondary" data-library>从成片选取</button>
        <button type="button" class="secondary" data-upload>上传图片</button>
        <button type="button" class="text-button" data-remove hidden>移除</button>
        <input type="file" accept="image/png,image/jpeg,image/webp" hidden></div>
        <span role="status"></span>`;
      panel.append(slot);
      const choice = slot.querySelector("[data-choice]");
      const library = slot.querySelector("[data-library]");
      const remove = slot.querySelector("[data-remove]");
      const file = slot.querySelector("input");
      const status = slot.querySelector("[role=status]");
      let recommendation;
      if (first) {
        const label = document.createElement("label");
        label.hidden = true;
        label.className = "edit-local";
        label.innerHTML = '<input type="checkbox"> 延续上一镜运镜（最后 1 秒）';
        motion = label.firstElementChild;
        choice.after(label);
      }
      function select(value, img, description) {
        values[role] = value;
        if (first) {
          const eligible = value.edge === "last_frame";
          const plan = board.clips[index].plan;
          motion.checked = eligible && (!plan || plan.entry === "同镜续段");
          motion.parentElement.hidden = !eligible;
        }
        const caption = document.createElement("span");
        caption.textContent = description;
        choice.replaceChildren(img, caption);
        remove.hidden = false;
        library.textContent = "更换成片";
        status.textContent = "";
        updateSummary();
      }
      function recommend() {
        if (values[role] || panel.hidden) return;
        const incoming = board.clips[first ? index : index + 1]?.plan;
        if (incoming && incoming.entry !== "同镜续段") return;
        const choiceId = board.clips[neighbor]?.selected_video;
        const job = jobs.find(j => j.id === choiceId && j.status === "succeeded")
          || jobs.find(j => j.request.clip_index === neighbor && j.status === "succeeded");
        if (!job) { choice.replaceChildren(); recommendation = null; return; }
        if (recommendation === job.id) return;
        recommendation = job.id;
        const button = document.createElement("button");
        button.type = "button"; button.className = "secondary";
        const img = thumbnail(job, preferred);
        button.disabled = true;
        img.onload = () => { button.disabled = false; };
        img.onerror = () => { status.textContent = "推荐画面读取失败，可从成片重新选取或上传图片。"; };
        const description = `分镜 ${neighbor + 1} 的${roles[preferred]}`;
        button.append(img, "使用" + description);
        button.onclick = () => select({job_id:job.id, edge:preferred}, img,
          sourceName({version:board.number, clip_index:neighbor, created_at:job.created_at}, preferred));
        choice.replaceChildren(button);
      }
      refreshers.push(recommend);
      function clear() {
        delete values[role];
        if (first) {
          motion.checked = false;
          motion.parentElement.hidden = true;
        }
        choice.replaceChildren();
        recommendation = null;
        remove.hidden = true;
        library.textContent = "从成片选取";
        updateSummary();
        status.textContent = "";
        recommend();
      }
      remove.onclick = clear;
      restorers.push(request => {
        const frame = request[role];
        if (!frame) return clear();
        const fromClip = frame.job_id && frame.edge;
        const value = fromClip ? {job_id:frame.job_id, edge:frame.edge} : frame;
        const img = new Image();
        img.alt = "";
        img.src = frame.url || frame.data || thumbnail({id:frame.job_id}, frame.edge).src;
        select(value, img, frame.name || label);
        if (first) motion.checked = Boolean(fromClip && frame.edge === "last_frame" && (request.video_url || request.continue_motion));
      });
      slot.querySelector("[data-upload]").onclick = () => file.click();
      file.onchange = async () => {
        const f = file.files[0];
        if (!f) return;
        file.value = "";
        const uploadRevision = revision;
        try {
          if (f.size > 24 * 1024 ** 2) throw new Error("图片编码后超过 32 MiB");
          const url = await asDataURL(f);
          const img = new Image();
          img.alt = ""; img.src = url;
          await img.decode();
          if (img.naturalWidth * img.naturalHeight > 32000000) throw new Error("图片超过 3200 万像素");
          if (uploadRevision !== revision) return;
          select({name:f.name,data:url}, img, f.name);
        } catch (error) { status.textContent = error.message; }
      };
      library.onclick = async () => {
        const dialog = document.createElement("dialog");
        dialog.className = "mv-frame-dialog";
        dialog.setAttribute("aria-label", "选择" + label);
        dialog.innerHTML = `<form method="dialog" class="section-heading"><h3>选择${label}</h3><button class="secondary">关闭</button></form>
          <label>分镜版本<select data-version></select></label>
          <label>画面来源<select data-edge><option value="first_frame">取成片首帧</option><option value="last_frame">取成片尾帧</option></select></label>
          <div class="mv-frame-slots" data-previews></div><p role="status">读取成片中…</p>`;
        document.body.append(dialog);
        dialog.onclose = () => { dialog.remove(); library.focus(); };
        dialog.showModal();
        const feedback = dialog.querySelector("[role=status]");
        const versions = dialog.querySelector("[data-version]");
        const edges = dialog.querySelector("[data-edge]");
        edges.value = preferred;
        try {
          const sources = await api(base);
          if (!dialog.open) return;
          const numbers = [...new Set([board.number,...sources.map(job => job.version)])].sort((a,b) => b-a);
          versions.replaceChildren(...numbers.map(n => new Option("V" + n + " · " + sources.filter(job => job.version === n).length + " 个成片", n)));
          versions.value = sources.some(job => job.version === board.number) ? board.number
            : numbers.find(n => sources.some(job => job.version === n)) ?? board.number;
          function render() {
            const previews = dialog.querySelector("[data-previews]");
            const matches = sources.filter(job => job.version === Number(versions.value));
            feedback.textContent = matches.length ? "" : "此版本暂无成片";
            previews.replaceChildren();
            const edge = edges.value;
            for (const job of matches) {
              const img = thumbnail(job, edge);
              const button = document.createElement("button");
              button.type = "button"; button.className = "secondary";
              button.disabled = true;
              img.onload = () => { button.disabled = false; };
              img.onerror = () => { feedback.textContent = "部分画面读取失败，请重新打开选择器。"; };
              const description = sourceName(job, edge);
              button.append(img, description);
              button.onclick = () => {
                select({job_id:job.id,edge}, img, description);
                dialog.close();
              };
              previews.append(button);
            }
          }
          versions.onchange = edges.onchange = render;
          render();
        } catch (error) { feedback.textContent = error.message; }
      };
    }
    toggle.onclick = () => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute("aria-expanded", String(!panel.hidden));
      if (!panel.hidden) refreshers.forEach(update => update());
    };
    return {updateSummary,
      restore(request) {
        revision++;
        panel.hidden = true;
        toggle.setAttribute("aria-expanded", "false");
        restorers.forEach(restore => restore(request));
      },
      async submission() {
        const frames = {...values};
        if (motion.checked) frames.continue_motion = true;
        for (const role of Object.keys(roles)) {
          const frame = frames[role];
          if (frame?.url && !frame.job_id) {
            frames[role] = {name:frame.name, data:await asDataURL(await storedBlob(frame.url))};
          }
        }
        return frames;
      },
      update(history) { jobs = history; if (!panel.hidden) refreshers.forEach(fn => fn()); }};
  }

  function showVideoMetadata(details, request, saved) {
    const metadata = request?.remote_metadata || (saved ? {} : null);
    details.hidden = !metadata;
    if (!metadata) return;

    const {effective_params: params = {}, video = {}, usage = {}} = metadata;
    const withUnit = (value, unit) => value == null ? "" : `${value} ${unit}`;
    const dimensions = ({width, height}) => width && height ? `${width} × ${height}` : "";
    const localTime = value => value && date(value, true);
    const group = (title, rows) => {
      const items = rows.filter(([, value]) => value != null && value !== "");
      if (!items.length) return "";
      return `<div><strong>${title}</strong><dl class="shot-details">${items.map(([name, value]) =>
        `<dt>${esc(name)}</dt><dd>${esc(value)}</dd>`).join("")}</dl></div>`;
    };
    const sources = {explicit:"手动指定", first_reference_image:"首张参考图", first_frame:"首帧",
      source_video_last_frame:"源视频末帧", default_16_9:"默认 16:9", workflow_template:"工作流模板"};
    const audio = Array.isArray(video.audio_tracks) ? video.audio_tracks : [];
    const groups = group("任务信息", [
      ["工作流", metadata.workflow], ["错误码", metadata.error_code],
      ["提交时间", localTime(metadata.submitted_at)], ["完成时间", localTime(metadata.completed_at)],
      ["排队耗时", withUnit(metadata.queue_seconds, "秒")], ["生成耗时", withUnit(metadata.generation_seconds, "秒")],
      ["总耗时", withUnit(metadata.total_seconds, "秒")], ["远端到期时间", localTime(metadata.expires_at)]
    ]) + group("实际生成参数", [
      ["分辨率", params.resolution ?? request.resolution], ["画面比例", (params.ratio ?? request.ratio) === "adaptive" ? "自适应" : params.ratio ?? request.ratio],
      ["比例来源", sources[params.ratio_source] ?? params.ratio_source], ["画布尺寸", dimensions(params)],
      ["原曲起点", withUnit(params.start, "秒")], ["片段时长", withUnit(params.duration, "秒")],
      ["帧率", withUnit(params.fps, "fps")], ["种子", request.result_seed]
    ]) + group("成片规格", [
      ["画面尺寸", dimensions(video)], ["成片时长", withUnit(video.duration_seconds, "秒")],
      ["平均帧率", withUnit(video.fps, "fps")], ["视频编码", video.codec],
      ["文件大小", video.size_bytes == null ? "" : `${(video.size_bytes / 1048576).toFixed(2)} MiB`],
      ["音轨", Array.isArray(video.audio_tracks) && !audio.length ? "无音轨" : ""],
      ...audio.map((track, i) => [`音轨 ${i + 1}`, [track.codec, withUnit(track.channels, "声道"),
        withUnit(track.sample_rate_hz, "Hz")].filter(Boolean).join(" · ")])
    ]) + group("Token 用量", [
      ["输入", usage.prompt_tokens], ["输出", usage.completion_tokens], ["合计", usage.total_tokens]
    ]);
    details.hidden = !groups;
    const summary = saved
      ? [dimensions(video), withUnit(video.duration_seconds, "秒")]
      : [metadata.error_code, metadata.queue_seconds == null ? "" : `排队 ${metadata.queue_seconds} 秒`];
    if (metadata.total_seconds != null) summary.push(`总耗时 ${metadata.total_seconds} 秒`);
    details.querySelector("summary").textContent = saved ? "成片详情" : ["本次任务详情", ...summary].filter(Boolean).join(" · ");
    details.querySelector(".mv-metadata-groups").innerHTML = groups;
  }

  function openClipEditor(board, index, path, onSaved) {
    const clip = board.clips[index];
    const duration = Number((clip.end - clip.start).toFixed(6));
    const currentText = item => item.revisions?.at(-1) ?? item.prompt;
    const endpoint = path + "/clips/" + index;
    const expected = clip.edit_number || 0;
    const changes = {};
    const dialog = document.createElement("dialog");
    dialog.className = "mv-frame-dialog mv-clip-editor";
    dialog.setAttribute("aria-labelledby", "mv-editor-title");
    dialog.innerHTML = `<form method="dialog" class="section-heading"><h3 id="mv-editor-title">V${board.number} · 编辑分镜 ${index+1}</h3>
      <button class="secondary">关闭</button></form>
      <p class="muted">提示词 R${1 + (clip.revisions?.length || 0)} · 原曲 ${clip.start}–${clip.end} 秒 · 固定时长 ${duration} 秒</p>
      <label>分镜提示词<textarea data-text rows="7"></textarea></label>
      <details data-revisions><summary>提示词修订</summary><select aria-label="选择历史提示词"></select>
        <button data-restore class="secondary">载入到编辑框</button></details>
      <details><summary>本镜参考图</summary><div class="mv-edit-images"></div></details>
      <button data-draft class="secondary" hidden>载入上次重写草稿</button>
      <button data-rewrite class="secondary">生成提示词草稿</button>
      <button class="primary" data-save>保存到本镜</button>
      <p role="status" aria-live="polite"></p>`;
    const find = selector => dialog.querySelector(selector);
    const input = find("[data-text]");
    const status = find("[role=status]");
    input.value = currentText(clip);
    const revisions = [clip.prompt, ...(clip.revisions || [])];
    find("[data-revisions]").hidden = revisions.length < 2;
    const history = find("select");
    history.replaceChildren(...revisions.map((_, i) => new Option("提示词 R" + (i+1), i)));
    history.selectedIndex = revisions.length-1;
    find("[data-restore]").onclick = () => { input.value = revisions[history.selectedIndex]; input.focus(); };
    function run(selector, busyText, fn) {
      find(selector).onclick = async () => {
        dialog.inert = true;
        status.textContent = busyText;
        try { await fn(); }
        catch (error) { status.textContent = error.message; }
        finally { dialog.inert = false; }
      };
    }
    board.images.forEach((original, i) => {
      const slot = i+1;
      const row = document.createElement("div");
      row.innerHTML = `<img alt=""><label>图 ${slot}<input type="file" accept="image/png,image/jpeg,image/webp"></label>
        <button class="text-button">恢复整版图</button>`;
      const img = row.querySelector("img");
      const show = item => { img.src = item.data || item.url; img.alt = img.title = item.name; };
      show(clip.image_overrides?.[slot] || original);
      row.querySelector("input").onchange = async event => {
        const file = event.target.files[0];
        if (!file) return;
        dialog.inert = true;
        try {
          const data = await asDataURL(file);
          const preview = new Image();
          preview.src = data;
          await preview.decode();
          changes[slot] = {name:file.name, data};
          show(changes[slot]);
        } catch { status.textContent = "图片无法读取，请重新选择。"; }
        finally { dialog.inert = false; }
      };
      row.querySelector("button").onclick = () => { changes[slot] = null; show(original); row.querySelector("input").value = ""; };
      find(".mv-edit-images").append(row);
    });
    const payload = () => ({expected, prompt:input.value, images:changes});
    const scope = "rewrite/" + board.number + "/" + index;
    const syncEditor = () => {
      const stale = expected !== (clip.edit_number || 0);
      find("[data-save]").disabled = stale;
      const task = operationStates[scope];
      operationButton(find("[data-rewrite]"), task, "生成提示词草稿", "正在重写本镜…");
      if (stale) {
        find("[data-rewrite]").disabled = true;
        status.textContent = "本镜已在其他页签更新。可复制当前草稿，重新打开后再保存。";
      }
      find("[data-draft]").hidden = !task?.result?.prompt;
      if (task?.error && status.dataset.trace !== task.trace) {
        status.textContent = task.error;
        status.dataset.trace = task.trace;
      }
    };
    refreshEditor = syncEditor;
    syncEditor();
    find("[data-draft]").onclick = () => {
      input.value = operationStates[scope].result.prompt;
      status.textContent = "已载入草稿，点击保存后生效。";
    };
    run("[data-rewrite]", "正在生成提示词草稿…", async () => {
      const result = await submitOperation(endpoint + "/rewrite", {expected, images:changes}, operationStates[scope]?.trace || "");
      input.value = result.prompt;
      status.textContent = "已载入新草稿，点击保存后生效。";
    });
    run("[data-save]", "正在保存…", async () => {
      const edited = await api(endpoint, {method:"PUT", headers:{"Content-Type":"application/json"},
        body:JSON.stringify(payload())});
      Object.assign(clip, edited);
      onSaved();
      dialog.close();
      notice("本镜设置已保存。");
    });
    document.body.append(dialog);
    dialog.onclose = () => {
      if (refreshEditor === syncEditor) refreshEditor = null;
      dialog.remove();
    };
    dialog.showModal();
  }

  function displayBoard(board) {
    get("calls-link").href = callsHref("mv_record_id", board.record_id);
    get("listening").hidden = !board.music_listening;
    get("listening-text").textContent = board.music_listening?.text || "";
    const effectivePrompt = clip => clip.revisions?.at(-1) ?? clip.prompt;
    shotObserver?.disconnect();
    get("output").replaceChildren();
    get("jumps").replaceChildren();
    const path = "/mv/records/" + board.record_id + "/versions/" + board.number;
    const analysisSelect = get("analysis-version");
    get("analysis-options").hidden = !currentRecord;
    const analysisNumbers = board.listening_versions || [];
    analysisSelect.replaceChildren(...analysisNumbers.map(n => new Option("听感 V" + n, n)));
    if (!board.listening_version) analysisSelect.add(new Option("未使用听感", "0"));
    analysisSelect.value = String(board.listening_version || 0);
    get("analysis-preview").textContent = board.music_listening?.text || "未使用听感";
    analysisSelect.onchange = async () => {
      const n = analysisSelect.value;
      try {
        const report = n === "0" ? null : await api(path + "/listening/" + n);
        if (analysisSelect.value === n && get("analysis-new").onclick === analyzeHandler)
          get("analysis-preview").textContent = report?.text || "未使用听感";
      } catch (error) { notice(error.message, true); }
    };
    const analyze = get("analysis-new");
    const listeningScope = "listening/" + board.number;
    const analyzeHandler = () => action(analyze, async () => {
      const report = await submitOperation(path + "/listening", {}, operationStates[listeningScope]?.trace || "");
      if (analyze.onclick !== analyzeHandler || location.hash !== hash || get("analysis-options").hidden) return;
      if (![...analysisSelect.options].some(o => o.value === String(report.version)))
        analysisSelect.add(new Option("听感 V" + report.version, report.version));
      analysisSelect.value = String(report.version);
      get("analysis-preview").textContent = report.text;
      notice("听感已保存，可用于生成新版分镜。");
    });
    analyze.onclick = analyzeHandler;
    get("delete-version").onclick = function deleteVersion() {
      const last = get("version").options.length === 1;
      const description = last
        ? `V${board.number} 是最后一个分镜版本。删除后，整条 MV 制作记录、素材和所有成片都将一并删除。确定删除？`
        : `确定删除分镜版本 V${board.number} 及该版本的视频任务和成片？`;
      confirmDelete(last ? "删除最后一个分镜版本及制作记录" : "删除当前分镜版本", description, async () => {
        const result = await api(path + (last ? "?delete_if_last=true" : ""), {method:"DELETE"});
        if (location.hash === hash && get("delete-version").onclick === deleteVersion) {
          if (result.next_version) location.replace(`#mv/${board.record_id}?version=${result.next_version}`);
          else if (currentRecord) location.replace("#mv");
          else {
            get("result").hidden = true;
            updateBackToShots();
            await refreshRecords();
          }
        }
        return {...result, message:`已删除分镜版本 V${board.number}${result.next_version ? "。" : " 及整条制作记录。"}`};
      });
    };
    const cards = [];
    const syncClips = [];
    const framePickers = [];
    const picker = get("jumps");
    function updateJumpStatus(index, labelText, state) {
      const option = picker.options[index];
      if (option.dataset.state !== state) option.dataset.state = state;
      const label = `分镜 ${index + 1}/${board.clips.length} · ${labelText} · ${option.dataset.detail}`;
      if (option.text !== label) option.text = label;
    }
    let requestedShot = null;
    let requestedShotTimer;

    const lyrics = board.lyric_ranges;
    get("lyrics").hidden = !Array.isArray(lyrics);
    get("lyrics-text").textContent = lyrics?.map(row => {
      const range = formatClipTime(row.start) + "–" + formatClipTime(row.end);
      return range + (row.timing === "whole_audio" ? "（整段转写）" : "") + "  " + row.text;
    }).join("\n") || "本次未识别到歌词。";
    const setActiveShot = index => {
      if (picker.selectedIndex !== index) picker.selectedIndex = index;
      get("jump-prev").disabled = index <= 0;
      get("jump-next").disabled = index >= cards.length - 1;
      updateBackToShots();
    };
    function jumpTo(index) {
      const card = cards[index];
      if (!card) return;
      requestedShot = index;
      clearTimeout(requestedShotTimer);
      requestedShotTimer = setTimeout(() => {
        requestedShot = null;
        if (card.isConnected) syncActiveShot();
      }, 1500);
      setActiveShot(index);
      card.querySelector("h3").focus({preventScroll:true});
      card.scrollIntoView({block:"start", behavior:matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"});
    }
    picker.onchange = () => jumpTo(picker.selectedIndex);
    get("jump-prev").onclick = () => jumpTo(picker.selectedIndex - 1);
    get("jump-next").onclick = () => jumpTo(picker.selectedIndex + 1);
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
      if (cards.length && scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 1) {
        setActiveShot(cards.length - 1);
        return;
      }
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
    onShotScroll = syncActiveShot;
    shotObserver = new IntersectionObserver(syncActiveShot, {
      rootMargin:"-18% 0px -68% 0px",
      threshold:0
    });
    let timer;
    let sequence = 0;
    const hash = location.hash;
    const active = () => cards[0]?.isConnected && location.hash === hash && !get("result").hidden;
    function syncOperations() {
      const version = operationStates.version;
      const listening = operationStates[listeningScope];
      const versionBusy = Object.entries(operationStates).some(([scope, task]) => task.status === "running" &&
        (scope === "version" || scope === listeningScope || scope.startsWith("rewrite/" + board.number + "/")));
      const activeVideo = cards.some(card => card.querySelector("[data-generate]").dataset.active === "true");
      get("delete-version").disabled = versionBusy || activeVideo;
      get("delete").disabled = activeVideo || Object.values(operationStates).some(task => task.status === "running");
      if (currentRecord) operationButton(generate, version, "生成新版本分镜", "正在生成新版本分镜…");
      operationButton(analyze, listening, "重新分析听感", "正在分析听感…");
      const report = listening?.result?.version;
      if (report && ![...analysisSelect.options].some(o => o.value === String(report)))
        analysisSelect.add(new Option("听感 V" + report, report));
      const status = get("operation-status");
      const message = [version?.error && "新版分镜：" + version.error, listening?.error && "听感分析：" + listening.error].filter(Boolean).join(" · ");
      if (status.textContent !== message) status.textContent = message;
      const number = version?.result?.number;
      const versions = get("version");
      if (number && !Array.from(versions.options).some(option => option.value === String(number))) {
        const selected = versions.value;
        versions.add(new Option("V" + number, number), 0);
        versions.value = selected;
      }
      refreshEditor?.();
    }
    syncOperations();
    let operationSequence = 0;
    const poll = async () => {
      clearTimeout(operationTimer);
      const attempt = ++operationSequence;
      try {
        const states = await api("/mv/records/" + board.record_id + "/operations");
        if (refreshOperations !== poll || location.hash !== hash || attempt !== operationSequence) return;
        operationStates = states;
        syncOperations();
      } catch { /* Retry transient read failures without unlocking active tasks. */ }
      if (refreshOperations === poll && location.hash === hash && attempt === operationSequence)
        operationTimer = setTimeout(poll, 2000);
    };
    refreshOperations = poll;
    operationTimer = setTimeout(poll, 2000);
    async function refresh() {
      clearTimeout(timer);
      const run = ++sequence;
      try {
        const jobs = await api(path + "/videos");
        if (run !== sequence || !active()) return;
        cards.forEach((card, index) => {
          framePickers[index].update(jobs);
          const history = jobs.filter(job => job.request.clip_index === index);
          const running = history.find(job => ["queued", "running"].includes(job.status));
          const latest = running || history[0];
          showVideoMetadata(card.querySelector("[data-task-details]"), latest?.status === "succeeded" ? null : latest?.request, false);
          const pending = ["queued", "running"].includes(latest?.status);
          const cancel = card.querySelector("[data-cancel-running]");
          cancel.hidden = !(pending && (latest.request.remote_id || latest.status === "queued") && !latest.cancel_state && latest.progress !== "正在下载 MP4");
          cancel.dataset.job = latest?.id || "";
          const cancelling = pending && latest.cancel_state;
          card.querySelector("[data-generate]").dataset.active = String(pending);
          card.querySelector("[data-generate]").disabled = pending || card.dataset.submitting === "true";
          const videos = history.filter(job => job.status === "succeeded");
          const generateClip = card.querySelector("[data-generate]");
          generateClip.className = videos.length ? "secondary" : "primary";
          generateClip.textContent = pending ? (latest.status === "queued" ? "排队中…" : "正在生成…") :
            latest?.status === "failed" ? "重试生成…" : videos.length ? "再次生成…" : "生成视频…";
          const status = card.querySelector("[data-clip-status]");
          const latestVideo = videos[0];
          const ratio = latestVideo?.request.ratio === "adaptive" ? "自适应" : latestVideo?.request.ratio;
          const submitting = card.dataset.submitting === "true";
          status.dataset.state = submitting ? "running" : latest?.status || "idle";
          const jumpState = {queued:"排队中", running:"生成中", succeeded:"已生成", failed:"生成失败",
            interrupted:"任务中断", cancelled:"已取消"}[latest?.status] || "尚未生成";
          updateJumpStatus(index, submitting ? "正在提交"
            : cancelling ? "正在确认取消" : latest?.can_resume_query ? "状态查询中断" : pending && latest.progress ? latest.progress : jumpState,
            status.dataset.state);
          status.textContent = submitting ? "正在提交…" : cancelling ? "正在确认取消" : latest?.status === "cancelled" ? "已取消" : latest?.can_resume_query ? "状态查询中断" : latest?.error || (pending
            ? latest.progress || (latest.status === "queued" ? "排队中" : "生成中")
            : latest?.status === "succeeded"
              ? `已生成 · ${videos.length} 个版本 · ${latestVideo?.request.resolution || "分辨率未知"} · ${ratio || "比例未知"}`
              : latest?.status === "failed" ? "生成失败 · 可重新生成"
                : latest?.status === "interrupted" ? "任务中断 · 可重新生成" : "尚未生成");
          const callLink = card.querySelector("[data-video-calls]");
          const recovery = card.querySelector("[data-query-recovery]");
          const choices = recovery.querySelector("select");
          const resumable = history.filter(job => job.can_resume_query);
          const ids = resumable.map(job => job.id).join(",");
          if (choices.dataset.ids !== ids) {
            const previous = choices.value;
            choices.replaceChildren(...resumable.map(job => new Option(date(job.created_at) + " · " + job.request.remote_id.slice(-8), job.id)));
            if (resumable.some(job => job.id === previous)) choices.value = previous;
            choices.dataset.ids = ids;
          }
          recovery.hidden = !resumable.length;
          const cancelSelected = recovery.querySelector("[data-cancel-selected]");
          choices.onchange = () => {
            cancelSelected.hidden = !resumable.some(job => job.id === choices.value && !job.cancel_state);
            cancelSelected.disabled = pending;
          };
          choices.onchange();
          recovery.querySelector("button").disabled = pending || recovery.dataset.busy === "true";
          callLink.hidden = !latest;
          if (latest) callLink.href = callsHref("job_id", latest.id);
          if (pending || latest?.error) status.setAttribute("role", "status");
          else status.removeAttribute("role");
          const select = card.querySelector("[data-history]");
          if (!videos.length && select.options.length) {
            select.replaceChildren();
            delete select.dataset.latest;
            select.closest("[data-results]").hidden = true;
            const settings = card.querySelector(".clip-output-settings");
            const review = card.querySelector(".mv-regenerate-dialog");
            if (review.open) review.close();
            settings.hidden = false;
            settings.append(card.querySelector("[data-edit-clip]"), generateClip);
            const preview = card.querySelector("[data-video-preview]");
            if (preview.getAttribute("aria-expanded") === "true") preview.click();
            const player = card.querySelector("video");
            player.removeAttribute("src");
            player.load();
          }
          if (videos.length && (select.dataset.latest !== videos[0].id || select.options.length !== videos.length)) {
            select.parentElement.hidden = videos.length === 1;
            card.querySelector("[data-single-version]").hidden = videos.length !== 1;
            select.replaceChildren(...videos.map((job, i) => {
              const created = job.created_at && Number.isFinite(Date.parse(job.created_at)) ? " · " + date(job.created_at) : "";
              const option = new Option(`成片 V${videos.length-i}${created}`, job.id);
              option.dataset.label = option.text;
              return option;
            }));
            select.videoRequests = new Map(videos.map(job => [job.id, job.request]));
            if (videos.some(job => job.id === board.clips[index].selected_video))
              select.value = board.clips[index].selected_video;
            select.dataset.latest = videos[0].id;
            select.closest("[data-results]").hidden = false;
            card.querySelector("[data-sequence]").after(card.querySelector("[data-edit-clip]"));
            const settings = card.querySelector(".clip-output-settings");
            card.querySelector(".mv-clip-actions").after(generateClip);
            settings.hidden = true;
            select.onchange();
          }
        });
        syncOperations();
      } catch (error) {
        if (run !== sequence || !active()) return;
        const status = cards[0]?.querySelector("[data-clip-status]");
        if (status) {
          status.dataset.state = "error";
          status.setAttribute("role", "status");
          status.textContent = error.message;
        }
      } finally {
        if (run === sequence && active()) timer = setTimeout(refresh, 3000);
      }
    }
    let snapshotRead = 0;
    refreshSnapshot = async path => {
      if (!active() || (path && path !== "/mv/records/" + board.record_id && !path.startsWith("/mv/records/" + board.record_id + "/"))) return;
      const read = ++snapshotRead;
      const priorName = get("title").textContent;
      const ownerPath = "/mv/records/" + board.record_id;
      try {
        const record = await api(ownerPath + "?version=" + board.number);
        if (!active() || read !== snapshotRead) return;
        if (currentRecord && !nameEditing && !nameSaving && priorName === get("title").textContent) {
          get("title").textContent = get("name").value = record.name;
          const picker = get("version");
          if (Array.from(picker.options, o => o.value).join() !== record.versions.map(v => v.number).join()) {
            picker.replaceChildren(...record.versions.map(v => new Option("V" + v.number + " · " + date(v.created_at), v.number)));
            picker.value = board.number;
          }
        }
        record.snapshot.clips.forEach((updated, index) => syncClips[index]?.(updated));
        refreshEditor?.();
        void refresh();
      } catch (error) {
        if (!active() || read !== snapshotRead || error.status !== 404) return;
        if (!currentRecord) { get("result").hidden = true; return; }
        try {
          const latest = await api(ownerPath);
          if (active()) location.replace("#mv/" + board.record_id + "?version=" + latest.number);
        } catch (missing) { if (active() && missing.status === 404) location.hash = "#mv"; }
      }
    };
    refreshBoardState = owner => {
      if ((!owner || owner === board.record_id) && active()) {
        void poll();
        void refresh();
      }
    };
    board.clips.forEach((clip, index) => {
      const card = document.createElement("article");
      card.className = "panel prompt-card";
      card.dataset.clipIndex = index;
      const heading = "分镜 " + (index + 1);
      const duration = Math.max(0, Number(clip.end) - Number(clip.start)).toFixed(2).replace(/\.?0+$/, "");
      card.innerHTML = `<header class="clip-heading"><h3 tabindex="-1">${heading}</h3>
        <div class="mv-shot-status">
        <span class="clip-status" data-clip-status data-state="loading">读取生成状态…</span>
        <button class="text-button danger" type="button" data-cancel-running hidden>取消生成</button>
        <a class="icon-button" data-video-calls hidden aria-label="查看视频调用" title="查看视频调用">${icon("clock")}</a></div>
        <p class="clip-meta muted"><span>原曲 ${formatClipTime(clip.start)}–${formatClipTime(clip.end)}</span><span>${duration} 秒</span></p><div class="mv-shot-actions"><button class="text-button" data-picture>${board.images[clip.picture - 1]?.url ? `<img class="mv-shot-thumb" src="${esc(board.images[clip.picture - 1].url)}" alt="" loading="lazy">` : ""}主参考图 #${esc(clip.picture)}</button><button class="text-button" data-audition>试听本镜原曲</button></div></header>
        <details class="mv-metadata" data-task-details hidden><summary>本次任务详情</summary><div class="mv-metadata-groups"></div></details>
        <div class="mv-history-toolbar" data-query-recovery hidden>
          <label>查询中断的任务 <select></select></label>
          <button class="secondary" type="button">继续查询</button>
          <button class="text-button danger" type="button" data-cancel-selected hidden>取消生成</button>
        </div>
        ${clip.plan ? `<p class="mv-cut-reason"><strong>${esc(clip.plan.entry)}</strong> · ${esc(clip.plan.reason)}</p>` : ""}
        <div class="clip-output-row">
          <section class="mv-saved-settings" data-results hidden aria-label="分镜 ${index+1} 成片">
            <span data-single-version></span>
            <label class="mv-take-picker" hidden>成片版本<select data-history></select></label>
            <button type="button" class="primary mv-preview-toggle" data-video-preview aria-expanded="false" aria-controls="mv-player-${index}">${icon("eye")}<span>预览</span></button>
            <div class="mv-history-actions">
              <button class="secondary" data-adopt>选用</button>
              <span class="mv-clip-actions"><button class="secondary" type="button" data-sequence>连看</button></span>
              <span class="mv-file-actions">
                <a class="icon-button" data-download download aria-label="下载 MP4" title="下载 MP4">${icon("download")}</a>
                <button type="button" class="icon-button danger" data-delete-video aria-label="删除此成片" title="删除此成片">${icon("trash")}</button>
              </span>
              <details class="mv-more" hidden><summary aria-label="更多成片操作">更多</summary></details>
            </div>
            <div class="mv-preview-panel" id="mv-player-${index}" hidden>
              <div class="video-player"><video playsinline preload="none" aria-label="${heading}成片"></video></div>
            </div>
          </section>
          <div class="mv-result-info">
            <details class="mv-metadata" data-result-details hidden><summary>详情</summary><div class="mv-metadata-groups"></div></details>
            <div class="mv-frame-history"></div>
          </div>

        </div>
        <div class="mv-prompt-tools">
          <details class="mv-prompt-disclosure" data-prompt-disclosure>
            <summary>完整分镜提示词</summary><pre class="h3-prompt"></pre>
          </details>
          <button class="icon-button mv-prompt-copy" data-copy aria-label="复制本段提示词" title="复制本段提示词">${icon("copy")}</button>
        </div>
          <div class="clip-output-settings">
            <button class="secondary" type="button" data-edit-clip>编辑</button>
            <button type="button" class="primary" data-generate aria-haspopup="dialog">生成视频…</button>
          </div>
          <dialog class="mv-regenerate-dialog" aria-labelledby="mv-review-title-${index}">
            <h3 id="mv-review-title-${index}"></h3>
            <div class="mv-regenerate-body"><div class="mv-output-fields">
            <label>分辨率 <select data-resolution>${["360p","416p","480p","540p","640p","720p","768p","832p","928p","1024p","1080p"].map(r => `<option${r === "720p" ? " selected" : ""}>${r}</option>`).join("")}</select></label>
            <label>画面比例 <select data-ratio><option value="adaptive">自适应</option>${["16:9","3:2","4:3","1:1","3:4","2:3","9:16","21:9"].map(r => `<option>${r}</option>`).join("")}</select></label>
            <label class="edit-local" data-seed-choice hidden><input type="checkbox" data-reuse-seed><span></span></label>
            <button type="button" class="text-button" data-frame-toggle aria-expanded="false" aria-controls="mv-frames-${index}">首尾帧 · 可选</button>
            <div class="mv-frame-slots" data-frames id="mv-frames-${index}" hidden></div></div></div>
            <div class="mv-review-actions"><button type="button" class="secondary" data-dismiss>取消</button>
              <button type="button" class="primary" data-confirm-version>生成新版本</button></div>
          </dialog>`;
      const actions = card.querySelector(".mv-history-actions");
      const more = actions.querySelector(".mv-more");
      const extra = document.createElement("div");
      extra.className = "mv-extra-actions";
      more.append(extra);
      const resultInfo = card.querySelector(".mv-result-info");
      const diagnostics = [card.querySelector("[data-result-details]"), card.querySelector(".mv-frame-history")];
      function sizeActions() {
        more.hidden = card.clientWidth >= 560;
        if (!more.hidden && diagnostics[0].parentElement !== extra) {
          extra.append(...diagnostics);
        } else if (more.hidden && diagnostics[0].parentElement === extra) {
          more.open = false;
          resultInfo.append(...diagnostics);
        }
      }
      new ResizeObserver(sizeActions).observe(card);
      const preview = card.querySelector("[data-video-preview]");
      const previewPanel = card.querySelector(".mv-preview-panel");
      const video = previewPanel.querySelector("video");
      preview.onclick = () => {
        previewPanel.hidden = !previewPanel.hidden;
        preview.setAttribute("aria-expanded", String(!previewPanel.hidden));
        preview.querySelector("span").textContent = previewPanel.hidden ? "预览" : "收起";
        if (previewPanel.hidden) video.pause();
      };
      attachTrackControls(video);
      const recovery = card.querySelector("[data-query-recovery]");
      function confirmCancel(jobId) {
        confirmDelete("取消视频生成", `取消 V${board.number} 的${heading}任务？如果视频已完成，仍会保存成片。`, async () => {
          await api("/jobs/" + encodeURIComponent(jobId) + "/cancel", {method:"POST"});
          await refresh();
          return {message:"取消操作已登记，请查看分镜状态。"};
        }, "确认取消生成", "返回");
      }
      const cancel = card.querySelector("[data-cancel-running]");
      cancel.onclick = () => confirmCancel(cancel.dataset.job);
      recovery.querySelector("[data-cancel-selected]").onclick = () => confirmCancel(recovery.querySelector("select").value);
      const resume = recovery.querySelector("button");
      resume.onclick = async () => {
        recovery.dataset.busy = "true";
        try {
          const jobId = recovery.querySelector("select").value;
          await action(resume, () => api("/jobs/" + encodeURIComponent(jobId) + "/resume-query", {method:"POST"}));
        } finally {
          delete recovery.dataset.busy;
          await refresh();
        }
      };
      card.querySelector("[data-picture]").onclick = () => {
        const pic = clip.image_overrides?.[clip.picture] || board.images[clip.picture - 1];
        if (!pic) return notice("此参考图不可用", true);
        const dialog = document.createElement("dialog");
        dialog.className = "mv-frame-dialog";
        dialog.innerHTML = '<form method="dialog" class="section-heading"><h3></h3><button class="secondary">关闭</button></form><img class="mv-picture-preview">';
        dialog.querySelector("h3").textContent = heading + " · 主参考图 #" + clip.picture;
        const img = dialog.querySelector("img");
        img.alt = pic.name;
        img.src = pic.data || pic.url;
        dialog.onclose = () => dialog.remove();
        document.body.append(dialog);
        dialog.showModal();
      };
      const audition = card.querySelector("[data-audition]");
      audition.onclick = async () => {
        if (!board.song?.url) return notice("此版本缺少原曲", true);
        const dialog = document.createElement("dialog");
        dialog.className = "mv-frame-dialog";
        dialog.innerHTML = '<form method="dialog" class="section-heading"><h3></h3><button class="secondary">关闭</button></form><audio preload="metadata"></audio>';
        dialog.querySelector("h3").textContent = heading + " · 原曲 " + formatClipTime(clip.start) + "–" + formatClipTime(clip.end);
        const player = dialog.querySelector("audio");
        let objectUrl;
        const start = Number(clip.start);
        const end = Number(clip.end);
        attachTrackControls(player, start, end);
        const loading = document.createElement("p");
        loading.setAttribute("role", "status");
        loading.textContent = "正在读取原曲…";
        dialog.append(loading);
        player.onloadedmetadata = () => {
          if (start >= player.duration) {
            loading.textContent = "此分镜的起点超出原曲时长。";
            return;
          }
          player.currentTime = start;
          loading.hidden = true;
          player.play().catch(() => {});
        };
        player.onseeking = () => {
          if (player.currentTime < start) player.currentTime = start;
          else if (player.currentTime > end) { player.pause(); player.currentTime = end; }
        };
        player.onplay = () => {
          if (player.currentTime >= end) player.currentTime = start;
        };
        player.onpause = () => { if (player.currentTime > end) player.currentTime = end; };
        player.ontimeupdate = () => {
          if (!player.paused && player.currentTime >= end) {
            player.pause();
            player.currentTime = end;
          }
        };
        player.onerror = () => { loading.hidden = false; loading.textContent = "无法播放此版本的原曲。"; };
        dialog.onclose = () => {
          player.pause();
          dialog.remove();
          if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
        document.body.append(dialog);
        audio.pause();
        dialog.showModal();
        try {
          const file = await storedBlob(board.song.url);
          if (!dialog.open) return;
          objectUrl = URL.createObjectURL(file);
          player.src = objectUrl + "#t=" + start + "," + end;
        } catch (error) { loading.textContent = error.message; }
      };
      const picker = setupFramePicker(card, board, index);
      card.querySelector("[data-sequence]").onclick = () => {
        cards.forEach(item => item.querySelector("video").pause());
        const histories = cards.map(item => item.querySelector("[data-history]"));
        showClipSequence(histories.map(select => select.value), index, get("title").textContent, histories,
          `vr-mv-sequence:${board.record_id}:${board.number}`);
      };
      framePickers.push(picker);
      const updatePrompt = () => {
        card.querySelector("[data-prompt-disclosure] pre").textContent = effectivePrompt(clip);
      };
      updatePrompt();
      card.querySelector("[data-edit-clip]").onclick = () => openClipEditor(board, index, path, updatePrompt);
      const title = card.querySelector("h3");
      title.id = "mv-shot-title-" + (index + 1);
      const jump = new Option("", index);
      jump.dataset.detail = `${formatClipTime(clip.start)} · ${clip.plan?.entry || "图 #" + clip.picture}`;
      get("jumps").add(jump);
      updateJumpStatus(index, "读取中", "loading");
      shotObserver.observe(card);
      card.querySelector("[data-copy]").onclick = () => copyPrompt(effectivePrompt(clip), "本段提示词已复制");
      const button = card.querySelector("[data-generate]");
      const status = card.querySelector("[data-clip-status]");
      const select = card.querySelector("[data-history]");
      card.querySelector("[data-delete-video]").onclick = () => {
        const jobId = select.value;
        const description = select.selectedOptions[0].text;
        confirmDelete("删除此成片", `删除 V${board.number} 的${heading}中选中的「${description}」及其 MP4？`, async () => {
          const player = card.querySelector("video");
          player.removeAttribute("src");
          player.load();
          try {
            const result = await api(path + "/clips/" + index + "/videos/" + encodeURIComponent(jobId), {method:"DELETE"});
            await refresh();
            return result;
          } catch (error) {
            if (select.value) select.onchange();
            throw error;
          }
        });
      };
      const adopt = card.querySelector("[data-adopt]");
      adopt.onclick = () => action(adopt, async () => {
        const selected = select.value;
        if (selected === clip.selected_video) return;
        try {
          await api(path + "/clips/" + index + "/adopt/" + selected, {method:"POST",
            headers:{"X-Previous-Video":clip.selected_video || ""}});
        } catch (error) { await refreshSnapshot(); throw error; }
        clip.selected_video = selected;
        select.onchange();
        for (const other of cards) {
          const history = other.querySelector("[data-history]");
          if (history !== select && history.value) history.onchange();
        }
      });
      function markSelected() {
        for (const option of select.options) {
          option.text = option.dataset.label + (option.value === clip.selected_video ? " · 已选用" : "");
        }
        card.querySelector("[data-single-version]").textContent = select.selectedOptions[0]?.text || "";
        const chosen = !!select.value && clip.selected_video === select.value;
        adopt.textContent = chosen ? "已选用" : "选用";
        adopt.setAttribute("aria-disabled", String(chosen));
      }
      syncClips[index] = updated => {
        if (updated.edit_number !== clip.edit_number) {
          Object.assign(clip, updated);
          updatePrompt();
        }
        clip.selected_video = updated.selected_video;
        markSelected();
      };
      select.onchange = () => {
        markSelected();
        const url = "/api/jobs/" + encodeURIComponent(select.value) + "/video";
        const player = card.querySelector("video");
        if (player.getAttribute("src") !== url + "?preview=true") player.src = url + "?preview=true";
        card.querySelector("[data-download]").href = url;
        const history = card.querySelector(".mv-frame-history");
        history.replaceChildren();
        const request = select.videoRequests.get(select.value);
        const detail = card.querySelector("[data-result-details]");
        const seed = request.result_seed ?? request.seed ?? board.seed;
        showVideoMetadata(detail, {...request, result_seed:seed}, true);
        if (seed != null && seed !== "") {
          const copy = document.createElement("button");
          copy.className = "text-button";
          copy.textContent = "复制种子";
          copy.onclick = () => copyPrompt(String(seed), "种子已复制");
          detail.querySelector(".mv-metadata-groups").append(copy);
        }
        const inputs = request.clip_inputs || {prompt:clip.prompt, images:board.images, revision:1};
        const provenance = document.createElement("details");
        provenance.innerHTML = "<summary>生成输入 · 提示词 R" + inputs.revision + "</summary><pre class='h3-prompt'></pre>";
        provenance.querySelector("pre").textContent = inputs.prompt;
        inputs.images.forEach((pic, i) => {
          const img = new Image();
          img.src = pic.url;
          img.alt = img.title = "图 " + (i + 1) + " · " + pic.name;
          provenance.append(img);
        });
        history.append(provenance);
        const source = request.first_frame?.job_id;
        if (source && index && board.clips[index-1].selected_video && select.videoRequests &&
            cards[index-1]?.querySelector("[data-history]").videoRequests?.has(source) &&
            board.clips[index-1].selected_video !== source) provenance.append("此成片仍接上一镜先前成片的尾帧。");
        if (request.video_url) provenance.append("已延续上一镜运镜 · ");
        for (const [role,label] of [["first_frame","首帧"],["last_frame","尾帧"]]) {
          if (!request[role]) continue;
          const img = new Image();
          img.src = request[role].url;
          img.alt = img.title = label + " · " + request[role].name;
          provenance.append(label, img);
        }
      };
      const review = card.querySelector(".mv-regenerate-dialog");
      const confirmVersion = review.querySelector("[data-confirm-version]");
      const reuseSeed = review.querySelector("[data-reuse-seed]");
      const dismiss = review.querySelector("[data-dismiss]");
      dismiss.onclick = () => review.close();
      review.onclick = event => {
        if (event.target !== review || event.detail > 1) return;
        const rect = review.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) review.close();
      };
      button.onclick = () => {
        if (review.open || button.disabled) return;
        const anchor = button.getBoundingClientRect();
        const hasVideo = select.options.length > 0;
        review.querySelector("h3").textContent = hasVideo ? "生成" + heading + " 的新版本" : "生成" + heading + " 的视频";
        confirmVersion.textContent = hasVideo ? "生成新版本" : "确认生成";
        reuseSeed.parentElement.hidden = !hasVideo;
        reuseSeed.checked = false;
        if (hasVideo) {
          const request = select.videoRequests.get(select.value);
          reuseSeed.value = request.result_seed ?? request.seed ?? board.seed ?? "";
          reuseSeed.disabled = reuseSeed.value === "";
          reuseSeed.checked = !reuseSeed.disabled;
          reuseSeed.nextElementSibling.textContent = reuseSeed.disabled ? "此成片未记录种子" : "沿用此成片种子 " + reuseSeed.value;
          review.querySelector("[data-resolution]").value = request.resolution || "720p";
          review.querySelector("[data-ratio]").value = request.ratio || "adaptive";
          picker.restore(request);
        } else {
          picker.updateSummary();
        }
        review.showModal();
        if (!matchMedia("(max-width: 600px)").matches) {
          const left = Math.max(8, Math.min(innerWidth - review.offsetWidth - 8, anchor.left));
          const top = anchor.top >= review.offsetHeight + 8 ? anchor.top - review.offsetHeight - 8 :
            Math.min(innerHeight - review.offsetHeight - 8, anchor.bottom + 8);
          review.style.setProperty("--review-left", left + "px");
          review.style.setProperty("--review-top", Math.max(8, top) + "px");
        }
        review.classList.remove("reverse-confirm");
        const target = confirmVersion.getBoundingClientRect();
        if (target.left < anchor.right && target.right > anchor.left &&
            target.top < anchor.bottom && target.bottom > anchor.top) review.classList.add("reverse-confirm");
        review.querySelector("[data-resolution]").focus({preventScroll:true});
      };
      confirmVersion.onclick = event => {
        if (!review.open || event.detail > 1 || button.disabled) return;
        review.close();
        void submitVideo();
      };
      async function submitVideo() {
        if (button.disabled || card.dataset.submitting === "true") return;
        button.disabled = true;
        card.dataset.submitting = "true";
        status.dataset.state = "running";
        status.setAttribute("role", "status");
        status.textContent = "正在提交…";
        updateJumpStatus(index, "正在提交", "running");
        try {
          await post(path + "/clips/" + index + "/videos", {
            ...(reuseSeed.checked ? {seed:reuseSeed.value} : {}),
            ...await picker.submission(), edit_number:clip.edit_number || 0, resolution:card.querySelector("[data-resolution]").value, ratio:card.querySelector("[data-ratio]").value
          });
          delete card.dataset.submitting;
          taskChannel?.postMessage(board.record_id);
          await refresh();
        } catch (error) {
          delete card.dataset.submitting;
          status.dataset.state = "failed";
          status.setAttribute("role", "status");
          status.textContent = error.message;
          button.disabled = false;
          updateJumpStatus(index, "提交失败", "failed");
          if (error.message.includes("已有视频生成任务")) await refresh();
        }
      }
      cards.push(card);
      get("output").append(card);
    });
    refresh();
  }
  async function generateStoryboard() {
    if (!validate()) return;
    if ((!song && !savedSong) || !images.length) {
      const missingSong = !song && !savedSong;
      get("feedback").textContent = !images.length && missingSong ? "请先添加参考图并选择歌曲。" :
        missingSong ? "请选择歌曲。" : "请添加至少一张参考图。";
      get(images.length ? "audio-add" : "add").focus();
      return;
    }
    const composer = generate.closest(".mv-composer");
    const id = currentRecord;
    const generation = viewGeneration;
    const previous = operationStates.version?.trace || "";
    const hash = location.hash;
    composer.inert = true;
    get("detail-tools").inert = true;
    generate.textContent = "正在生成分镜…";
    try {
      if (get("analysis-new").disabled) throw new Error("请等待听感分析完成。");
      if (gallery.querySelector(".mv-photo-change:disabled")) throw new Error("参考图正在替换，请稍后重试。");
      const pictures = images.map(card => card.firstChild);
      if (pictures.some(img => !img.naturalWidth)) throw new Error("参考图仍在加载，请稍后重试。");
      const source = song || await storedBlob(savedSong.url);
      const songName = song?.name || savedSong.name;
      const body = {strategy: strategy.value, max_shot: Number(shotMenu.value),
        instruction:get("prompt").value, seed:get("seed").value.trim(), song_name:songName,
        image_names:pictures.map(img => img.alt)};
      if (savedSong && !get("analysis-options").hidden) body.listening_version = Number(get("analysis-version").value);
      body.images = await Promise.all(pictures.map(async img => img.src.startsWith("data:") ? img.src : asDataURL(await storedBlob(img.src))));
      Object.assign(body, await songPCM(source));
      body.song_data = (await asDataURL(source)).split(",")[1];
      const result = id ? await submitOperation("/mv/records/" + id + "/versions", body, previous)
                        : await post("/mv/storyboard", body);
      if (generation !== viewGeneration || location.hash !== hash) return;
      try {
        if (localStorage.getItem(promptKey) === body.instruction) localStorage.removeItem(promptKey);
      } catch {}
      location.hash = `mv/${result.record_id || id}?version=${result.number}`;
    } catch (error) {
      if (generation === viewGeneration && location.hash === hash) {
        const feedback = get("feedback");
        feedback.textContent = error.message;
        if (error.callTrace) {
          const link = document.createElement("a");
          link.href = callsHref("job_id", error.callTrace);
          link.textContent = "查看本次调用";
          feedback.append(" ", link);
        }
      }
    } finally {
      composer.inert = false;
      get("detail-tools").inert = false;
      generate.textContent = currentRecord ? "生成新版本" : "生成分镜";
    }
  }
  generate.onclick = () => action(generate, () => currentRecord ? generateStoryboard()
    : withBrowserTask("mv-new", generateStoryboard));
  document.addEventListener("vr-task-state", () => {
    if (currentRecord || generate.hasAttribute("aria-busy")) return;
    generate.disabled = browserTasks.has("mv-new");
    generate.textContent = generate.disabled ? "正在生成分镜…" : "生成分镜";
  });
  audio.onerror = () => { get("feedback").textContent = "无法预览这首歌曲，请点击「更换歌曲」重新选择。"; };
})();
