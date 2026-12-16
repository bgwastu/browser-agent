import { pair } from "./pairing.js";
const $ = (id) => document.getElementById(id);
const store = chrome.storage.local;
const s = await store.get(null);
$("build").textContent = "Build " + chrome.runtime.getManifest().version_name;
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
  $("pause").textContent = s.paused ? "Resume" : "Pause all";
  $("pause").onclick = async () => {
    await store.set({ paused: !s.paused });
    location.reload();
  };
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
}
await refresh();
setInterval(refresh, 1500);
