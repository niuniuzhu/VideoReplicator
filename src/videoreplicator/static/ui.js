// One replaceable listener per dynamic container; handlers capture its current render.
function delegateClicks(container, handlers) {
  container.onclick = (event) => {
    const button = event.target.closest("button");
    if (!button || button.disabled || !container.contains(button)) return;
    for (const [selector, handler] of Object.entries(handlers)) {
      if (button.matches(selector)) {
        handler(button);
        return;
      }
    }
  };
}

const $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

const time = (v) =>
  `${Math.floor(v / 60)}:${String(Math.floor(v % 60)).padStart(2, "0")}`;

function readFileDataURL(file, errorMessage = "文件读取失败") {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(errorMessage));
    reader.readAsDataURL(file);
  });
}
