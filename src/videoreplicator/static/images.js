// Pictures load late and sometimes not at all. Load and error events don't bubble, so one capturing
// listener marks every <img> for the stylesheet: a placeholder until it loads, a short text if it can't.
const FAILED = "图片无法显示";

document.addEventListener("load", event => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  image.dataset.loaded = "";
  if (!("broken" in image.dataset)) return;
  delete image.dataset.broken;
  if (image.alt === FAILED) image.alt = "";
}, true);

document.addEventListener("error", event => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  image.dataset.broken = "";
  if (!image.alt) image.alt = FAILED;
}, true);
