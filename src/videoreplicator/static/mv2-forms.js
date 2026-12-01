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
export const options = (list,n) => list.map((_,i)=>`<option value="${i+1}" ${i+1===n?"selected":""}>V${i+1}</option>`).join("");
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
    status.textContent = "正在处理…";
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
