import { evaluate, refLines, refCounters } from "./debugger.js";
import { ensureActive, sleep } from "./control.js";
import { pageRoots } from "../page.js";
import { identity } from "../page/references.js";
import { snapshotPage } from "../page/snapshot.js";
const LOAD_TIMEOUT_MS = 20_000;
const WAIT_FOR_MS = 10_000;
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
  const known = refLines.get(tabId) ?? new Map();
  refLines.set(tabId, known);
  full.identities = (options.targets ?? []).map((ref) => known.get(ref)).filter(Boolean);
  const result = await evaluate(tabId, snapshotPage, full);
  if (known !== refLines.get(tabId)) throw Error("Document changed. Read the page again.");
  refCounters.set(tabId, Math.max(refCounters.get(tabId) ?? 1, result.next));
  const refs = /^\[(e\d+)\] (.*)$/gm;
  for (const [, ref, description] of (options.text ? "" : result.text ?? result.targets.join("\n")).matchAll(refs)) {
    known.set(ref, identity(description));
  }
  if (known.size > 50_000)
    for (const key of [...known.keys()].slice(0, known.size - 50_000)) known.delete(key);
  if (result.text !== undefined) delete result.next;
  return result;
}
/** The outline's lines, or null when the page cannot be read. */
async function outlineLines(tabId) {
  try {
    return await snapshot(tabId, { lines: true });
  } catch {
    return null;
  }
}
// Return one boolean across the debugger boundary instead of transferring the outline.
async function containsText(tabId, wanted) {
  return evaluate(
    tabId,
    (needle) =>
      pageRoots().some((root) => {
        const element = root.body ?? root;
        return (
          (element.innerText ?? element.textContent ?? "").toLowerCase().includes(needle) ||
          [...element.querySelectorAll("input:not([type=password]),textarea,[aria-label]")].some((el) =>
            [el.getAttribute("aria-label"), el.placeholder, el.type === "password" ? "" : el.value].some(
              (value) => value?.toLowerCase().includes(needle),
            ),
          )
        );
      }),
    wanted,
  );
}
/** Waits up to WAIT_FOR_MS for text to appear in the tab's outline. */
async function waitForText(tabId, text) {
  const wanted = text.trim().toLowerCase();
  const deadline = Date.now() + WAIT_FOR_MS;
  for (;;) {
    ensureActive(tabId);
    if (await containsText(tabId, wanted)) return { text, found: true };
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
function scopeParam(value) {
  if (value === undefined || value === null || value === "" || value === "all") return null;
  if (typeof value === "string" && (value === "main" || value === "dialog" || /^e\d+$/.test(value)))
    return value;
  throw new Error('scope must be "main", "dialog", "all", or a ref such as e12.');
}

export {
  WAIT_FOR_MS,
  snapshot,
  waitForLoad,
  outlineLines,
  waitForText,
  containsText,
  waitForParam,
  samePage,
  scopeParam,
};
