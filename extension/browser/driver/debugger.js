import { message, ensureActive, sleep } from "./control.js";
import { consoleLog, networkLog, recordEvent } from "./recording.js";
import {
  evictFrames,
  fieldKind,
  focusRef,
  isFocused,
  locateRef,
  pointAt,
  readValue,
  shotArea,
  pageRoots,
  findRef,
  mainScroller,
} from "../page.js";
import { snapshotPage } from "../page/snapshot.js";
import { textWindow } from "../page/window.js";
import { identity } from "../page/references.js";
const CDP_VERSION = "1.3";
const CDP_TIMEOUT_MS = 10_000;
/** Chrome can leave an attach unanswered while another extension's frame takes the tab over. */
const ATTACH_TIMEOUT_MS = 4_000;
const IDLE_DETACH_MS = 60_000;
/** A tab recording logs stays attached this long without use. */
const RECORDING_DETACH_MS = 15 * 60_000;
/** A CDP call that got no answer in time; some actions fall back to the DOM on it. */
class TimeoutError extends Error {}
/** The debugger dropped under a command that may have run, so it was not sent again. */
class InterruptedError extends Error {
  constructor() {
    super(
      "Cut off when another extension took over the tab. It may already have happened: check the page before retrying.",
    );
  }
}
/** Commands that change nothing in the page, so running one twice is harmless. */
const REPEATABLE =
  /^(\w+\.enable|Page\.(getFrameTree|createIsolatedWorld|setWebLifecycleState|captureScreenshot|startScreencast|stopScreencast)|Emulation\.\w+|Network\.getResponseBody|Input\.setInterceptDrags)$/;
// ---------------------------------------------------------------- debugger
/** Tabs the debugger is attached to, with when they were last used. */
const attached = new Map();
const worlds = new Map();
/** Dialogs each tab opened (and the extension accepted) since its current action started. */
const dialogLog = new Map();
/** Tabs where the user cancelled the debugger, those Chrome dropped it from (no focus emulation), and those getting it back. */
const cancelled = new Set();
const unfocused = new Set();
const recovering = new Set();
/** The next ref number per tab, so a new document in the tab does not hand out an earlier page's refs again. */
const refCounters = new Map();
/** Per tab, each ref's last outline line without the ref, to find its element again after a re-render. */
const refLines = new Map();
/** Turns on the event domains that feed the logs. */
async function startRecording(tabId) {
  await cdp(tabId, "Runtime.enable").catch(() => undefined);
  await cdp(tabId, "Log.enable").catch(() => undefined);
  await cdp(tabId, "Network.enable", { maxPostDataSize: 20_000 }).catch(() => undefined);
}
/** Removes other extensions' frames, which keep the debugger out of the tab. */
async function evict(tabId) {
  const run = chrome.scripting
    .executeScript({ target: { tabId, allFrames: true }, func: evictFrames, injectImmediately: true })
    .catch(() => null);
  await Promise.race([run, sleep(3_000)]);
  await sleep(50);
}
/** chrome.debugger.attach, with a limit. A late success is picked up as "already attached". */
async function connect(tabId) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new TimeoutError(`The browser did not attach within ${ATTACH_TIMEOUT_MS / 1000} s.`)),
      ATTACH_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([chrome.debugger.attach({ tabId }, CDP_VERSION), late]);
  } finally {
    clearTimeout(timer);
  }
}
function forget(tabId) {
  attached.delete(tabId);
  worlds.delete(tabId);
}
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  if (reason === "canceled_by_user") cancelled.add(source.tabId);
  forget(source.tabId);
});
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  if (method === "Input.dragIntercepted") {
    dragWaiters.get(tabId)?.(params?.data ?? null);
    return;
  }
  if (method === "Page.frameNavigated" && !params.frame?.parentId) {
    worlds.delete(tabId);
    refLines.delete(tabId);
  }
  if (method !== "Page.javascriptDialogOpening") {
    recordEvent(tabId, method, params ?? {});
    return;
  }
  // Every dialog is accepted, so the page never waits on one; the action's result says what it asked.
  const event = params ?? {};
  const log = dialogLog.get(tabId) ?? [];
  if (log.length >= 32) log.shift();
  log.push({
    accepted: true,
    type: event.type ?? "alert",
    message: (event.message ?? "").slice(0, 4096),
  });
  dialogLog.set(tabId, log);
  void chrome.debugger
    .sendCommand({ tabId }, "Page.handleJavaScriptDialog", {
      accept: true,
      promptText: event.defaultPrompt ?? "",
    })
    .catch(() => undefined);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  forget(tabId);
  refCounters.delete(tabId);
  refLines.delete(tabId);
  unfocused.delete(tabId);
  cancelled.delete(tabId);
  dialogLog.delete(tabId);
  consoleLog.delete(tabId);
  networkLog.delete(tabId);
});
// A new document replaces the page's isolated world. A call that raced the load recovers in run().
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    worlds.delete(tabId);
    refLines.delete(tabId);
  }
});
// Detach from idle tabs, so the browser's debugging bar goes away when agents stop.
setInterval(() => {
  const now = Date.now();
  for (const [tabId, used] of attached) {
    if (now - used > (consoleLog.has(tabId) ? RECORDING_DETACH_MS : IDLE_DETACH_MS)) {
      consoleLog.delete(tabId);
      networkLog.delete(tabId);
      forget(tabId);
      void chrome.debugger.detach({ tabId }).catch(() => undefined);
    }
  }
}, 15_000);
async function attach(tabId) {
  cancelled.delete(tabId);
  if (attached.has(tabId)) {
    attached.set(tabId, Date.now());
    return;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await connect(tabId);
      break;
    } catch (error) {
      // Our own attachment from before a service worker restart: carry on with it.
      if (/already attached/i.test(message(error))) break;
      if (attempt === 2 || !/chrome-extension:\/\/ URL of different extension/i.test(message(error)))
        throw new Error(`Cannot control this tab: ${message(error)}`);
      // The page is the user's while they have stopped or paused the agent: leave it alone then.
      ensureActive(tabId);
      unfocused.add(tabId);
      await evict(tabId);
    }
  }
  attached.set(tabId, Date.now());
  // Page events report dialogs.
  await cdp(tabId, "Page.enable").catch(() => undefined);
  // A background tab should behave like a focused, running one. Not where another extension adds a frame
  // on focus: turning this on focuses the field again, which brings the frame back.
  if (!unfocused.has(tabId))
    await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
  await cdp(tabId, "Page.setWebLifecycleState", { state: "active" }).catch(() => undefined);
  if (consoleLog.has(tabId)) await startRecording(tabId);
}
/**
 * Sends a CDP command. Chrome drops the debugger when another extension's frame
 * arrives, often on focusing a field: take the tab back and carry on. A command
 * cut off midway is sent again only if it is `repeatable`.
 */
