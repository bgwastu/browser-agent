import { pair } from "./pairing.js";
const $ = (id) => document.getElementById(id);
const store = chrome.storage.local;
const s = await store.get(null);
$("code").oninput = () => {
  try {
    $("destination").textContent = "Connect to " + new URL($("code").value.trim()).origin;
  } catch {
    $("destination").textContent = "Paste the complete pairing string";
  }
};
$("pair").onsubmit = async (e) => {
  e.preventDefault();
  try {
    $("pair").querySelector("button").disabled = true;
    await navigator.locks.request("browser-agent-pair", async () => {
      if ((await store.get("device")).device) throw Error("Already paired. Reopen the extension.");
      await pair($("code").value, $("name").value);
    });
    location.reload();
  } catch (e) {
    $("error").textContent = e.message;
  } finally {
    $("pair").querySelector("button").disabled = false;
  }
};
if (s.device) {
  $("connected").hidden = false;
  $("setup").hidden = true;
  $("device").textContent = s.device.label + "\n" + s.device.origin + "\n" + s.device.id;
  for (const id of ["main", "files", "overlay", "dialogs"]) {
    $(id).checked = s[id] ?? id === "overlay";
    $(id).onchange = () => store.set({ [id]: $(id).checked });
  }
  for (const [id, key, off, on] of [
    ["pause", "paused", "Pause all", "Resume"],
    ["disconnect", "offline", "Disconnect", "Connect"],
  ]) {
    $(id).textContent = s[key] ? on : off;
    $(id).onclick = async () => {
      await store.set({ [key]: !s[key] });
      location.reload();
    };
  }
  $("retry").onclick = () => chrome.runtime.sendMessage({ type: "retry" });
  $("console").onclick = () => chrome.tabs.create({ url: s.device.origin });
  $("forget").onclick = async () => {
    if (confirm("Forget this device? Revoke it in the console too.")) {
      await store.clear();
      location.reload();
    }
  };
}
async function refresh() {
  $("state").textContent = await chrome.runtime.sendMessage({ type: "status" });
  const w = await chrome.windows.getCurrent({ populate: true });
  const tab = w.tabs.find((t) => t.active);
  const { stopped = [] } = await chrome.storage.session.get("stopped");
  $("resume").hidden = !stopped.includes(tab?.id);
  $("resume").onclick = () => chrome.runtime.sendMessage({ type: "resume-tab", id: tab.id });
  $("check").textContent = [
    "Window " + w.id + " (" + w.type + ")",
    w.tabs.length + (w.tabs.length === 1 ? " tab" : " tabs"),
    "Active tab " + tab?.id + (tab?.discarded ? " discarded" : tab?.frozen ? " frozen" : ""),
  ].join("\n");
}
await refresh();
setInterval(refresh, 1500);
