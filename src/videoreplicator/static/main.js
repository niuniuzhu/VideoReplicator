// The page's one entry. The core evaluates in this order, as the classic scripts used to load;
// the video detail's story chain is imported apart (see `story` in app.js), so a broken story
// script leaves the library and the director desk working. mv2.js loads on demand from app.js.
import "./images.js";
import "./ui.js";
import "./catalog.js";
import {init} from "./app.js";
import "./activity.js";
import "./media-player.js";

try {
  await import("./storyboard.js");
} catch (error) {
  console.error("视频详情的故事脚本未能加载", error);
}
init();