async function cdp(
  tabId,
  method,
  params = {},
  timeoutMs = CDP_TIMEOUT_MS,
  repeatable = REPEATABLE.test(method) || params.type === "mouseMoved",
) {
  try {
    return await send(tabId, method, params, timeoutMs);
  } catch (error) {
    const during = /Detached while handling command/i.test(message(error));
    if (!during && !/Debugger is not attached/i.test(message(error))) throw error;
    if (recovering.has(tabId)) throw error;
    recovering.add(tabId);
    try {
      // Let onDetach arrive first: it says whether this was the user.
      await sleep(100);
      if (cancelled.has(tabId)) throw error;
      unfocused.add(tabId);
      attached.delete(tabId);
      worlds.delete(tabId);
      await attach(tabId);
      // Chrome never ran a command it refused, but it may have run one it dropped.
      if (during && !repeatable) throw new InterruptedError();
      return await send(tabId, method, params, timeoutMs);
    } finally {
      recovering.delete(tabId);
    }
  }
}
async function send(tabId, method, params, timeoutMs) {
  ensureActive(tabId);
  if (attached.has(tabId)) attached.set(tabId, Date.now());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new TimeoutError(`The tab did not answer ${method} within ${timeoutMs / 1000} s.`)),
      timeoutMs,
    );
    chrome.debugger.sendCommand({ tabId }, method, params).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
async function worldOf(tabId) {
  const cached = worlds.get(tabId);
  if (cached !== undefined) return cached;
  const tree = await cdp(tabId, "Page.getFrameTree");
  const frameId = tree.frameTree.frame.id;
  const world = await cdp(tabId, "Page.createIsolatedWorld", { frameId, worldName: "browser-agent" });
  const entry = { frameId, contextId: world.executionContextId };
  worlds.set(tabId, entry);
  return entry;
}
/** Evaluates an expression in the tab's isolated world (or the page's own, `main`), returning its value. */
async function evaluateExpression(
  tabId,
  expression,
  main = false,
  timeoutMs = CDP_TIMEOUT_MS,
  repeatable = false,
) {
  await attach(tabId);
  const run = async () => {
    const response = await cdp(
      tabId,
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        ...(main ? {} : { contextId: (await worldOf(tabId)).contextId }),
      },
      timeoutMs,
      repeatable,
    );
    if (response.exceptionDetails !== undefined) {
      throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    }
    return response.result.value;
  };
  try {
    return await run();
  } catch (error) {
    // The context was destroyed by a navigation the cache has not seen yet: make a fresh world and try once more.
    if (main || !/Cannot find context|context with specified id/i.test(message(error))) throw error;
    worlds.delete(tabId);
    return run();
  }
}
/** Runs one of page.js's functions in the tab; `pageRoots` and `findRef` are defined ahead of it. */
async function evaluate(tabId, fn, arg) {
  const support =
    fn === snapshotPage
      ? `const textWindow = ${textWindow.toString()}; const identity = ${identity.toString()};`
      : "";
  const expression = `(() => {
    ${support}
    const pageRoots = ${pageRoots.toString()};
    const findRef = ${findRef.toString()};
    const mainScroller = ${mainScroller.toString()};
    return (${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)});
  })()`;
  // These only read the page (or focus or scroll to a ref again); the others change it.
  const reads = [fieldKind, focusRef, isFocused, locateRef, pointAt, readValue, shotArea, snapshotPage];
  return await evaluateExpression(tabId, expression, false, CDP_TIMEOUT_MS, reads.includes(fn));
}
/** Waiters for Input.dragIntercepted, per tab. */
const dragWaiters = new Map();

export {
  attach,
  cdp,
  evaluate,
  evaluateExpression,
  worldOf,
  forget,
  startRecording,
  TimeoutError,
  InterruptedError,
  CDP_TIMEOUT_MS,
  dialogLog,
  dragWaiters,
  refCounters,
  refLines,
  unfocused,
};
