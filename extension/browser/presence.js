// Installed in this profile is independent of server connectivity. Never
// expose paired device identifiers, destinations or storage to the page.
if (document.querySelector('meta[name="browser-agent-console"]')) {
  const report = () => {
    try {
      if (chrome.runtime?.id) document.dispatchEvent(new Event("browser-agent:present"));
    } catch {
      // A disabled or replaced extension has an invalidated runtime.
    }
  };
  document.addEventListener("browser-agent:check", report);
  report();
}
