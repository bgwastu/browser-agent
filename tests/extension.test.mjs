import { TabQueue } from "../extension/browser/driver/queue.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { textWindow } from "../extension/browser/page/window.js";
import { snapshotPage } from "../extension/browser/page/snapshot.js";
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
