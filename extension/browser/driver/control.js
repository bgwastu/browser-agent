import { overlay } from "../overlay.js";
function message(error) {
  return error instanceof Error ? error.message : String(error);
}
/** How long the frame and pill stay after the agent's last call on a tab. */
const LINGER_MS = 15_000;
class StoppedError extends Error {}
/** Tabs whose page the user pressed Stop on: no calls until they press Resume. */
const stoppedTabs = new Set();
// Browser-session metadata survives service worker restarts, never a browser restart.
const owners = new Map();
// Prevent numeric access from interleaving with an unfinished opening batch.
const opening = new WeakSet();
const saveOwners = () => chrome.storage.session.set({ owners: [...owners] });
function releaseTab(id) {
  if (owners.delete(id)) return saveOwners();
}
const restored = chrome.storage.session.get(["stopped", "owners"]).then(async (saved) => {
  for (const id of saved.stopped ?? []) stoppedTabs.add(id);
  const open = new Set((await chrome.tabs.query({})).map((t) => t.id));
  for (const [id, owner] of saved.owners ?? []) if (open.has(id)) owners.set(id, owner);
});
async function stop(tabId, paused) {
  await restored;
  if (paused) {
    running.get(tabId)?.abort();
    stoppedTabs.add(tabId);
  } else stoppedTabs.delete(tabId);
  await chrome.storage.session.set({ stopped: [...stoppedTabs] });
}
chrome.runtime.onMessage.addListener((req, sender) => {
  if (req.type === "overlay-stop" && sender.tab) void stop(sender.tab.id, req.stopped);
  if (req.type === "resume-tab" && sender.url === chrome.runtime.getURL("popup.html")) {
    void stop(req.id, false).then(() =>
      overlayCommand(req.id, { op: "show", label: "Agent", busy: false, paused: false, linger_ms: 1000 }),
    );
  }
});
function stoppedError(tabId) {
  return new StoppedError(
    `The user pressed Stop on tab ${tabId}, so it is off limits until they press Resume on the page. ` +
      "Do not work around this (another tab on the same site counts too): tell the user what you were doing and ask them to resume.",
  );
}
/** Runs an overlay command; pages the extension cannot script (chrome://, the web store) simply have none. */
async function overlayCommand(tabId, command) {
  const run = chrome.scripting
    .executeScript({ target: { tabId }, func: overlay, args: [command] })
    .then(([frame]) => frame?.result ?? null)
    .catch(() => null);
  // A page that does not answer must not hold up the agent.
  return Promise.race([run, sleep(3_000).then(() => null)]);
}
/** Shows that the agent is using the tab, and learns whether the user stopped it there. Throws if they did. */
async function present(tabId, agent, busy) {
  const state = await overlayCommand(tabId, {
    op: "show",
    label: agent,
    busy,
    paused: stoppedTabs.has(tabId),
    linger_ms: LINGER_MS,
  });
  if (state?.stopped && !stoppedTabs.has(tabId)) await stop(tabId, true);
  if (busy && stoppedTabs.has(tabId)) throw stoppedError(tabId);
}
/** Moves the on-page cursor to where the agent is about to point. */
async function pointer(tabId, point, extra = {}) {
  const response = await overlayCommand(tabId, { op: "cursor", x: point.x, y: point.y, ...extra });
  if (response?.blocked) throw Error("The Stop control covers the target. Scroll it into view first.");
}
async function spotlight(tabId, ref) {
  await overlayCommand(tabId, { op: "focus", ref });
}
const running = new Map();
let paused = false;
chrome.storage.onChanged.addListener((c, area) => {
  if (area === "local" && c.paused) {
    paused = !!c.paused.newValue;
    if (paused) for (const call of running.values()) call.abort();
  }
});
function ensureActive(tabId) {
  if (stoppedTabs.has(tabId)) throw stoppedError(tabId);
  if (paused || (running.has(tabId) && !running.get(tabId)()))
    throw Error("Call paused or cancelled. Check the tab before retrying.");
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function staleRef(ref) {
  return new Error(
    `Ref ${ref} is not on the page now: the element is gone, hidden, or changed. Call read again and use a ref from it.`,
  );
}
export function setPaused(value) {
  paused = value;
}
chrome.tabs.onRemoved.addListener((id) => {
  void restored.then(() => releaseTab(id));
  void stop(id, false);
});

export {
  message,
  staleRef,
  ensureActive,
  sleep,
  running,
  paused,
  owners,
  opening,
  releaseTab,
  saveOwners,
  restored,
  stoppedTabs,
  stoppedError,
  present,
  overlayCommand,
  pointer,
  spotlight,
};
