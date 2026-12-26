import { TabQueue } from "./driver/queue.js";
import { browserName, serverUrl } from "./pairing.js";
import { encodeReply } from "./driver/reply.js";
import init, { check_request, reply_limit } from "./protocol.js";
import { execute, queueKey } from "./driver.js";

const ready = init({ module_or_path: chrome.runtime.getURL("protocol_bg.wasm") });
const queues = new TabQueue();
const calls = new Set();
const revoked = "Access revoked. Pair again";
let socket,
  retry,
  generation = 0,
  connecting = false,
  delay = 1000,
  state = "Offline";
function status(message) {
  state = message;
  chrome.action.setTitle({ title: "Browser Agent " + message });
}
async function heartbeat(ws) {
  const { paused, device } = await chrome.storage.local.get(["paused", "device"]);
  if (ws !== socket || ws.readyState !== WebSocket.OPEN || !device) return;
  const windows = await chrome.windows
    .getAll({ populate: true, windowTypes: ["normal", "popup"] })
    .catch((e) => (/no current window/i.test(String(e)) ? [] : Promise.reject(e)));
  status(paused ? "Paused" : "Connected");
  ws.send(
    JSON.stringify({
      type: "ping",
      paused: !!paused,
      windows: windows.length,
      tabs: windows.reduce((n, w) => n + w.tabs.length, 0),
    }),
  );
}
async function queue(ws, msg, active) {
  const controller = new AbortController();
  const budget = msg.timeout_ms ?? 90_000;
  const deadline = performance.now() + budget;
  const timeout = setTimeout(() => controller.abort(), budget);
  calls.add(controller);
  active.set(msg.id, controller);
  const current = () => ws === socket && ws.readyState === 1 && active.get(msg.id) === controller;
  const live = () => current() && !controller.signal.aborted && performance.now() < deadline;
  live.signal = controller.signal;
  live.abort = () => controller.abort();
  try {
    await ready;
    check_request(msg.method, JSON.stringify(msg.params));
    await queues.run(await queueKey(msg), live.signal, async () => {
      const settings = await chrome.storage.local.get(["device", "paused"]);
      if (!live()) throw Error("Expired in browser queue before execution");
      const result = await execute(msg, settings, live);
      const data = encodeReply(msg.id, result, msg.params.steps?.at(-1)?.offset ?? 0, reply_limit());
      if (current()) ws.send(data);
    });
  } catch (e) {
    if (current())
      ws.send(
        JSON.stringify({
          id: msg.id,
          error: String(e)
            .slice(0, 1000)
            .replace(/[\ud800-\udfff]/gu, "\ufffd"),
        }),
      );
  } finally {
    clearTimeout(timeout);
    active.delete(msg.id);
    calls.delete(controller);
  }
}
function again(gen, message) {
  if (gen !== generation) return;
  status(message);
  clearTimeout(retry);
  retry = setTimeout(connect, delay);
  delay = Math.min(30000, delay * 2);
}
async function connect() {
  if (connecting || socket) return;
  const gen = generation;
  connecting = true;
  try {
    const { device } = await chrome.storage.local.get("device");
    if (!device) return status("Pair a browser");
    status("Connecting");
    // HTTPS preflight avoids opening a worker WebSocket behind an auth challenge.
    const res = await fetch(device.origin + "/api/ticket", {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + device.credential },
      body: JSON.stringify({ id: device.id }),
    });
    if (gen !== generation) return;
    if (res.status === 401) return status(revoked);
    if (!res.ok)
      return again(gen, res.status === 409 ? "Device already connected" : "Ticket error " + res.status);
    const { ticket } = await res.json();
    if (gen !== generation) return;
    const ws = (socket = new WebSocket(device.origin.replace(/^http/, "ws") + "/ext"));
    const active = new Map();
    const deadline = setTimeout(() => ws.close(), 12000);
    ws.onopen = async () => {
      const browser = browserName();
      ws.send(
        JSON.stringify({
          ticket,
          protocol: 2,
          browser,
          version: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1],
          build: chrome.runtime.getManifest().version_name,
        }),
      );
    };
    ws.onmessage = ({ data }) => {
      if (ws !== socket) return;
      const msg = JSON.parse(data);
      if (msg.ready) {
        clearTimeout(deadline);
        delay = 1000;
        void heartbeat(ws);
      } else if (msg.cancel) {
        active.get(msg.cancel)?.abort();
        active.delete(msg.cancel);
      } else if (msg.id && msg.params) queue(ws, msg, active);
    };
    ws.onclose = () => {
      clearTimeout(deadline);
      for (const call of active.values()) call.abort();
      active.clear();
      if (ws !== socket) return;
      socket = null;
      again(gen, "Disconnected. Retrying");
    };
  } catch {
    again(gen, "Cannot reach server. Retrying");
  } finally {
    if (gen === generation) connecting = false;
  }
}
function reconnect() {
  generation++;
  connecting = false;
  clearTimeout(retry);
  const old = socket;
  socket = null;
  old?.close();
  delay = 1000;
  void connect();
}
chrome.storage.onChanged.addListener((c, area) => {
  if (area !== "local") return;
  if (c.device || c.paused?.newValue) for (const call of calls) call.abort();
  if (c.device) reconnect();
  else if (c.paused && socket) void heartbeat(socket);
});
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL(""))) return;
  if (msg.type === "status") reply(state);
  if (msg.type === "retry") {
    reconnect();
    reply(true);
  }
});
setInterval(() => {
  if (socket) void heartbeat(socket);
}, 20000);
chrome.alarms.create("connect", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => void connect());
void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
void connect();

