// Shared by extension-owned pages only. A pairing code only works on the
// origin that issued it. The long-lived credential stays in trusted storage.
export function serverUrl(raw) {
  const url = new URL(raw.trim());
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))
    )
  ) {
    throw Error("Use an HTTPS console or a local server.");
  }
  return url;
}

export function browserName() {
  return navigator.brave ? "Brave" : navigator.userAgent.includes("Edg/") ? "Edge" : "Chrome";
}

export async function pair(raw, label, expectedOrigin) {
  const url = serverUrl(raw);
  if ((expectedOrigin && url.origin !== expectedOrigin) || !/^#[a-f0-9]{64}$/.test(url.hash))
    throw Error("Invalid pairing code. Get a new one from the console.");
  if (!label.trim()) throw Error("Enter a browser name.");
  const response = await fetch(url.origin + "/api/pair", {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(12000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label: label.trim(), code: url.hash.slice(1) }),
  });
  if (response.status === 401) throw Error("This code expired or was used. Get a new one from the console.");
  if (!response.ok) throw Error("Pairing failed. Check the server and try again.");
  const { id, credential } = await response.json();
  if (!id || !credential) throw Error("The server did not return a device credential.");
  await chrome.storage.local.set({
    device: { id, credential, origin: url.origin, label: label.trim() },
    offline: false,
    paused: false,
  });
}
