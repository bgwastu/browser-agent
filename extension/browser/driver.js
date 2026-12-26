import { upload } from "./driver/uploads.js";
import { LOG_LIMIT, consoleLog, networkLog, logBody, logPage } from "./driver/recording.js";
import { groupTab, groupTitles, tabSummary, existingTab } from "./driver/tabs.js";
import { identity } from "./page/references.js";
import { pointAt } from "./page.js";
import { diff, reply_limit } from "./protocol.js";
import {
  attach,
  cdp,
  evaluate,
  evaluateExpression,
  forget,
  startRecording,
  dialogLog,
  refLines,
} from "./driver/debugger.js";
import {
  message,
  staleRef,
  ensureActive,
  sleep,
  running,
  paused,
  setPaused,
  owners,
  opening,
  releaseTab,
  saveOwners,
  restored,
  stoppedTabs,
  stoppedError,
  present,
  pointer,
  spotlight,
} from "./driver/control.js";
import {
  located,
  parseKey,
  pressKey,
  modifierBits,
  mouse,
  clickPoint,
  dragPoints,
  clickRef,
  fillField,
} from "./driver/input.js";
import {
  WAIT_FOR_MS,
  snapshot,
  waitForLoad,
  outlineLines,
  waitForText,
  containsText,
  waitForParam,
  samePage,
  scopeParam,
} from "./driver/read.js";
import { screenshot } from "./driver/screenshot.js";
const EVAL_TIMEOUT_MS = 30_000;
/** Reads the page before an action; each ref must be on it now. */
async function startAction(tabId, refs, report) {
  try {
    await attach(tabId);
  } catch (error) {
    // Navigating away from a page the extension cannot control still works.
    if (refs.length > 0) throw error;
  }
  await waitForLoad(tabId);
  const snapshotBefore = refs.length
    ? await snapshot(tabId, { lines: report, targets: refs })
    : report
      ? await outlineLines(tabId)
      : null;
  const before = snapshotBefore?.targets ?? [];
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
  return { before: snapshotBefore, targets, refs: resolved, remapped, url: tab.url ?? "", front: front?.id };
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
    const freshTab = await chrome.tabs.get(id);
    tabs.push(tabSummary(freshTab, await groupTitles([freshTab.windowId])));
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
    const changes = after && JSON.parse(diff(start.before?.lines, after.lines, !samePage(start.url, url)));
    if (changes && (start.before?.limited || after.limited)) changes.truncated = true;
    outcome = {
      url,
      title: tab?.title ?? "",
      ...(changes ? { changes } : {}),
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
function required(value, name) {
  if (typeof value !== "string" || value === "") throw new Error(`${name} must be a non-empty string.`);
  return value;
}
/** Opens a background tab in the agent's group, in the last focused window (or a new one). */
async function openTab(url, group, windowId, owner, active) {
  const window =
    windowId === undefined
      ? await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null)
      : await chrome.windows.get(windowId);
  if (window && (window.incognito || window.type !== "normal"))
    throw Error("Choose a non-private normal window");
  if (!active() || paused) throw Error("Cancelled before opening tab");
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
async function dispatch(request) {
  const { agent } = request;
  switch (request.method) {
    case "tabs": {
      const { window_id, query = "", group } = request.params;
      const windows = await chrome.windows
        .getAll({ populate: true, windowTypes: ["normal", "popup"] })
        .catch((e) => (/no current window/i.test(String(e)) ? [] : Promise.reject(e)));
      const groups = await groupTitles(windows.map((w) => w.id));
      const tabs = windows
        .filter((w) => !w.incognito && (window_id === undefined || window_id === w.id))
        .flatMap((w) =>
          w.tabs
            .filter((t) => allowed(t) && (!owners.has(t.id) || owners.get(t.id).agent === agent))
            .map((t) => ({
              ...tabSummary(t, groups),
              owned: owners.has(t.id),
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
        const tabId = await openTab(
          target,
          params.group?.trim() || agent,
          params.window_id,
          request.owner,
          request.active,
        );
        running.set(tabId, request.active);
        request.openedId = tabId;
        await waitForLoad(tabId);
        const waitFor = waitForParam(params);
        const waited = waitFor !== null ? await waitForText(tabId, waitFor) : undefined;
        const rawTab = await chrome.tabs.get(tabId);
        const tab = tabSummary(rawTab, await groupTitles([rawTab.windowId]));
        return { opened: tab, ...(waited !== undefined ? { wait_for: waited } : {}) };
      }
      const tabId = await existingTab(params.tab_id);
      return act(tabId, agent, [], params, async () => {
        ensureActive(tabId);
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
            : await containsText(id, text.toLowerCase());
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
        maxChars: params.max_chars ?? Number.MAX_SAFE_INTEGER,
        maxBytes: reply_limit() - 4096,
        text: params.text === true,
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
        return upload(tabId, start.refs[0], params.files, allowed);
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
      return logPage(tabId, params);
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
      return act(tabId, agent, [], { ...params, intermediate: true }, async () => {
        const script = `(async () => {\n${code}\n})()`;
        const value = await evaluateExpression(tabId, script, main, EVAL_TIMEOUT_MS);
        return { value: value === undefined ? null : value };
      });
    }
    case "screenshot": {
      return screenshot(await existingTab(request.params.tab_id), request.params);
    }
    case "close": {
      const tabId = await existingTab(request.params.tab_id);
      ensureActive(tabId);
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
function preflight(request) {
  const { params: p, method } = request;
  if (method === "upload" && p.files.some((file) => file.url && !allowed({ url: file.url })))
    throw Error("Invalid upload URL");
  if (method === "click") modifierBits(p.modifiers);
  if (method === "key") parseKey(p.key);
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
    request.active = active;
    const result = await dispatch(request);
    if (result.opened) await present(result.opened.tab_id, request.agent, false);
    return result;
  } finally {
    running.delete(id ?? request.openedId);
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
  setPaused(!!settings.paused);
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
      preflight(step);
    } catch (e) {
      throw Error(`Step ${i + 1} (${step.method}): ${message(e)}`);
    }
  }
  const opened = [];
  let result;
  try {
    for (const [i, step] of plan.entries()) {
      try {
        if (!active() || paused) throw Error("Paused, cancelled or time limit reached");
        step.params.intermediate = i < plan.length - 1;
        if (id !== undefined) step.params.tab_id = id;
        result = await runStep(step, active);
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
