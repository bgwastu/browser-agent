import init, { check_request } from "./protocol.js";
import { execute } from "./driver.js";

const ready = init({ module_or_path: chrome.runtime.getURL("protocol_bg.wasm") });
const queues = new Map();
let socket,
  retry,
  generation = 0,
  connecting = false,
  delay = 1000,
  state = "Offline";
function status(message) {
  state = message;
  chrome.action.setTitle({ title: "Browser Agent " + message });
  chrome.action.setBadgeBackgroundColor({ color: message === "Connected" ? "#177862" : "#8a4d24" });
  chrome.action.setBadgeText({ text: message === "Connected" ? "ON" : message === "Paused" ? "II" : "–" });
}
async function heartbeat(ws) {
  const { paused, device } = await chrome.storage.local.get(["paused", "device"]);
  if (ws !== socket || ws.readyState !== WebSocket.OPEN || !device) return;
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ["normal", "popup"] });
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
function queue(ws, msg, active) {
  const tab = msg.params.tab_id ?? "new";
  active.add(msg.id);
  const task = (queues.get(tab) ?? Promise.resolve()).then(async () => {
    try {
      await ready;
      check_request(msg.method, JSON.stringify(msg.params));
      const settings = await chrome.storage.local.get(["device", "paused", "main", "files"]);
      if (ws !== socket || !active.has(msg.id) || ws.readyState !== 1) return;
      const result = await execute(
        msg,
        settings,
        () => ws === socket && ws.readyState === 1 && active.has(msg.id),
      );
      const data = JSON.stringify({ id: msg.id, result });
      if (new TextEncoder().encode(data).length > 7500000)
        throw Error("Result too large. Narrow the request.");
      if (ws === socket && active.has(msg.id) && ws.readyState === 1) ws.send(data);
    } catch (e) {
      if (ws === socket && active.has(msg.id) && ws.readyState === 1)
        ws.send(JSON.stringify({ id: msg.id, error: String(e).slice(0, 1000) }));
    } finally {
      active.delete(msg.id);
      if (queues.get(tab) === task) queues.delete(tab);
    }
  });
  queues.set(tab, task);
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
    const { device, offline } = await chrome.storage.local.get(["device", "offline"]);
    if (!device || offline) return status(device ? "Disconnected" : "Pair a browser");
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
    if (res.status === 401) return status("Access revoked. Pair again");
    if (!res.ok)
      return again(gen, res.status === 409 ? "Device already connected" : "Ticket error " + res.status);
    const { ticket } = await res.json();
    if (gen !== generation) return;
    const ws = (socket = new WebSocket(device.origin.replace(/^http/, "ws") + "/ext"));
    const active = new Set();
    const deadline = setTimeout(() => ws.close(), 12000);
    ws.onopen = async () => {
      const browser = navigator.brave ? "Brave" : navigator.userAgent.includes("Edg/") ? "Edge" : "Chrome";
      ws.send(
        JSON.stringify({
          ticket,
          protocol: 1,
          browser,
          version: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1],
          extension: chrome.runtime.getManifest().version,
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
      } else if (msg.cancel) active.delete(msg.cancel);
      else if (msg.id && msg.params) queue(ws, msg, active);
    };
    ws.onclose = () => {
      clearTimeout(deadline);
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
  if (c.device || c.offline) reconnect();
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
