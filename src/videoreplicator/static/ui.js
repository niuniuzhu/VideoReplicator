// One replaceable listener per dynamic container; handlers capture its current render.
export function delegateClicks(container, handlers) {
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

export const $ = (id) => document.getElementById(id);
export const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

export const time = (v) =>
  `${Math.floor(v / 60)}:${String(Math.floor(v % 60)).padStart(2, "0")}`;

// Two-digit numbers: pad2 for a count that already starts at 1, shotNumber for a 0-based shot index.
export const pad2 = (n) => String(n).padStart(2, "0");
export const shotNumber = (index) => pad2(index + 1);

// Breakpoints: the same scale as the media queries (see tokens.css). narrowerThan("compact") is a
// MediaQueryList, so callers can read .matches and listen for "change".
const BREAKPOINTS = {phone: "32.5rem", compact: "40rem", tablet: "48rem", shell: "54rem", laptop: "70rem", desktop: "80rem", wide: "100rem"};
export const narrowerThan = (name) => matchMedia(`(width <= ${BREAKPOINTS[name]})`);

// Polled lists are rebuilt from markup. An unchanged list is left alone, and a rebuilt one puts focus
// back on the same control (matched by its data-* attributes, href or id), so a keyboard user is not
// thrown to the top of the page every few seconds.
export function replaceMarkup(element, markup) {
  if (element.dataset.markup === markup) return false;
  const focused = element.contains(document.activeElement) ? document.activeElement : null;
  const key = focused && [...focused.attributes].filter(a => a.name.startsWith("data-") || a.name === "href" || a.name === "id")
    .map(a => `[${a.name}="${CSS.escape(a.value)}"]`).join("");
  element.innerHTML = markup;
  element.dataset.markup = markup;
  if (key) {
    const again = element.querySelector(focused.localName + key);
    (again || element).focus({preventScroll: true});
  }
  return true;
}

// mm:ss song position; missing or negative times show as 00:00.
export const clock = (seconds) => {
  const s = Math.max(0, seconds || 0);
  return pad2(Math.floor(s / 60)) + ":" + pad2(Math.floor(s % 60));
};

export function readFileDataURL(file, errorMessage = "文件读取失败") {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(errorMessage));
    reader.readAsDataURL(file);
  });
}
