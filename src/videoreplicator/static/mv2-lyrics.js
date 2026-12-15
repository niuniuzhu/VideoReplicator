import {$, esc, time} from "./ui.js";
import {post} from "./http.js";
import {stamp} from "./app.js";
// `place(row, index)` may return the element each lyric line belongs in (for
// example its song section); editing is then delegated from `results`.
// `editWarning()` may return what saving an edit will undo; it shows under the open line.
export function renderLyrics(results, project, post, {place, getRevision, onSaved, editWarning} = {}) {
  const rows = project.lyric_ranges?.length ? project.lyric_ranges : [{text:project.lyrics}];
  const values = rows.map(row => row.text || "");
  let revision = project.updated;
  const label = index => values[index] || (rows.length === 1 ? "未识别到歌词" : "…");
  const lines = rows.map((row, index) => {
    const timed = row.timing !== "whole_audio" && Number.isFinite(row.start);
    const stamp = timed ? `<button type="button" class="text-button v2-cue-time" data-time="${row.start}">${time(row.start)}</button>` : "";
    const tag = project.lyrics_editable ? 'button type="button"' : "span";
    return `<div class="${timed ? "v2-cue" : ""}">${stamp}<div class="lyric-cell"><${tag} class="lyric-line" data-line="${index}">${esc(label(index))}</${project.lyrics_editable ? "button" : "span"}></div></div>`;
  });
  let section;
  if (place) {
    rows.forEach((row, index) => place(row, index).insertAdjacentHTML("beforeend", lines[index]));
    section = results;
  } else {
    results.insertAdjacentHTML("afterbegin", `<section class="v2-lyrics"><header><h3>歌词</h3></header>${lines.join("")}</section>`);
    section = results.firstElementChild;
  }
  if (!project.lyrics_editable) return;
  const field = document.createElement("textarea");
  field.className = "lyric-input";
  field.rows = 1;
  const error = document.createElement("div");
  error.className = "lyric-error";
  error.innerHTML = '<span role="alert" id="lyric-save-error"></span> <button class="text-button" type="button">重试</button>';
  const hint = document.createElement("p");
  hint.className = "lyric-hint";
  hint.id = "lyric-edit-hint";
  let active = null;
  let pending = null;
  let selection = 0;
  function closeLine(refocus) {
    error.remove();
    hint.remove();
    field.removeAttribute("aria-describedby");
    const line = active;
    active = null;
    field.replaceWith(line);
    if (refocus) line.focus({preventScroll:true});
  }
  function save(refocus = false) {
    if (!pending) pending = persist(refocus).finally(() => { pending = null; });
    return pending;
  }
  async function persist(refocus) {
    if (!active) return true;
    const index = Number(active.dataset.line);
    const text = field.value.trim();
    if (values[index] !== text) {
      field.readOnly = true;
      try {
        const next = values.slice();
        next[index] = text;
        const expected = getRevision ? getRevision() : revision;
        const saved = await post("lyrics?expected=" + encodeURIComponent(expected), next, "PUT");
        revision = saved.updated;
        values[index] = text;
        active.textContent = label(index);
        onSaved?.(saved);
      } catch (cause) {
        error.firstElementChild.textContent = "保存失败：" + cause.message;
        field.after(error);
        field.setAttribute("aria-describedby","lyric-save-error");
        field.focus();
        return false;
      } finally {
        field.readOnly = false;
      }
    }
    closeLine(refocus);
    return true;
  }
  async function select(line) {
    const request = ++selection;
    if (!(await save()) || request !== selection || !line.isConnected) return;
    active = line;
    field.value = values[Number(line.dataset.line)];
    field.setAttribute("aria-label", "第 " + (Number(line.dataset.line) + 1) + " 行歌词");
    line.replaceWith(field);
    hint.textContent = editWarning?.() || "";
    if (hint.textContent) {
      field.after(hint);
      field.setAttribute("aria-describedby", hint.id);
    }
    field.focus({preventScroll:true});
  }
  field.onblur = event => {
    if (active && !error.contains(event.relatedTarget)) save();
  };
  error.querySelector("button").onclick = () => save(true);
  section.addEventListener("click", event => {
    if (event.target.matches("[data-line]")) select(event.target);
  });
  section.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.target === field && event.key === "Escape" && !field.readOnly) {
      event.preventDefault();
      closeLine(true);
    } else if (event.target === field && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      save(true);
    }
  });
}
