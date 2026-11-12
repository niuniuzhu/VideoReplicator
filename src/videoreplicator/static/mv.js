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
    generate.textContent = id ? "生成新版本分镜" : "生成分镜";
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
    shotMenu.value = String(snapshot.max_shot);
    strategy.value = snapshot.strategy || (snapshot.clips?.some(clip => clip.plan) ? "planned" : "classic");
    validate();
    displayBoard({...snapshot, record_id:id, number:record.number});
    get("result").hidden = get("detail-tools").hidden = composer.hidden = false;
    updateBackToShots();
  };

  function setupFramePicker(card, board, index) {
    const panel = card.querySelector("[data-frames]");
    const toggle = card.querySelector("[data-frame-toggle]");
    const values = {};
    let motion;
    const roles = {first_frame:"首帧", last_frame:"尾帧"};
    const base = "/mv/records/" + board.record_id + "/frame-sources";
    const refreshers = [];
    let jobs = [];
    function updateSummary() {
      const selected = Object.keys(roles).filter(role => values[role]).map(role => roles[role]);
      toggle.textContent = "首尾帧 · " + (selected.length ? "已选" + selected.join("、") : "可选");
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
        choice.replaceChildren(img, "已选 · " + description);
        remove.hidden = false;
        library.textContent = "更换成片";
        status.textContent = "";
        updateSummary();
      }
      function recommend() {
        if (values[role] || panel.hidden) return;
        const incoming = board.clips[first ? index : index + 1]?.plan;
        if (incoming && incoming.entry !== "同镜续段") return;
        const job = jobs.find(j => j.request.clip_index === neighbor && j.status === "succeeded");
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
      remove.onclick = () => {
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
        recommend();
      };
      slot.querySelector("[data-upload]").onclick = () => file.click();
      file.onchange = async () => {
        const f = file.files[0];
        if (!f) return;
        file.value = "";
        try {
          if (f.size > 24 * 1024 ** 2) throw new Error("图片编码后超过 32 MiB");
          const url = await asDataURL(f);
          const img = new Image();
          img.alt = ""; img.src = url;
          await img.decode();
          if (img.naturalWidth * img.naturalHeight > 32000000) throw new Error("图片超过 3200 万像素");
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
          versions.replaceChildren(...numbers.map(n => new Option("V" + n, n)));
          versions.value = board.number;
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
    return {get values() { return motion.checked ? {...values, continue_motion:true} : values; },
      update(history) { jobs = history; if (!panel.hidden) refreshers.forEach(fn => fn()); }};
  }

  function showVideoMetadata(details, request, saved) {
    const metadata = request?.remote_metadata;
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
      ["分辨率", params.resolution], ["画面比例", params.ratio === "adaptive" ? "自适应" : params.ratio],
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
    details.querySelector("summary").textContent = [saved ? "成片详情" : "本次任务详情", ...summary].filter(Boolean).join(" · ");
    details.querySelector(".mv-metadata-groups").innerHTML = groups;
  }

  function displayBoard(board) {
    get("calls-link").href = callsHref("mv_record_id", board.record_id);
    get("listening").hidden = !board.music_listening;
    get("listening-text").textContent = board.music_listening?.text || "";
    fullPrompt = board.prompt;
    shotObserver?.disconnect();
    get("output").replaceChildren();
    get("jumps").replaceChildren();
    const path = "/mv/records/" + board.record_id + "/versions/" + board.number;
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
    const framePickers = [];
    const picker = get("jumps");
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
      card.querySelector("[data-prompt-disclosure]").open = true;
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
    async function refresh() {
      clearTimeout(timer);
      const run = ++sequence;
      try {
        const jobs = await api(path + "/videos");
        if (run !== sequence || !active()) return;
        cards.forEach((card, index) => {
          framePickers[index].update(jobs);
          const history = jobs.filter(job => job.request.clip_index === index);
          const latest = history[0];
          showVideoMetadata(card.querySelector("[data-task-details]"), latest?.status === "succeeded" ? null : latest?.request, false);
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
          const callLink = card.querySelector("[data-video-calls]");
          callLink.hidden = !latest;
          if (latest) callLink.href = callsHref("job_id", latest.id);
          if (pending || latest?.error) status.setAttribute("role", "status");
          else status.removeAttribute("role");
          const select = card.querySelector("[data-history]");
          if (!videos.length && select.options.length) {
            select.replaceChildren();
            delete select.dataset.latest;
            select.closest("[data-results]").hidden = true;
            card.querySelector("[data-video-preview]").open = false;
            const player = card.querySelector("video");
            player.removeAttribute("src");
            player.load();
          }
          if (videos.length && (select.dataset.latest !== videos[0].id || select.options.length !== videos.length)) {
            select.replaceChildren(...videos.map((job, i) => {
              const r = job.request;
              const seed = r.result_seed || board.seed || "随机";
              return new Option(`第 ${videos.length-i} 次成片 · ${r.resolution} · ${r.ratio === "adaptive" ? "自适应" : r.ratio} · 种子 ${seed}`, job.id);
            }));
            select.videoRequests = new Map(videos.map(job => [job.id, job.request]));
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
      card.innerHTML = `<header class="clip-heading"><h3 tabindex="-1">${heading}</h3>
        <div class="mv-shot-status">
        <span class="clip-status" data-clip-status data-state="loading">读取生成状态…</span>
        <a class="icon-button" data-video-calls hidden aria-label="查看视频调用" title="查看视频调用">${icon("clock")}</a></div>
        <p class="clip-meta muted"><span>原曲 ${formatClipTime(clip.start)}–${formatClipTime(clip.end)}</span><span>${duration} 秒</span><span>参考图 ${esc(clip.picture)}</span></p></header>
        <details class="mv-metadata" data-task-details hidden><summary>本次任务详情</summary><div class="mv-metadata-groups"></div></details>
        ${clip.plan ? `<p class="clip-meta"><strong>${esc(clip.plan.entry)}</strong> · ${esc(clip.plan.reason)}</p>` : ""}
        <div class="mv-prompt-tools">
          <details class="mv-prompt-disclosure" data-prompt-disclosure ${index === 0 ? "open" : ""}>
            <summary>完整英文提示词</summary><pre class="h3-prompt" lang="en"></pre>
          </details>
          <button class="icon-button mv-prompt-copy" data-copy aria-label="复制本段提示词" title="复制本段提示词">${icon("copy")}</button>
        </div>
        <div class="clip-output-row">
          <section class="clip-output-settings" aria-labelledby="mv-settings-${index}"><h4 id="mv-settings-${index}">视频输出</h4>
            <label>分辨率 <select data-resolution><option>480p</option><option selected>720p</option><option>1080p</option></select></label>
            <label>画面比例 <select data-ratio><option value="adaptive">自适应</option>${["16:9","4:3","1:1","3:4","9:16","21:9"].map(r => `<option>${r}</option>`).join("")}</select></label>
            <button type="button" class="text-button" data-frame-toggle aria-expanded="false" aria-controls="mv-frames-${index}">首尾帧 · 可选</button>
            <button class="primary" data-generate>生成视频</button>
            <div class="mv-frame-slots" data-frames id="mv-frames-${index}" hidden></div>
          </section>
          <section class="mv-saved-settings" data-results hidden aria-labelledby="mv-results-${index}"><h4 id="mv-results-${index}">历史成片</h4>
            <div class="mv-history-toolbar">
              <label>成片版本 <select data-history></select></label>
              <div class="mv-history-actions">
                <button class="secondary" type="button" data-sequence>连看</button>
                <a class="icon-button" data-download download aria-label="下载 MP4" title="下载 MP4"><svg aria-hidden="true"><use href="#i-download" /></svg></a>
                <button type="button" class="icon-button danger" data-delete-video aria-label="删除此成片" title="删除此成片">${icon("trash")}</button>
              </div>
            </div>
          <details class="mv-metadata" data-result-details hidden><summary>成片详情</summary><div class="mv-metadata-groups"></div></details>
          <details class="mv-video-preview" data-video-preview>
            <summary>${icon("eye")}<span>预览成片</span></summary>
            <div class="mv-frame-history"></div><video controls preload="none" aria-label="${heading}成片"></video>
          </details>
          </section>
        </div>`;
      const picker = setupFramePicker(card, board, index);
      card.querySelector("[data-sequence]").onclick = () => {
        cards.forEach(item => item.querySelector("video").pause());
        showClipSequence(cards.map(item => item.querySelector("[data-history]").value), index, get("title").textContent);
      };
      framePickers.push(picker);
      card.querySelector("pre").textContent = clip.prompt;
      const title = card.querySelector("h3");
      title.id = "mv-shot-title-" + (index + 1);
      get("jumps").add(new Option(`${heading} / ${board.clips.length} · ${formatClipTime(clip.start)}–${formatClipTime(clip.end)}`, index));
      shotObserver.observe(card);
      card.querySelector("[data-copy]").onclick = () => copyPrompt(clip.prompt, "本段提示词已复制");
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
      select.onchange = () => {
        const url = "/api/jobs/" + encodeURIComponent(select.value) + "/video";
        card.querySelector("video").src = url + "?preview=true";
        card.querySelector("[data-download]").href = url;
        const history = card.querySelector(".mv-frame-history");
        history.replaceChildren();
        const request = select.videoRequests.get(select.value);
        showVideoMetadata(card.querySelector("[data-result-details]"), request, true);
        if (request.video_url) history.append("已延续上一镜运镜 · ");
        for (const [role,label] of [["first_frame","首帧"],["last_frame","尾帧"]]) {
          if (!request[role]) continue;
          const img = new Image();
          img.src = request[role].url;
          img.alt = img.title = label + " · " + request[role].name;
          history.append(label, img);
        }
      };
      button.onclick = async () => {
        button.disabled = true;
        card.dataset.submitting = "true";
        status.dataset.state = "running";
        status.setAttribute("role", "status");
        status.textContent = "正在提交…";
        try {
          await post(path + "/clips/" + index + "/videos", {
            ...picker.values, resolution:card.querySelector("[data-resolution]").value, ratio:card.querySelector("[data-ratio]").value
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
      const body = {strategy: strategy.value, max_shot: Number(shotMenu.value),
        instruction:get("prompt").value, seed:get("seed").value.trim(), song_name:songName,
        image_names:pictures.map(img => img.alt)};
      body.images = await Promise.all(pictures.map(async img => img.src.startsWith("data:") ? img.src : asDataURL(await storedBlob(img.src))));
      Object.assign(body, await songPCM(source));
      body.song_data = (await asDataURL(source)).split(",")[1];
      const result = await post(id ? "/mv/records/" + id + "/versions" : "/mv/storyboard", body);
      if (generation !== viewGeneration || location.hash !== hash) return;
      if (id) location.hash = `mv/${id}?version=${result.number}`;
      else {
        get("version").replaceChildren(new Option("V" + result.number, result.number));
        displayBoard(result);
        get("result").hidden = false;
        updateBackToShots();
        await refreshRecords();
        notice("分镜已保存为新记录 V1。");
      }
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
  });
  get("copy").onclick = () => copyPrompt(fullPrompt, "分镜提示词已复制");
  audio.onerror = () => { get("feedback").textContent = "无法预览这首歌曲，点击文件名可更换。"; };
})();
