export function img(asset) {
  const name = esc(asset.name);
  if (asset.missing) return `<span class="catalog-missing">缺失资产 · ${name}</span>`;
  return `<img src="/api/mv2/assets/${esc(asset.id)}" alt="${name}" loading="lazy">`;
}
export function selectedImageCaption(slot) {
  const name = slot.asset?.name;
  return name && name !== slot.name
    ? `<small class="v2-selected-image">用图：${esc(name)}</small>` : "";
}

export const link = (url,label) => `<a href="${esc(url)}">${esc(label)}</a>`;
export const submit = label => `<button class="primary" type="submit">${label}</button>`;
export function emptyStep(icon,title,description,actions){
  return `<section class="studio-empty-step"><svg aria-hidden="true"><use href="#i-${icon}"/></svg>
    <h2>${esc(title)}</h2><p class="muted">${esc(description)}</p><div class="v2-tools">${actions}</div></section>`;
}
export function nextStepAction(project,url){
  let route="audio", label="去上传歌曲";
  if(project.song){
    if(!project.listening || project.lyrics_ready===false){
      label=project.listening?"去识别歌词":"去分析歌曲";
    }else{
      const latest=project.scripts.length;
      const available=project.direction_batches?.some(batch=>batch.directions.some(d=>!d.deleted));
      route=latest?"script?v="+latest:"directions";
      label=latest?"继续剧本":available?"选择导演方案":"去生成导演方案";
    }
  }
  return `<a class="primary" href="${esc(url(route))}">${label}</a>`;
}
export const options = (list,n) => list.map((item,i)=>item.draft?"":`<option value="${i+1}" ${i+1===n?"selected":""}>V${i+1}</option>`).join("");
export function referenceFormat(ref) {
  return ref.aspect_ratio ? `<small>${[ref.subject_type,ref.layout,ref.aspect_ratio].filter(Boolean).map(esc).join(" · ")}</small>` : "";
}
export const versionSelect=(title,list,n)=>`<label>${title}<select name="version">${options(list,n)}</select></label>`;

export function bind(target, work) {
  const form = typeof target === "string" ? document.querySelector("#mv2-content #" + target) : target;
  if (!form) return;
  form.onsubmit = async event => {
    event.preventDefault();
    const button = event.submitter || form.querySelector("button");
    if (button.disabled) return;
    button.disabled = true;
    let status = form.querySelector("[role=status]");
    if (!status) {
      status = document.createElement("p");
      status.setAttribute("role", "status");
      form.append(status);
    }
    status.textContent = form.dataset.pending || "正在处理…";
    try {
      await work(new FormData(form));
      status.textContent = "已完成";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
}
