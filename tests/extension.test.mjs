import { TabQueue } from "../extension/browser/driver/queue.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { textWindow } from "../extension/browser/page/window.js";
import { snapshotPage } from "../extension/browser/page/snapshot.js";
import { groupTitles } from "../extension/browser/driver/tabs.js";
import { encodeReply } from "../extension/browser/driver/reply.js";
import { consoleLog, networkLog, logPage, recordEvent } from "../extension/browser/driver/recording.js";

test("continuations advance by complete scalars under both byte and character budgets", () => {
  const input = 'a😀b界"\\\r\n\t\u0000𐐷';
  for (const cap of [1, 2, 7, 100]) {
    let offset = 0,
      joined = "";
    do {
      const window = textWindow(offset, cap, 8);
      window.append(input.slice(0, 4));
      window.append(input.slice(4));
      const result = window.finish();
      assert.ok(result.text.isWellFormed());
      assert.ok(Buffer.byteLength(JSON.stringify(result.text)) <= 10);
      assert.equal(result.total, input.length);
      joined += result.text;
      offset = result.nextOffset;
      if (offset !== null) assert.equal(offset, joined.length);
    } while (offset !== null);
    assert.equal(joined, input);
  }
  assert.throws(() => textWindow(2, 1, 20).append(input), /splits/);
});

test("a large multilingual read survives JSON and the envelope limit", () => {
  const text = "界".repeat(3_000_000);
  const data = encodeReply("1", { text, total: text.length }, 0, 32 * 1024 * 1024);
  assert.equal(JSON.parse(data).result.text, text);
  const result = JSON.parse(encodeReply("2", { text: "😀".repeat(200), total: 1000 }, 15, 250)).result;
  assert.equal(result.nextOffset, 15 + result.text.length);
  assert.ok(result.text.isWellFormed());
  const safe = JSON.parse(encodeReply("3", { value: "ok", changes: { added: [text] } }, 0, 256));
  assert.equal(safe.result.value, "ok");
  assert.ok(safe.result.diagnostics_truncated);
});

test("a paged read retains the requested window and bounds single-line diagnostics", () => {
  globalThis.location = { href: "https://example.org/" };
  globalThis.document = {
    title: "Fixture",
    querySelectorAll: () => [],
    defaultView: { getComputedStyle: () => ({ display: "block" }) },
  };
  document.body = document.documentElement = {
    tagName: "BODY",
    ownerDocument: document,
    getAttribute: () => null,
    hasAttribute: () => false,
    setAttribute() {},
    getClientRects: () => [1],
    querySelector: () => null,
    querySelectorAll: () => [],
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 10,
    shadowRoot: null,
    innerText: "😀".repeat(10000),
  };
  const read = (options) =>
    snapshotPage({ scope: null, offset: 0, start: 1, maxBytes: 2048, maxChars: 99999, ...options });
  const first = read({});
  assert.ok(first.nextOffset && first.text.isWellFormed());
  assert.ok(Buffer.byteLength(JSON.stringify(first.text)) <= 2050);
  const next = read({ offset: first.nextOffset, maxChars: 1 });
  assert.equal(next.text, "😀");
  const summary = read({ lines: true });
  assert.ok(summary.limited);
  assert.equal(summary.lines[0].length, 1024);
});

test("clear removes only the returned log entries", () => {
  consoleLog.set(1, []);
  networkLog.set(1, new Map());
  for (const text of ["a", "b", "aa"]) recordEvent(1, "Log.entryAdded", { entry: { text } });
  assert.equal(logPage(1, { query: "a", limit: 1, clear: true }).entries[0].text, "aa");
  assert.deepEqual(
    logPage(1, {}).entries.map((e) => e.text),
    ["a", "b"],
  );
  for (const requestId of ["a", "b"])
    recordEvent(1, "Network.requestWillBeSent", {
      requestId,
      request: { url: "https://example.org/" + requestId },
    });
  logPage(1, { kind: "network", limit: 1, clear: true });
  assert.deepEqual([...networkLog.get(1).keys()], ["a"]);
});

