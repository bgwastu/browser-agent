import {
  blurField,
  domClick,
  evictFrames,
  findRef,
  fieldKind,
  focusRef,
  isFocused,
  locateRef,
  mainScroller,
  pageRoots,
  pointAt,
  putFiles,
  readValue,
  restoreFocus,
  scrollKey,
  selectOption,
  setValue,
  shotArea,
  snapshotPage,
} from "./page.js";
import { overlay } from "./overlay.js";
import { diff } from "./protocol.js";
const OVERLAY_KEY = "overlay";
const CDP_VERSION = "1.3";
const CDP_TIMEOUT_MS = 10_000;
/** Chrome can leave an attach unanswered while another extension's frame takes the tab over. */
const ATTACH_TIMEOUT_MS = 4_000;
const EVAL_TIMEOUT_MS = 30_000;
const INPUT_TIMEOUT_MS = 4_000;
const SCREENSHOT_TIMEOUT_MS = 6_000;
const LOAD_TIMEOUT_MS = 20_000;
const WAIT_FOR_MS = 10_000;
const IDLE_DETACH_MS = 60_000;
/** A tab recording logs stays attached this long without use. */
const RECORDING_DETACH_MS = 15 * 60_000;
const LOG_LIMIT = 500;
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
const REPEATABLE = /^(\w+\.enable|Page\.(getFrameTree|createIsolatedWorld|setWebLifecycleState|captureScreenshot)|Emulation\.\w+|Network\.getResponseBody|Input\.setInterceptDrags)$/;
function message(error) {
  return error instanceof Error ? error.message : String(error);
}
/** How long the frame and pill stay after the agent's last call on a tab. */
const LINGER_MS = 15_000;
class StoppedError extends Error {}
let overlayOn = true;
void chrome.storage.local.get(OVERLAY_KEY).then((stored) => {
  overlayOn = stored[OVERLAY_KEY] !== false;
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && OVERLAY_KEY in changes) overlayOn = changes[OVERLAY_KEY]?.newValue !== false;
});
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
  if (paused) stoppedTabs.add(tabId);
  else stoppedTabs.delete(tabId);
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
let autoAccept = false;
chrome.storage.local.get("dialogs").then((s) => (autoAccept = !!s.dialogs));
chrome.storage.onChanged.addListener((c) => {
  if (c.dialogs) autoAccept = !!c.dialogs.newValue;
});

function stoppedError(tabId) {
  return new StoppedError(
    `The user pressed Stop on tab ${tabId}, so it is off limits until they press Resume on the page. ` +
      "Do not work around this (another tab on the same site counts too): tell the user what you were doing and ask them to resume.",
  );
}
/** Runs an overlay command; pages the extension cannot script (chrome://, the web store) simply have none. */
async function overlayCommand(tabId, command) {
  if (!overlayOn) return null;
  const run = chrome.scripting
    .executeScript({ target: { tabId }, func: overlay, args: [command] })
    .then(([frame]) => frame?.result ?? null)
    .catch(() => null);
  // A page that does not answer must not hold up the agent.
  return Promise.race([run, sleep(3_000).then(() => null)]);
}
/** Shows that the agent is using the tab, and learns whether the user stopped it there. Throws if they did. */
async function present(tabId, agent, busy) {
  if (!overlayOn) {
    if (busy && stoppedTabs.has(tabId)) throw stoppedError(tabId);
    return;
  }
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
  await overlayCommand(tabId, { op: "cursor", x: point.x, y: point.y, ...extra });
}
async function spotlight(tabId, ref) {
  await overlayCommand(tabId, { op: "focus", ref });
}
// ---------------------------------------------------------------- tabs and groups
const GROUP_COLORS = ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange", "grey"];
/** The same agent name always gets the same color. */
function groupColor(agent) {
  let hash = 0;
  for (const char of agent) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}