// Coalesce bursts from session restore into one inventory update.
let inventoryTimer;
function inventoryChanged() {
  clearTimeout(inventoryTimer);
  inventoryTimer = setTimeout(() => {
    if (socket) void heartbeat(socket);
  }, 250);
}
chrome.tabs.onCreated.addListener(inventoryChanged);
chrome.tabs.onRemoved.addListener(inventoryChanged);
chrome.tabs.onAttached.addListener(inventoryChanged);

// All status and actions are derived from the sender and trusted storage.
// Do not disclose IDs to a page that doesn't already know them.
async function profile(msg, sender) {
  const origin = serverUrl(sender.origin).origin;
  if (origin !== new URL(sender.url).origin) throw Error("Invalid origin");
  const { device, paused } = await chrome.storage.local.get(["device", "paused"]);
  if (device && device.origin !== origin) return { state: "elsewhere" };
  let mode = "unpaired";
  if (device) {
    if (state === revoked) mode = "revoked";
    else if (paused) mode = "paused";
    else if (state === "Connected" && socket?.readyState === WebSocket.OPEN) mode = "connected";
    else if (state === "Connecting") mode = "connecting";
    else mode = "retry";
  }
  const { approval } = await chrome.storage.session.get("approval");
  if (
    approval?.windowId &&
    approval.expires > Date.now() &&
    approval.documentId === sender.documentId &&
    approval.mode === mode &&
    approval.deviceId === device?.id
  ) {
    const existing = await chrome.windows.get(approval.windowId).catch(() => null);
    if (existing) {
      if (msg.type === "request-approval") await chrome.windows.update(existing.id, { focused: true });
      return { state: "waiting" };
    }
  }
  const summary = { state: mode };
  if (msg.type === "profile") {
    if (device && msg.ids?.includes(device.id)) summary.id = device.id;
    return summary;
  }
  if (!["unpaired", "revoked", "paused", "retry"].includes(mode)) return summary;
  const nonce = crypto.randomUUID();
  await chrome.storage.session.set({
    approval: {
      nonce,
      origin,
      mode,
      deviceId: device?.id,
      documentId: sender.documentId,
      tabId: sender.tab.id,
      expires: Date.now() + 120000,
    },
  });
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL("approve.html#" + nonce),
    type: "popup",
    width: 460,
    height: 500,
    focused: true,
  });
  const { approval: pending } = await chrome.storage.session.get("approval");
  if (pending?.nonce === nonce)
    await chrome.storage.session.set({ approval: { ...pending, windowId: win.id } });
  return { state: "waiting" };
}
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!sender.tab || sender.frameId !== 0 || !["profile", "request-approval"].includes(msg.type)) return;
  profile(msg, sender)
    .then(reply)
    .catch(() => reply({ state: "unavailable" }));
  return true;
});