test("cancellation in a tab queue preserves ordering and leaves other tabs independent", async () => {
  const queue = new TabQueue();
  const cancelled = new AbortController();
  const signal = new AbortController().signal;
  const events = [];
  const gate = Promise.withResolvers();
  const first = queue.run(1, signal, async () => {
    events.push("first");
    await gate.promise;
  });
  const second = queue.run(1, cancelled.signal, () => events.push("cancelled"));
  const third = queue.run(1, signal, () => events.push("third"));
  cancelled.abort();
  await queue.run(2, signal, () => events.push("other"));
  assert.deepEqual(events, ["first", "other"]);
  gate.resolve();
  await Promise.all([first, assert.rejects(second, /before execution/), third]);
  assert.deepEqual(events, ["first", "other", "third"]);
});

test("interactive reads cap long headings and exclude headings when querying controls", () => {
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  globalThis.location = { href: "https://x.com/example/status/1" };
  const makeEl = (tagName, opts = {}) => ({
    tagName,
    nodeType: 1,
    innerText: opts.innerText ?? "",
    textContent: opts.innerText ?? "",
    shadowRoot: null,
    childNodes: opts.childNodes ?? [],
    children: opts.childNodes ?? [],
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 10,
    getAttribute: (name) => opts.attrs?.[name] ?? null,
    hasAttribute: (name) => opts.attrs?.[name] !== undefined,
    setAttribute() {},
    removeAttribute() {},
    getClientRects: () => [1],
    getElementsByTagName: () => [],
    querySelector: (sel) => (sel === "slot" ? null : opts.childNodes?.[0] ?? null),
    querySelectorAll: () => [],
  });
  const longHeading = makeEl("H1", { innerText: `Long post about what it looks like ${"x".repeat(500)}` });
  const likeBtn = makeEl("BUTTON", { attrs: { "aria-label": "42 Likes. Like" } });
  const body = makeEl("BODY", { childNodes: [longHeading, likeBtn] });
  const doc = {
    title: "Post",
    body,
    documentElement: body,
    querySelectorAll: () => [],
    defaultView: { getComputedStyle: () => ({ display: "block" }) },
  };
  for (const el of [body, longHeading, likeBtn]) el.ownerDocument = doc;
  globalThis.document = doc;

  const read = (options) =>
    snapshotPage({ scope: null, offset: 0, start: 1, maxBytes: 4096, maxChars: 4096, ...options });
  const queried = read({ interactive: true, query: "Like", maxChars: 200 });
  assert.ok(queried.text.endsWith('\n[e1] button "42 Likes. Like"'));
  assert.ok(!queried.text.includes("# Long post"));
  const interactive = read({ interactive: true, maxChars: 400 });
  assert.ok(interactive.text.includes('[e1] button "42 Likes. Like"'));
  assert.ok(interactive.text.includes("\n# Long post"));
  assert.ok(interactive.text.length < 400);
  const full = read({});
  assert.ok(full.text.includes("x".repeat(500)));
});

test("groupTitles queries per window and ignores No current window errors", async () => {
  const prevChrome = globalThis.chrome;
  try {
    const calls = [];
    globalThis.chrome = {
      tabGroups: {
        query: async (filter) => {
          calls.push(filter);
          if (filter.windowId === 1) return [{ id: 10, title: "companion" }];
          throw new Error("No current window");
        },
      },
    };
    assert.deepEqual([...(await groupTitles([])).entries()], []);
    assert.deepEqual([...(await groupTitles([1, 2])).entries()], [[10, "companion"]]);
    assert.deepEqual([...(await groupTitles()).entries()], []);
    assert.deepEqual(calls, [{ windowId: 1 }, { windowId: 2 }, {}]);
  } finally {
    globalThis.chrome = prevChrome;
  }
});