/** Puts a tab into the group titled with the agent's name in its window, creating the group if needed. */
async function groupTab(tabId, agent) {
  const tab = await chrome.tabs.get(tabId);
  const [existing] = await chrome.tabGroups.query({ title: agent, windowId: tab.windowId });
  if (existing !== undefined) {
    if (tab.groupId !== existing.id) await chrome.tabs.group({ tabIds: [tabId], groupId: existing.id });
    return;
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
  await chrome.tabGroups.update(groupId, { title: agent, color: groupColor(agent), collapsed: false });
}
async function groupTitles() {
  return new Map((await chrome.tabGroups.query({})).map((group) => [group.id, group.title ?? ""]));
}
function tabSummary(tab, groups) {
  const group = tab.groupId !== undefined && tab.groupId !== -1 ? groups.get(tab.groupId) : undefined;
  return {
    tab_id: tab.id ?? -1,
    window_id: tab.windowId,
    discarded: !!tab.discarded,
    frozen: !!tab.frozen,
    title: tab.title ?? "",
    url: tab.url || tab.pendingUrl || "",
    ...(group !== undefined ? { group } : {}),
    active: tab.active,
  };
}
async function existingTab(tabId) {
  if (typeof tabId !== "number") throw new Error("Use a numeric tab_id from the tabs tool or a navigate step.");
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab === null) throw new Error(`Tab ${tabId} is closed. Use the tabs tool to find open tabs.`);
  return tabId;
}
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
/** Tabs recording logs (since the first logs call), with what they recorded. */
const consoleLog = new Map();
const networkLog = new Map();
let sequence = Date.now() * 1000;
const dropped = new WeakMap();
function noteDrop(collection) {
  dropped.set(collection, (dropped.get(collection) ?? 0) + 1);
}
function capped(list, entry) {
  entry.seq = ++sequence;
  list.push(entry);
  if (list.length > LOG_LIMIT) {
    noteDrop(list);
    list.splice(0, list.length - LOG_LIMIT);
  }
}
function remoteText(value) {
  if (value.value !== undefined)
    return typeof value.value === "string" ? value.value : JSON.stringify(value.value);
  return value.description ?? value.unserializableValue ?? value.type ?? "";
}
// Keep diagnostics useful without retaining raw credential-bearing metadata.
function logUrl(raw) {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) return url.protocol;
    return url.origin + url.pathname.replace(/[^/]{32,}/g, "[redacted]");
  } catch {
    return "[redacted]";
  }
}
function logHeaders(headers) {
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) =>
      /^(content-type|content-length|content-encoding|cache-control|accept|accept-encoding)$/i.test(k),
    ),
  );
}
function logBody(body) {
  if (body.length > 500000) return "[large body omitted]";
  try {
    return JSON.stringify(JSON.parse(body), (key, value) => {
      if (
        /passw|passwd|token|secret|auth|session|cookie|credential|api.?key|csrf|xsrf|signature|^code$|^key$/i.test(
          key,
        )
      )
        return "[redacted]";
      if (typeof value === "string") {
        if (/^(bearer |basic |eyJ)/i.test(value)) return "[redacted]";
        if (/^https?:/i.test(value)) return logUrl(value);
      }
      return value;
    });
  } catch {
    return "[non-JSON body omitted]";
  }
}
/** Records console and network events of tabs that are recording. */
function recordEvent(tabId, method, params) {
  const logs = consoleLog.get(tabId);
  const requests = networkLog.get(tabId);
  if (logs === undefined || requests === undefined) return;
  switch (method) {
    case "Runtime.consoleAPICalled": {
      const args = params.args ?? [];
      const frame = params.stackTrace?.callFrames?.[0];
      const text = args.map(remoteText).join(" ").slice(0, 4_000);
      capped(logs, {
        level: String(params.type ?? "log"),
        text,
        ...(frame?.url && !text.includes(frame.url)
          ? { source: `${logUrl(frame.url)}:${frame.lineNumber + 1}` }
          : {}),
      });
      break;
    }
    case "Runtime.exceptionThrown": {
      const details = params.exceptionDetails ?? {};
      const text = (details.exception?.description ?? details.text ?? "").slice(0, 4_000);
      capped(logs, {
        level: "exception",
        text,
        ...(details.url && !text.includes(details.url)
          ? { source: `${logUrl(details.url)}:${(details.lineNumber ?? 0) + 1}` }
          : {}),
      });
      break;
    }
    case "Log.entryAdded": {
      const entry = params.entry ?? {};
      if (entry.source === "console-api") break;
      capped(logs, {
        level: entry.level ?? "log",
        text: `${entry.text ?? ""}`.slice(0, 4_000),
        ...(entry.url ? { source: logUrl(entry.url) } : {}),
      });
      break;
    }
    case "Page.frameNavigated": {
      const frame = params.frame ?? {};
      if (frame.parentId === undefined) capped(logs, { level: "navigated", text: logUrl(frame.url) });
      break;
    }
    case "Network.requestWillBeSent": {
      const request = params.request ?? {};
      // Other extensions' content scripts load from their own origin: not the page's traffic.
      if (/^(chrome|brave|edge)-extension:|^data:/.test(request.url ?? "")) break;
      const id = String(params.requestId);
      requests.set(id, {
        seq: ++sequence,
        id,
        method: request.method ?? "GET",
        url: logUrl(request.url),
        type: String(params.type ?? "Other"),
        ...(request.headers ? { headers: logHeaders(request.headers) } : {}),
        ...(request.postData ? { post: logBody(request.postData).slice(0, 20_000) } : {}),
      });
      if (requests.size > LOG_LIMIT) {
        noteDrop(requests);
        requests.delete(requests.keys().next().value);
      }
      break;
    }
    case "Network.responseReceived": {
      const entry = requests.get(String(params.requestId));
      const response = params.response ?? {};
      if (entry !== undefined) {
        entry.seq = ++sequence;
        entry.status = response.status;
        entry.mime = response.mimeType;
        if (response.headers) entry.responseHeaders = logHeaders(response.headers);
      }
      break;
    }
    case "Network.loadingFinished": {
      const entry = requests.get(String(params.requestId));
      if (entry !== undefined) {
        entry.seq = ++sequence;
        entry.size = Number(params.encodedDataLength ?? 0);
      }
      break;
    }
    case "Network.loadingFailed": {
      const entry = requests.get(String(params.requestId));
      if (entry !== undefined) {
        entry.seq = ++sequence;
        entry.error = String(params.errorText ?? "failed");
      }
      break;
    }
  }
}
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
  if (method !== "Page.javascriptDialogOpening") {
    recordEvent(tabId, method, params ?? {});
    return;
  }
  // Only alerts are accepted automatically by default.
  const event = params ?? {};
  const log = dialogLog.get(tabId) ?? [];
  log.push({
    accepted: autoAccept || event.type === "alert",
    type: event.type ?? "alert",
    message: event.message ?? "",
  });
  dialogLog.set(tabId, log);
  void chrome.debugger
    .sendCommand({ tabId }, "Page.handleJavaScriptDialog", {
      accept: autoAccept || event.type === "alert",
      promptText: event.defaultPrompt ?? "",
    })
    .catch(() => undefined);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  forget(tabId);
  void restored.then(() => releaseTab(tabId));
  refCounters.delete(tabId);
  refLines.delete(tabId);
  unfocused.delete(tabId);
  cancelled.delete(tabId);
  dialogLog.delete(tabId);
  consoleLog.delete(tabId);
  networkLog.delete(tabId);
  void stop(tabId, false);
});
// A new document replaces the page's isolated world. A call that raced the load recovers in run().
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") worlds.delete(tabId);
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
const running = new Map();
let paused = false;
chrome.storage.onChanged.addListener((c, area) => {
  if (area === "local" && c.paused) paused = !!c.paused.newValue;
});
function ensureActive(tabId) {
  if (stoppedTabs.has(tabId)) throw stoppedError(tabId);
  if (paused || (running.has(tabId) && !running.get(tabId)()))
    throw Error("Call paused or cancelled. Check the tab before retrying.");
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
  const expression = `(() => {
    const pageRoots = ${pageRoots.toString()};
    const findRef = ${findRef.toString()};
    const mainScroller = ${mainScroller.toString()};
    return (${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)});
  })()`;
  // These only read the page (or focus or scroll to a ref again); the others change it.
  const reads = [fieldKind, focusRef, isFocused, locateRef, pointAt, readValue, shotArea, snapshotPage];
  return await evaluateExpression(tabId, expression, false, CDP_TIMEOUT_MS, reads.includes(fn));
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitForLoad(tabId, timeoutMs = LOAD_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    ensureActive(tabId);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab === null || tab.status === "complete") return;
    await sleep(200);
  }
}
/** The page outline; refs continue from the tab's earlier pages. */
async function snapshot(tabId, options = {}) {
  const full = {
    query: null,
    offset: 0,
    scope: null,
    interactive: false,
    start: refCounters.get(tabId) ?? 1,
    ...options,
    lines: options.lines === true,
  };
  const result = await evaluate(tabId, snapshotPage, full);
  refCounters.set(tabId, Math.max(refCounters.get(tabId) ?? 1, result.next));
  const known = refLines.get(tabId) ?? new Map();
  for (const line of result.lines ?? result.text.split("\n")) {
    const match = /^\[(e\d+)\] (.*)$/.exec(line);
    if (match !== null) known.set(match[1], identity(match[2]));
  }
  if (known.size > 5_000) for (const key of [...known.keys()].slice(0, known.size - 5_000)) known.delete(key);
  refLines.set(tabId, known);
  if (options.lines !== true) delete result.lines;
  return result;
}
/** A ref line's role and name, without its state: `button "Save"`. */
function identity(rest) {
  return /^\S+ "(?:[^"\\]|\\.)*"(?: hint="(?:[^"\\]|\\.)*")?/.exec(rest)?.[0] ?? rest;
}
/** The outline's lines, or null when the page cannot be read. */
async function outlineLines(tabId) {
  try {
    return (await snapshot(tabId, { lines: true, maxChars: 1 })).lines ?? [];
  } catch {
    return null;
  }
}
/** Waits up to WAIT_FOR_MS for text to appear in the tab's outline. */
async function waitForText(tabId, text) {
  const wanted = text.trim().toLowerCase();
  const deadline = Date.now() + WAIT_FOR_MS;
  for (;;) {
    ensureActive(tabId);
    const lines = await outlineLines(tabId);
    if (lines?.some((line) => line.toLowerCase().includes(wanted)) === true) return { text, found: true };
    if (Date.now() >= deadline) return { text, found: false };
    await sleep(300);
    await waitForLoad(tabId);
  }
}
function waitForParam(params) {
  const value = params.wait_for;
  return typeof value === "string" && value.trim() !== "" ? value : null;
}
function samePage(a, b) {
  return a.split("#")[0] === b.split("#")[0];
}
function staleRef(ref) {
  return new Error(
    `Ref ${ref} is not on the page now: the element is gone, hidden, or changed. Call read again and use a ref from it.`,
  );
}
/** Reads the page before an action; each ref must be on it now. */
async function startAction(tabId, refs, report) {
  try {
    await attach(tabId);
  } catch (error) {
    // Navigating away from a page the extension cannot control still works.
    if (refs.length > 0) throw error;
  }
  await waitForLoad(tabId);
  const before =
    refs.length > 0
      ? ((await snapshot(tabId, { lines: true, maxChars: 1 })).lines ?? [])
      : report
        ? await outlineLines(tabId)
        : null;
  const remapped = [];
  const resolved = [];
  const targets = refs.map((ref) => {
    let line = before?.find((entry) => entry.startsWith(`[${ref}] `));
    if (line === undefined) {
      // The page re-rendered the element: take the one element with the same role and name, if there is exactly one.
      const was = refLines.get(tabId)?.get(ref);
      const matches =
        was === undefined
          ? []
          : (before ?? []).filter(
              (entry) => /^\[e\d+\] /.test(entry) && identity(entry.slice(entry.indexOf("] ") + 2)) === was,
            );
      if (matches.length !== 1) throw staleRef(ref);
      line = matches[0];
      const now = line.slice(1, line.indexOf("]"));
      remapped.push(`${ref} → ${now}`);
      resolved.push(now);
    } else {
      resolved.push(ref);
    }
    return line;
  });
  const tab = await chrome.tabs.get(tabId);
  const [front] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  return { before, targets, refs: resolved, remapped, url: tab.url ?? "", front: front?.id };
}
/** Keeps tabs an action opened in the background, in the acting tab's group (else the agent's), and says what they hold. */
async function placeOpenedTabs(tabId, opened, start, agent) {
  const source = await chrome.tabs.get(tabId).catch(() => null);
  const sourceGroup =
    source !== null && source.groupId !== -1
      ? await chrome.tabGroups.get(source.groupId).catch(() => null)
      : null;
  const group = sourceGroup?.title || agent;
  const tabs = [];
  for (const id of opened) {
    await waitForLoad(id, 5_000);
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (tab === null) continue;
    if (
      source?.windowId === tab.windowId &&
      tab.active &&
      start.front !== undefined &&
      start.front !== id &&
      start.front !== tabId
    ) {
      await chrome.tabs.update(start.front, { active: true }).catch(() => undefined);
    }
    if (!allowed(tab) || (owners.has(id) && owners.get(id).agent !== agent)) continue;
    if (source?.windowId === tab.windowId) await groupTab(id, group).catch(() => {});
    tabs.push(tabSummary(await chrome.tabs.get(id), await groupTitles()));
  }
  return tabs;
}
/** Runs an action and reports what it did to the page: the outline's changes, dialogs it opened, tabs it opened. */
async function act(tabId, agent, refs, params, work) {
  const start = await startAction(tabId, refs, !params.intermediate);
  const opened = [];
  const onCreated = (tab) => {
    // A foreground opener can be ambiguous. Never claim a tab from a different opener.
    if (tab.id !== undefined && tab.openerTabId === tabId) {
      opened.push(tab.id);
      if (owners.has(tabId)) {
        owners.set(tab.id, { agent });
        void saveOwners();
      }
    }
  };
  chrome.tabs.onCreated.addListener(onCreated);
  dialogLog.set(tabId, []);
  let own;
  let outcome;
  try {
    ensureActive(tabId);
    own = await work(start);
    // Wait briefly for navigation to start. Explicit waits observe their own condition.
    if (!params.wait_for) await settle(tabId);
    await waitForLoad(tabId);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const waitFor = waitForParam(params);
    const waited = waitFor !== null ? await waitForText(tabId, waitFor) : undefined;
    const after = params.intermediate ? null : await outlineLines(tabId);
    const url = tab?.url ?? "";
    outcome = {
      url,
      title: tab?.title ?? "",
      ...(after !== null
        ? { changes: JSON.parse(diff(start.before ?? undefined, after, !samePage(start.url, url))) }
        : {}),
      ...(waited !== undefined ? { wait_for: waited } : {}),
    };
  } finally {
    chrome.tabs.onCreated.removeListener(onCreated);
  }
  const dialogs = dialogLog.get(tabId) ?? [];
  const openedTabs = opened.length > 0 ? await placeOpenedTabs(tabId, opened, start, agent) : [];
  return {
    ...(start.targets.length === 1 ? { target: start.targets[0] } : {}),
    ...(start.remapped.length > 0 ? { remapped: start.remapped } : {}),
    ...own,
    ...outcome,
    ...(dialogs.length > 0 ? { dialogs } : {}),
    ...(openedTabs.length > 0 ? { opened_tabs: openedTabs } : {}),
  };
}
/** Where a ref is, for a pointer action; it must take space on the page. */
async function located(tabId, ref, scroll = true) {
  const spot = await evaluate(tabId, locateRef, { ref, scroll });
  if (!spot.found) throw staleRef(ref);
  if (!spot.visible) {
    throw new Error(
      `Ref ${ref} takes no space on the page, so it cannot be clicked. Open what shows it (a menu, a tab, a section) and read again.`,
    );
  }
  return spot;
}
// ---------------------------------------------------------------- keys
const KEYS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { code: "Space", keyCode: 32, text: " ", key: " " },
};
/** The named keys by lower-case name, so "arrowdown" and "ArrowDown" both work. */
const NAMED_KEYS = new Map(Object.entries(KEYS).map(([name, spec]) => [name.toLowerCase(), spec]));
const MODIFIERS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
async function pressKey(tabId, combo) {
  const parts = combo
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  const keyName = parts.pop();
  if (keyName === undefined) throw new Error("key is empty.");
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part.toLowerCase()];
    if (bit === undefined) throw new Error(`Unknown modifier ${part}. Use ctrl, alt, shift or meta.`);
    modifiers |= bit;
  }
  const named = NAMED_KEYS.get(keyName.toLowerCase());
  let event;
  if (named !== undefined) {
    event = {
      key: named.key ?? named.code,
      code: named.code,
      windowsVirtualKeyCode: named.keyCode,
      ...(named.text ? { text: named.text } : {}),
    };
  } else if ([...keyName].length === 1) {
    const upper = keyName.toUpperCase();
    const isLetter = /[A-Z]/.test(upper);
    const isDigit = /[0-9]/.test(keyName);
    event = {
      key: keyName,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${keyName}` : "",
      windowsVirtualKeyCode: isLetter || isDigit ? upper.charCodeAt(0) : 0,
      ...(modifiers & (2 | 4) ? {} : { text: keyName }),
    };
  } else {
    throw new Error(
      `Unknown key ${keyName}. Use a single character or one of ${Object.keys(KEYS).join(", ")}.`,
    );
  }
  if (modifiers === 0 && (await evaluate(tabId, scrollKey, event.key))) return;
  const send = (type) => cdp(tabId, "Input.dispatchKeyEvent", { type, modifiers, ...event }, INPUT_TIMEOUT_MS);
  await releasing(
    () => send(event.text ? "keyDown" : "rawKeyDown"),
    () => send("keyUp"),
  );
}
/** Presses then releases, releasing even if the press was cut off, so no key or button stays down. */
async function releasing(press, release) {
  try {
    await press();
  } catch (error) {
    if (error instanceof InterruptedError) await release().catch(() => undefined);
    throw error;
  }
  await release();
}
function modifierBits(value) {
  let bits = 0;
  for (const part of (value ?? "")
    .split("+")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "")) {
    const bit = MODIFIERS[part];
    if (bit === undefined)
      throw new Error(`Unknown modifier ${part}. Use ctrl, alt, shift or meta, joined with +.`);
    bits |= bit;
  }
  return bits;
}
function mouse(tabId, type, point, extra = {}) {
  return cdp(tabId, "Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...extra }, INPUT_TIMEOUT_MS);
}
/** A trusted click (or double or triple click) at a viewport point. */
async function clickPoint(tabId, point, button, count, modifiers) {
  await mouse(tabId, "mouseMoved", point, { modifiers });
  for (let clickCount = 1; clickCount <= count; clickCount++) {
    await releasing(
      () => mouse(tabId, "mousePressed", point, { button, clickCount, modifiers }),
      () => mouse(tabId, "mouseReleased", point, { button, clickCount, modifiers }),
    );
  }
}
/** Waiters for Input.dragIntercepted, per tab. */
const dragWaiters = new Map();
/** Presses at one point, moves to another and releases. HTML drag and drop is caught and replayed as drag events. */
async function dragPoints(tabId, from, to, modifiers) {
  await cdp(tabId, "Input.setInterceptDrags", { enabled: true }).catch(() => undefined);
  let dragData = null;
  dragWaiters.set(tabId, (data) => {
    dragData = data;
  });
  try {
    await mouse(tabId, "mouseMoved", from, { modifiers });
    await mouse(tabId, "mousePressed", from, { button: "left", clickCount: 1, modifiers });
    const steps = 12;
    for (let step = 1; step <= steps; step++) {
      const point = {
        x: from.x + ((to.x - from.x) * step) / steps,
        y: from.y + ((to.y - from.y) * step) / steps,
      };
      await mouse(tabId, "mouseMoved", point, { button: "left", buttons: 1, modifiers });
      if (dragData !== null) break;
      await sleep(16);
    }
    if (dragData !== null) {
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await cdp(
          tabId,
          "Input.dispatchDragEvent",
          { type, x: to.x, y: to.y, data: dragData, modifiers },
          INPUT_TIMEOUT_MS,
        );
      }
    }
    await mouse(tabId, "mouseReleased", to, { button: "left", clickCount: 1, modifiers });
  } catch (error) {
    if (error instanceof InterruptedError)
      await mouse(tabId, "mouseReleased", to, { button: "left", clickCount: 1, modifiers }).catch(() => {});
    throw error;
  } finally {
    dragWaiters.delete(tabId);
    await cdp(tabId, "Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
  }
}
async function clickRef(tabId, ref) {
  const spot = await located(tabId, ref);
  let route = "trusted";
  await pointer(tabId, { x: spot.x, y: spot.y }, { click: true });
  const point = { x: spot.x, y: spot.y };
  const button = (type) => mouse(tabId, type, point, { button: "left", clickCount: 1 });
  try {
    try {
      await mouse(tabId, "mouseMoved", point);
      await releasing(
        () => button("mousePressed"),
        () => button("mouseReleased"),
      );
    } catch (error) {
      if (!(error instanceof TimeoutError)) throw error;
      route = "dom";
      if (!(await evaluate(tabId, domClick, ref))) throw staleRef(ref);
    }
  } catch (error) {
    if (!(error instanceof InterruptedError)) throw error;
    // A text field that now has focus got the click.
    const field = await evaluate(tabId, fieldKind, ref);
    if (field.kind !== "text" || !(await evaluate(tabId, isFocused, ref))) throw error;
  }
  return { route, ...(spot.covered !== null ? { covered_by: spot.covered } : {}) };
}
async function typeInto(tabId, ref, text) {
  const focused = await evaluate(tabId, focusRef, { ref, replace: true });
  if (!focused.found) throw staleRef(ref);
  if (!focused.editable) throw new Error(`Ref ${ref} is not a text field. Click it or pick another ref.`);
  const before = await evaluate(tabId, readValue, ref);
  let route = "trusted";
  try {
    if (text !== "") await cdp(tabId, "Input.insertText", { text }, INPUT_TIMEOUT_MS);
    else await pressKey(tabId, "Backspace");
  } catch (error) {
    // Cut off or unanswered: the value read back below says whether it landed.
    if (!(error instanceof TimeoutError || error instanceof InterruptedError)) throw error;
    if (error instanceof TimeoutError) route = "dom";
  }
  let after = await evaluate(tabId, readValue, ref);
  if (route === "trusted" && text !== "" && after.value === before.value) route = "dom";
  if (route === "dom") {
    let cut;
    try {
      await evaluate(tabId, setValue, { ref, text, replace: true });
    } catch (error) {
      if (!(error instanceof InterruptedError)) throw error;
      cut = error;
    }
    after = await evaluate(tabId, readValue, ref);
    if (cut && after.value !== text) throw cut;
  }
  return { route, value: after.value.slice(0, 500) };
}
async function chooseOption(tabId, ref, option) {
  const result = await evaluate(tabId, selectOption, { ref, option });
  if (!result.found) throw staleRef(ref);
  if (result.chosen === null) {
    throw new Error(
      result.options.length > 0
        ? `No option of ${ref} matches ${JSON.stringify(option)}. Options: ${result.options.slice(0, 40).join(" | ")}`
        : `Ref ${ref} is not a <select>. For a custom dropdown, click it and then click the option.`,
    );
  }
  return result.chosen;
}
/** Fills one field the way its kind takes a value. */
async function fillField(tabId, ref, value) {
  const field = await evaluate(tabId, fieldKind, ref);
  if (!field.found) throw staleRef(ref);
  if (field.kind === "check") {
    const wanted = value === true || value === "true" || value === "on";
    if (!wanted && value !== false && value !== "false" && value !== "off")
      throw new Error(`Ref ${ref} is a checkbox or switch: pass true or false.`);
    if (field.checked !== wanted) await clickRef(tabId, ref);
    return wanted ? "checked" : "unchecked";
  }
  if (typeof value !== "string") throw new Error(`Ref ${ref} takes text: pass a string.`);
  if (field.kind === "select") return chooseOption(tabId, ref, value);
  if (field.kind === "text") return (await typeInto(tabId, ref, value)).value;
  throw new Error(
    `Ref ${ref} is not a form field${field.kind === "file" ? " you can fill (it is a file input)" : ""}. Click it with click instead.`,
  );
}
function base64Of(bytes) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}
/** A file's name, type and base64 content, from a URL or from data. */
async function fileContent(file) {
  if (typeof file.url === "string" && file.url !== "") {
    if (!/^https?:/i.test(file.url) || !allowed({ url: file.url }))
      throw Error("Use an HTTP(S) file URL outside the console");
    const response = await fetch(file.url, {
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    }).catch((error) => {
      throw new Error(`Could not download ${file.url}: ${message(error)}`);
    });
    if (!response.ok) throw new Error(`Fetching ${file.url} answered ${response.status}.`);
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 5 * 1024 * 1024) {
        await reader.cancel();
        throw Error("Download exceeds 5 MiB");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    const fromUrl =
      decodeURIComponent(new URL(response.url || file.url).pathname.split("/").pop() ?? "") || "file";
    return {
      name: file.name || fromUrl,
      type: file.mime_type || response.headers.get("content-type")?.split(";")[0] || "",
      data: base64Of(bytes),
    };
  }
  if (typeof file.data === "string" && file.data !== "") {
    return {
      name: file.name || "file",
      type: file.mime_type || "",
      data: file.data.replace(/^data:[^,]*,/, ""),
    };
  }
  throw new Error("Each file needs a path, url or data.");
}
/** Gives a file input files by their paths on the browser's computer, as if picked in the file dialog. */
async function setFilePaths(tabId, ref, paths) {
  // Only looks the element up, so it can run twice.
  const lookup = {
    expression: `(() => { const findRef = ${findRef.toString()}; const pageRoots = ${pageRoots.toString()}; return findRef(${JSON.stringify(ref)}); })()`,
    contextId: (await worldOf(tabId)).contextId,
  };
  const response = await cdp(tabId, "Runtime.evaluate", lookup, CDP_TIMEOUT_MS, true);
  const objectId = response.result.objectId;
  if (objectId === undefined) throw staleRef(ref);
  await cdp(tabId, "DOM.setFileInputFiles", { files: paths, objectId });
}
async function upload(tabId, ref, files) {
  const field = await evaluate(tabId, fieldKind, ref);
  if (!field.found) throw staleRef(ref);
  const paths = files.filter((file) => typeof file.path === "string" && file.path !== "");
  if (paths.length > 0) {
    if (paths.length !== files.length)
      throw new Error("Pass every file by path, or none: paths and url/data cannot be mixed.");
    if (field.kind !== "file")
      throw new Error(
        `Ref ${ref} is not a file input: paths only go to a file input. Pass url or data to drop files on it instead.`,
      );
    await setFilePaths(
      tabId,
      ref,
      paths.map((file) => file.path),
    );
    return { files: paths.map((file) => file.path.split(/[\\/]/).pop()), dropped: false };
  }
  const contents = [];
  let encoded = 0;
  for (const file of files) {
    const item = await fileContent(file);
    encoded += item.data.length;
    if (encoded > 7500000) throw Error("Upload too large");
    contents.push(item);
  }
  const result = await evaluate(tabId, putFiles, { ref, files: contents });
  if (!result.found) throw staleRef(ref);
  return { files: result.names, dropped: !result.input };
}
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
function scopeParam(value) {
  if (value === undefined || value === null || value === "" || value === "all") return null;
  if (typeof value === "string" && (value === "main" || value === "dialog" || /^e\d+$/.test(value)))
    return value;
  throw new Error('scope must be "main", "dialog", "all", or a ref such as e12.');
}
function required(value, name) {
  if (typeof value !== "string" || value === "") throw new Error(`${name} must be a non-empty string.`);
  return value;
}
/** Opens a background tab in the agent's group, in the last focused window (or a new one). */
async function openTab(url, group, windowId, owner) {
  const window =
    windowId === undefined
      ? await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null)
      : await chrome.windows.get(windowId);
  if (window && (window.incognito || window.type !== "normal"))
    throw Error("Choose a non-private normal window");
  let tabId;
  if (window?.id !== undefined) {
    tabId = (await chrome.tabs.create({ url, active: false, windowId: window.id })).id;
  } else {
    tabId = (await chrome.windows.create({ url, focused: false }))?.tabs?.[0]?.id;
  }
  if (tabId === undefined) throw new Error("The browser did not create a tab.");
  owners.set(tabId, owner);
  opening.add(owner);
  await saveOwners();
  await groupTab(tabId, group).catch(() => undefined);
  return tabId;
}
// ---------------------------------------------------------------- methods
/**
 * Runs a capture on a tab that may draw. A background tab without focus emulation may not, so it is on for
 * this one command, with no field focused to bring another extension's frame back.
 */
async function drawn(tabId, capture) {
  if (!unfocused.has(tabId) || (await chrome.tabs.get(tabId)).active) return capture();
  const emulate = (enabled) => cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled });
  await evaluate(tabId, blurField);
  try {
    await emulate(true);
    return await capture();
  } finally {
    await emulate(false).catch(() => {});
    await evaluate(tabId, restoreFocus).catch(() => {});
  }
}
async function dispatch(request) {
  const { agent } = request;
  switch (request.method) {
    case "tabs": {
      const { window_id, query = "", group } = request.params;
      const [windows, groups] = await Promise.all([
        chrome.windows.getAll({ populate: true, windowTypes: ["normal", "popup"] }),
        groupTitles(),
      ]);
      const tabs = windows
        .filter((w) => !w.incognito && (window_id === undefined || window_id === w.id))
        .flatMap((w) =>
          w.tabs
            .filter((t) => allowed(t) && (!owners.has(t.id) || owners.get(t.id).agent === agent))
            .map((t) => ({
              ...tabSummary(t, groups),
              name: owners.get(t.id)?.name,
              type: w.type,
              focused: w.focused,
            })),
        )
        .filter(
          (t) =>
            (group === undefined || t.group === group) &&
            [t.title, t.url, t.group, t.name].join(" ").toLowerCase().includes(query.toLowerCase()),
        );
      return { tabs };
    }
    case "navigate": {
      const { params } = request;
      const target = required(params.url, "url");
      const history = target === "back" || target === "forward" || target === "reload";
      if (params.tab_id === undefined) {
        if (history) throw new Error(`${target} needs a tab_id.`);
        const tabId = await openTab(target, params.group?.trim() || agent, params.window_id, request.owner);
        await waitForLoad(tabId);
        const waitFor = waitForParam(params);
        const waited = waitFor !== null ? await waitForText(tabId, waitFor) : undefined;
        const tab = tabSummary(await chrome.tabs.get(tabId), await groupTitles());
        return { opened: tab, ...(waited !== undefined ? { wait_for: waited } : {}) };
      }
      const tabId = await existingTab(params.tab_id);
      return act(tabId, agent, [], params, async () => {
        if (target === "back" || target === "forward") {
          await (target === "back" ? chrome.tabs.goBack(tabId) : chrome.tabs.goForward(tabId)).catch(() => {
            throw new Error(`There is no page to go ${target} to.`);
          });
        } else if (target === "reload") {
          await chrome.tabs.reload(tabId);
        } else {
          await chrome.tabs.update(tabId, { url: target });
        }
        return {};
      });
    }
    case "wait": {
      const { tab_id: id, selector, url_contains, text, timeout_ms = WAIT_FOR_MS } = request.params;
      const deadline = Date.now() + timeout_ms;
      do {
        ensureActive(id);
        const tab = await chrome.tabs.get(id);
        if (!allowed(tab)) throw Error("Restricted tab");
        const found = url_contains
          ? tab.url?.includes(url_contains)
          : selector
            ? await evaluate(id, (css) => !!document.querySelector(css), selector)
            : (await outlineLines(id))?.some((line) => line.toLowerCase().includes(text.toLowerCase()));
        if (found) return { found: true };
        await sleep(Math.min(150, Math.max(0, deadline - Date.now())));
      } while (Date.now() < deadline);
      throw Error("Wait timed out");
    }
    case "read": {
      const { params } = request;
      const tabId = await existingTab(params.tab_id);
      const options = {
        query: typeof params.query === "string" && params.query !== "" ? params.query : null,
        offset: typeof params.offset === "number" ? params.offset : 0,
        maxChars:
          typeof params.max_chars === "number" ? Math.min(Math.max(params.max_chars, 1_000), 60_000) : 5_000,
        scope: scopeParam(params.scope),
        autoScope: params.scope === undefined && !params.query,
        interactive: params.interactive === true,
      };
      await waitForLoad(tabId);
      const waitFor = waitForParam(params);
      const waited = waitFor !== null ? await waitForText(tabId, waitFor) : undefined;
      let result = await snapshot(tabId, options);
      if (result.empty && waited === undefined) {
        // A page that is still drawing: give it a moment before saying it is empty.
        await sleep(1_000);
        await waitForLoad(tabId);
        result = await snapshot(tabId, options);
      }
      return { ...result, ...(waited !== undefined ? { wait_for: waited } : {}) };
    }
    case "click": {
      const { params } = request;
      const tabId = await existingTab(params.tab_id);
      const ref = typeof params.ref === "string" && params.ref !== "" ? params.ref : null;
      const point =
        typeof params.x === "number" && typeof params.y === "number" ? { x: params.x, y: params.y } : null;
      if ((ref === null) === (point === null))
        throw new Error("Pass a ref, or x and y (viewport CSS pixels, as in a screenshot), not both.");
      const button = params.button ?? "left";
      if (!["left", "right", "middle"].includes(button))
        throw new Error("button must be left, right or middle.");
      const count = params.count ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > 3) throw new Error("count must be 1, 2 or 3.");
      const modifiers = modifierBits(params.modifiers);
      const dragTo = params.drag_to;
      const plain =
        button === "left" && count === 1 && modifiers === 0 && params.hover !== true && dragTo === undefined;
      return act(tabId, agent, ref === null ? [] : [ref], params, async (start) => {
        const actual = start.refs[0];
        // A plain click on a ref keeps its DOM fallback for tabs that take no trusted input.
        if (actual !== undefined && plain) return clickRef(tabId, actual);
        let from;
        let covered = null;
        let target = null;
        if (actual !== undefined) {
          const spot = await located(tabId, actual);
          from = { x: spot.x, y: spot.y };
          covered = spot.covered;
        } else {
          from = point;
          target = await evaluate(tabId, pointAt, from);
          if (target === null)
            throw new Error(
              `Nothing is at (${from.x}, ${from.y}): the point is outside the viewport. screenshot shows the viewport, in the same CSS pixels.`,
            );
        }
        const done = {
          ...(target !== null ? { target: `point (${from.x}, ${from.y}): ${target}` } : {}),
          ...(covered !== null ? { covered_by: covered } : {}),
        };
        if (params.hover === true) {
          await pointer(tabId, from);
          await mouse(tabId, "mouseMoved", from, { modifiers });
          return { ...done, did: "hovered" };
        }
        if (dragTo !== undefined) {
          let to;
          if (typeof dragTo === "string") {
            const spot = await located(tabId, dragTo, false);
            to = { x: spot.x, y: spot.y };
            // Re-measure the start, in case finding the target scrolled the page.
            if (actual !== undefined) {
              const again = await located(tabId, actual, false);
              from = { x: again.x, y: again.y };
            }
          } else if (typeof dragTo?.x === "number" && typeof dragTo?.y === "number") {
            to = { x: dragTo.x, y: dragTo.y };
          } else {
            throw new Error("drag_to must be a ref or {x, y}.");
          }
          await pointer(tabId, from);
          await pointer(tabId, to, { grab: true, ms: 320, wait: false });
          await dragPoints(tabId, from, to, modifiers);
          return { ...done, did: "dragged", to: typeof dragTo === "string" ? dragTo : `(${to.x}, ${to.y})` };
        }
        await pointer(tabId, from, { click: true });
        await clickPoint(tabId, from, button, count, modifiers);
        const kind = count === 2 ? "double-clicked" : count === 3 ? "triple-clicked" : "clicked";
        return { ...done, did: button === "left" ? kind : `${button}-${kind}` };
      });
    }
    case "upload": {
      const { params } = request;
      const tabId = await existingTab(params.tab_id);
      const ref = required(params.ref, "ref");
      if (!Array.isArray(params.files) || params.files.length === 0)
        throw new Error("files must list one or more files.");
      return act(tabId, agent, [ref], params, async (start) => {
        await spotlight(tabId, start.refs[0]);
        return upload(tabId, start.refs[0], params.files);
      });
    }
    case "logs": {
      const { params } = request;
      const tabId = await existingTab(params.tab_id);
      await attach(tabId);
      if (params.recording === "stop") {
        consoleLog.delete(tabId);
        networkLog.delete(tabId);
        // Explicit detach doesn't reliably fire onDetach. Drop the cached world too.
        forget(tabId);
        await chrome.debugger.detach({ tabId }).catch(() => {});
        return { stopped: true };
      }
      if (!consoleLog.has(tabId)) {
        consoleLog.set(tabId, []);
        networkLog.set(tabId, new Map());
        await startRecording(tabId);
        return { started: true, cursor: 0 };
      }
      const requests = networkLog.get(tabId);
      if (typeof params.request_id === "string" && params.request_id !== "") {
        const entry = requests.get(params.request_id);
        if (entry === undefined)
          throw new Error(
            `No recorded request ${params.request_id}. It may be older than the last ${LOG_LIMIT} requests.`,
          );
        let body;
        let bodyError;
        try {
          const response = await cdp(tabId, "Network.getResponseBody", { requestId: entry.id });
          body = response.base64Encoded
            ? `(binary, ${Math.round((response.body.length * 3) / 4)} bytes)`
            : logBody(response.body);
        } catch (error) {
          bodyError = message(error);
        }
        return {
          request: entry,
          ...(body !== undefined
            ? { body: body.slice(0, 50_000), body_truncated: body.length > 50_000 }
            : { body_error: bodyError }),
        };
      }
      const query = params.query?.trim().toLowerCase() ?? "";
      const limit = Math.min(Math.max(params.limit ?? 50, 1), LOG_LIMIT);
      const kind = params.kind ?? "console";
      const network = kind === "network";
      const collection = network ? requests : consoleLog.get(tabId);
      const all = [...collection.values()]
        .filter(
          (e) =>
            (params.since === undefined || e.seq > params.since) &&
            (!params.errors_only ||
              (network ? e.error || e.status >= 400 : ["error", "exception"].includes(e.level))) &&
            (!params.resource_type || e.type === params.resource_type) &&
            (network ? [e.method, e.url, e.status, e.type] : [e.level, e.text])
              .join(" ")
              .toLowerCase()
              .includes(query),
        )
        .sort((a, b) => a.seq - b.seq);
      const page = params.since === undefined ? all.slice(-limit) : all.slice(0, limit);
      const entries = page.map(({ headers, post, responseHeaders, ...safe }) => safe);
      if (params.clear) network ? requests.clear() : (collection.length = 0);
      return {
        kind,
        total: all.length,
        dropped: dropped.get(collection) ?? 0,
        entries,
        cursor: page.at(-1)?.seq ?? sequence,
        more: params.since !== undefined && page.length < all.length,
      };
    }
    case "fill": {
      const { params } = request;
      const tabId = await existingTab(params.tab_id);
      const fields = params.fields;
      if (
        !Array.isArray(fields) ||
        fields.length === 0 ||
        !fields.every(
          (field) =>
            typeof field?.ref === "string" &&
            field.ref !== "" &&
            (typeof field.value === "string" || typeof field.value === "boolean"),
        )
      ) {
        throw new Error(
          "fields must list one or more {ref, value} entries; value is text, or true or false for a checkbox.",
        );
      }
      const entries = fields;
      return act(
        tabId,
        agent,
        entries.map((field) => field.ref),
        params,
        async (start) => {
          const filled = [];
          for (const [index, entry] of entries.entries()) {
            const field = { ...entry, ref: start.refs[index] };
            try {
              await spotlight(tabId, field.ref);
              await fillField(tabId, field.ref, field.value);
              filled.push({ ref: field.ref });
            } catch (error) {
              if (filled.length === 0) throw error;
              throw new Error(
                `Filled ${filled.map((entry) => entry.ref).join(", ")}; then ${field.ref} failed: ${message(error)}`,
              );
            }
          }
          return { fields: filled };
        },
      );
    }
    case "key": {
      const { params } = request;
      const tabId = await existingTab(params.tab_id);
      const key = required(params.key, "key");
      return act(tabId, agent, [], params, async () => {
        await pressKey(tabId, key);
        return {};
      });
    }
    case "eval": {
      const { params } = request;
      const tabId = await existingTab(params.tab_id);
      const code = required(params.code, "code");
      const main = params.world === "main";
      return act(tabId, agent, [], params, async () => {
        const script = `(async () => {\n${code}\n})()`;
        const value = await evaluateExpression(tabId, script, main, EVAL_TIMEOUT_MS);
        return { value: value === undefined ? null : value };
      });
    }
    case "screenshot": {
      const { params } = request;
      const tabId = await existingTab(params.tab_id);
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
    case "close": {
      const tabId = await existingTab(request.params.tab_id);
      await chrome.tabs.remove(tabId);
      await releaseTab(tabId);
      return { closed: tabId };
    }
    default: {
      const unhandled = request;
      throw new Error(`Unknown method ${String(unhandled.method)}.`);
    }
  }
}

async function settle(tabId) {
  // Wait for a quiet DOM interval, bounded for continuously changing pages.
  await Promise.race([
    sleep(350),
    chrome.scripting
      .executeScript({
        target: { tabId },
        func: () =>
          new Promise((resolve) => {
            let quiet;
            const done = () => {
              observer.disconnect();
              clearTimeout(quiet);
              resolve(true);
            };
            const reset = () => {
              clearTimeout(quiet);
              quiet = setTimeout(done, 90);
            };
            const observer = new MutationObserver(reset);
            observer.observe(document, {
              childList: true,
              subtree: true,
              attributes: true,
              characterData: true,
            });
            reset();
            setTimeout(done, 340);
          }),
      })
      .catch(() => sleep(350)),
  ]);
}
let serverOrigin;
function allowed(tab) {
  if (tab.incognito) return false;
  for (const url of [tab.url, tab.pendingUrl]) {
    if (!url) continue;
    try {
      const u = new URL(url);
      if (u.origin === serverOrigin || !["http:", "https:", "about:"].includes(u.protocol)) return false;
    } catch {
      return false;
    }
  }
  return true;
}
function preflight(request, settings) {
  const { params: p, method } = request;

  if (method === "eval" && p.world === "main" && !settings.main)
    throw Error("Enable main-world evaluation in the extension");
  if (method === "upload" && p.files.some((f) => f.url || f.path) && !settings.files)
    throw Error("Enable file paths and downloads in the extension");
  if (method === "navigate" && !["back", "forward", "reload"].includes(p.url)) {
    if (!/^https?:/i.test(p.url) || !allowed({ url: p.url }))
      throw Error("Use an HTTP(S) page outside the management origin");
  }
}
async function runStep(request, active) {
  const { params: p, method, agent } = request;
  const id = p.tab_id;
  if (id !== undefined) {
    const owner = owners.get(id);
    if (owner && owner.agent !== agent) throw Error("Tab belongs to another agent");

    const tab = await chrome.tabs.get(id);
    if (!allowed(tab)) throw Error("Restricted tab");
    if (stoppedTabs.has(id)) {
      await present(id, request.agent, false);
      throw stoppedError(id);
    }
    if ((tab.discarded || tab.frozen) && method !== "close")
      throw Error("Tab is discarded or frozen. Activate it and retry.");
    await present(id, request.agent, true);
  }
  try {
    if (!active()) throw Error("Cancelled");
    if (id !== undefined) running.set(id, active);
    ensureActive(id);
    const result = await dispatch(request);
    if (result.opened) await present(result.opened.tab_id, request.agent, false);
    return result;
  } finally {
    running.delete(id);
    if (id !== undefined && method !== "close") await present(id, request.agent, false).catch(() => {});
  }
}

// Both numeric and named calls must enter the same queue.
export async function queueKey({ method, agent, params: { name, tab_id } }) {
  await restored;
  if (method === "tabs") return "tabs";
  const label = name ?? owners.get(tab_id)?.name;
  if (label) return JSON.stringify([agent, label]);
  return tab_id ?? "new";
}

export async function execute(request, settings, active) {
  const {
    agent,
    params: { name, steps },
  } = request;
  serverOrigin = settings.device.origin;
  paused = !!settings.paused;
  if (paused || !active()) throw Error("Browser paused or disconnected");
  if (request.method === "tabs") return dispatch(request);
  if (request.method !== "execute") throw Error("Unsupported browser request");
  let id = request.params.tab_id;
  if (name) {
    id = [...owners].find(([, o]) => o.agent === agent && o.name === name)?.[0];
  }
  if (id === undefined && (steps[0].action !== "navigate" || !/^https?:/.test(steps[0].url)))
    throw Error("Unknown tab. Start with navigate and an HTTP(S) URL.");
  if (id !== undefined && steps[0].window_id !== undefined) throw Error("window_id only targets new tabs");
  if (opening.has(owners.get(id))) throw Error("Tab is still opening. Wait for its initial batch.");
  const owner = { agent, name };
  const plan = steps.map(({ action, ...params }) => ({ method: action, params, agent, owner }));
  if (id !== undefined && plan.at(-1).method === "close" && !owners.has(id))
    throw Error("Only tabs opened by this agent can be closed");
  for (const [i, step] of plan.entries()) {
    try {
      preflight(step, settings);
    } catch (e) {
      throw Error(`Step ${i + 1} (${step.method}): ${message(e)}`);
    }
  }
  const deadline = Date.now() + 60_000;
  const runningNow = () => active() && Date.now() < deadline;
  const opened = [];
  let result;
  try {
    for (const [i, step] of plan.entries()) {
      try {
        if (!runningNow() || paused) throw Error("Paused, cancelled or time limit reached");
        step.params.intermediate = i < plan.length - 1;
        if (id !== undefined) step.params.tab_id = id;
        result = await runStep(step, runningNow);
        if (result.opened) id = result.opened.tab_id;
        if (result.opened_tabs) opened.push(...result.opened_tabs);
        if (result.wait_for?.found === false) throw Error("Wait timed out");
      } catch (e) {
        throw Error(
          `Step ${i + 1} (${step.method})${id === undefined ? "" : " on tab " + id} failed. Check the page before retrying. ${message(e)}`,
        );
      }
    }
  } finally {
    opening.delete(owner);
  }
  if (opened.length) result.opened_tabs = opened;
  if (!result.opened && !result.closed && request.params.tab_id === undefined) result.tab_id = id;
  return result;
}
