import { browserName, pair } from "./pairing.js";
const $ = (id) => document.getElementById(id);
const { approval } = await chrome.storage.session.get("approval");
const { device } = await chrome.storage.local.get("device");
const expired = "This request expired. Return to the dashboard and try again.";
$("cancel").onclick = async () => {
  const { approval: pending } = await chrome.storage.session.get("approval");
  if (pending?.nonce === location.hash.slice(1)) await chrome.storage.session.remove("approval");
  window.close();
};
function valid(request, current) {
  return (
    request &&
    request.nonce === location.hash.slice(1) &&
    request.expires > Date.now() &&
    current?.id === request.deviceId &&
    (!current || current.origin === request.origin)
  );
}
if (!valid(approval, device)) {
  $("error").textContent = expired;
} else {
  const { origin, mode, documentId, tabId } = approval;
  const pairing = mode === "unpaired" || mode === "revoked";
  const verb = pairing ? "Pair" : mode === "paused" ? "Resume" : "Reconnect";
  $("title").textContent = verb + " this browser?";
  $("origin").textContent = origin;
  $("help").textContent =
    "Agents on this server can read and change signed-in pages in this profile. Continue only if you trust this server.";
  $("label").hidden = !pairing;
  $("name").disabled = !pairing;
  $("name").value =
    device?.label || browserName() + " on " + (navigator.userAgentData?.platform || "this computer");
  $("accept").textContent = verb + " browser";
  $("accept").disabled = false;
  const timer = setTimeout(() => {
    $("error").textContent = expired;
    $("accept").disabled = true;
  }, approval.expires - Date.now());
  $("approval").onsubmit = async (event) => {
    event.preventDefault();
    if ($("accept").disabled) return;
    $("accept").disabled = true;
    $("cancel").disabled = true;
    $("error").textContent = "";
    $("accept").textContent = "Connecting…";
    try {
      await navigator.locks.request("browser-agent-pair", async () => {
        const { approval: pending } = await chrome.storage.session.get("approval");
        const { device: current } = await chrome.storage.local.get("device");
        if (!valid(pending, current)) throw Error(expired);
        if (pairing) {
          const answer = await chrome.tabs
            .sendMessage(tabId, { type: "issue-code", origin }, { documentId })
            .catch(() => null);
          if (!answer) throw Error("Reopen the dashboard and start pairing again.");
          if (answer.error === 401) throw Error("Sign in again on the dashboard and retry.");
          if (!answer.pair) throw Error("Could not reach the server. Try again.");
          await pair(answer.pair, $("name").value, origin);
        } else if (mode === "paused") {
          await chrome.storage.local.set({ paused: false });
        } else if (mode === "offline") {
          await chrome.storage.local.set({ offline: false });
        } else {
          await chrome.runtime.sendMessage({ type: "retry" });
        }
        const latest = await chrome.storage.session.get("approval");
        if (latest.approval?.nonce === approval.nonce) await chrome.storage.session.remove("approval");
      });
      clearTimeout(timer);
      window.close();
    } catch (error) {
      $("error").textContent = error.message;
      $("accept").textContent = "Try again";
      $("accept").disabled = Date.now() >= approval.expires;
      $("cancel").disabled = false;
    }
  };
}
