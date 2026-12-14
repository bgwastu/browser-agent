// One top-level console document. The page can ask for an approval window,
// but only the extension can approve and exchange a code.
if (document.querySelector('meta[name="browser-agent-console"]')) {
  const announce = (detail) => document.dispatchEvent(new CustomEvent("browser-agent:present", { detail }));

  async function report(event) {
    if (!chrome.runtime?.id) return;
    announce({ state: "checking" });
    try {
      const ids = Array.isArray(event?.detail) ? event.detail : [];
      const result = await chrome.runtime.sendMessage({ type: "profile", ids });
      if (result) announce(result);
    } catch {
      announce({ state: "unavailable" });
    }
  }
  document.addEventListener("browser-agent:check", report);
  document.addEventListener(
    "click",
    async (event) => {
      if (
        !document.querySelector("#local") ||
        !event.isTrusted ||
        !event.target.closest?.("#pair") ||
        document.hidden
      )
        return;
      try {
        const result = await chrome.runtime.sendMessage({ type: "request-approval" });
        announce(result ?? { state: "unavailable" });
      } catch {
        announce({ state: "unavailable" });
      }
    },
    true,
  );

  // Fetch with the operator session only after confirmation, directly from
  // this document. Never put the code on the DOM or a page-visible event.
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (
      sender.id !== chrome.runtime.id ||
      !sender.url?.startsWith(chrome.runtime.getURL("approve.html#")) ||
      msg.type !== "issue-code" ||
      msg.origin !== location.origin
    )
      return;
    fetch("/api/code", {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    })
      .then(async (response) => reply(response.ok ? await response.json() : { error: response.status }))
      .catch(() => reply({ error: 0 }));
    return true;
  });
  // Keep older consoles aware of presence even without a status request.
  announce({ state: "checking" });
}
