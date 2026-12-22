import { attach, cdp, evaluate, TimeoutError, unfocused } from "./debugger.js";
import { overlayCommand, staleRef } from "./control.js";
import { shotArea } from "../page.js";
const SCREENSHOT_TIMEOUT_MS = 6_000;
/** The longest edge a screenshot gets: models scale larger pictures down to about this anyway. */
const SCREENSHOT_MAX_EDGE = 1_568;
/** The viewport comes at its CSS size; a ref's box at the screen's full resolution, for small print. */
function screenshotClip(area, full, edge = SCREENSHOT_MAX_EDGE) {
  const { devicePixelRatio, x, y, width, height } = area;
  const scale = Math.min(
    full ? 1 : 1 / devicePixelRatio,
    edge / (Math.max(width, height) * devicePixelRatio),
  );
  return { x, y, width, height, scale };
}
/**
 * Takes a picture. A background tab without focus emulation may not be drawing, so a screencast runs
 * meanwhile to make it: turning emulation on would focus the field again and bring a frame back.
 */
async function drawn(tabId, capture) {
  if (!unfocused.has(tabId) || (await chrome.tabs.get(tabId)).active) return capture();
  await cdp(tabId, "Page.startScreencast", { format: "jpeg", quality: 10, maxWidth: 16, maxHeight: 16 });
  try {
    return await capture();
  } finally {
    await cdp(tabId, "Page.stopScreencast").catch(() => {});
  }
}

async function screenshot(tabId, params) {
  await attach(tabId);
  const ref = typeof params.ref === "string" && params.ref !== "" ? params.ref : null;
  const area = await evaluate(tabId, shotArea, ref);
  if (!area.found && ref !== null) throw staleRef(ref);
  if (area.width <= 0 || area.height <= 0) {
    throw new Error(
      ref === null
        ? "The tab's viewport has no size, so there is no picture. Read it with read instead."
        : `Ref ${ref} takes no space on the page, so there is nothing to show.`,
    );
  }
  await overlayCommand(tabId, { op: "hide" });
  try {
    const shot = await drawn(tabId, () =>
      cdp(
        tabId,
        "Page.captureScreenshot",
        {
          format: "jpeg",
          quality: params.quality ?? 80,
          captureBeyondViewport: false,
          clip: screenshotClip(area, ref !== null, params.max_edge),
        },
        SCREENSHOT_TIMEOUT_MS,
      ),
    );
    return { data: shot.data, mime_type: "image/jpeg" };
  } catch (error) {
    if (error instanceof TimeoutError) {
      throw new Error(
        "The browser is not drawing this tab because it is in the background, so there is no picture. Read it with read instead.",
      );
    }
    throw error;
  }
}

export { screenshot };
