const $ = (id) => document.getElementById(id);
const text = (id, value) => ($(id).textContent = value);
const el = (tag, value) => {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
};
let data,
  source,
  paused = false,
  rows = [];
async function api(path, body, key) {
  const r = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw Error(r.status === 401 ? "Sign in with your admin key." : "Server returned " + r.status);
  return r.headers.get("content-type")?.includes("json") ? r.json() : null;
}
function show(title, help, value) {
  text("heading", title);
  text("help", help);
  $("value").value = value;
  text("copy", "Copy");
  $("dialog").showModal();
}
$("done").onclick = () => $("dialog").close();
$("dialog").onclose = () => ($("value").value = "");
$("copy").onclick = async () => {
  await navigator.clipboard.writeText($("value").value);
  text("copy", "Copied");
};
$("config").onclick = () =>
  show(
    "Connect an MCP client",
    "Replace the placeholder locally with MCP_KEY. Use a unique X-Agent-Id for each client.",
    JSON.stringify(
      {
        mcpServers: {
          "browser-agent": {
            url: location.origin + "/mcp",
            headers: { Authorization: "Bearer <MCP_KEY>", "X-Agent-Id": "Research" },
          },
        },
      },
      null,
      2,
    ),
  );
$("pair").onclick = async () =>
  show(
    "Pair a browser",
    "Paste this string into the extension. It works once and expires in two minutes.",
    (await api("code", {})).pair,
  );
$("logout").onclick = async () => {
  await api("logout", {});
  location.reload();
};
$("login").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("login", {}, $("key").value);
    $("key").value = "";
    await start();
  } catch (err) {
    text("notice", err.message);
  }
};
let presenceTimer;
function presence(state) {
  $("install").hidden = !!state;
  $("pair").hidden = !state;
  text("hint", state && data?.devices.length === 0 ? "Pair this browser to get started." : "");
}
function detect() {
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(() => presence(null), 800);
  document.dispatchEvent(new Event("browser-agent:check"));
}
document.addEventListener("browser-agent:present", (e) => {
  clearTimeout(presenceTimer);
  presence(true);
});
$("check").onclick = () => location.reload();
window.addEventListener("focus", detect);

function deviceCard(d) {
  const card = el("article", "");
  const row = el("div", "");
  row.className = "row";
  const title = el("b", d.label);
  title.className = "grow";
  const status = el(
    "span",
    !d.info ? "Offline" : d.age > 45 ? "Reconnecting" : d.info.paused ? "Paused" : "Connected",
  );
  if (status.textContent === "Connected") status.className = "good";
  row.append(title, status);
  const details = el("details", "");
  details.open = !!document.getElementById(d.id)?.open;
  details.id = d.id;
  const i = d.info;
  const count = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  const summary = i
    ? i.browser +
      (i.tabs == null ? "" : " with " + count(i.tabs, "tab") + " in " + count(i.windows, "window"))
    : "Device details";
  const copy = el("button", "Copy ID");
  copy.onclick = async () => {
    await navigator.clipboard.writeText(d.id);
    copy.textContent = "Copied";
  };
  const revoke = el("button", "Revoke access");
  revoke.onclick = async () => {
    if (confirm("Revoke access for " + d.label + "?")) {
      await api("revoke", { id: d.id });
      await refresh();
    }
  };
  details.append(el("summary", summary), el("code", d.id), copy, revoke);
  if (i)
    details.append(
      el("p", "Extension " + i.extension + " last responded " + count(d.age, "second") + " ago."),
    );
  card.append(row, details);
  return card;
}
async function refresh() {
  data = await api("status");
  data.devices.sort((a, b) => a.label.localeCompare(b.label));
  $("devices").replaceChildren(...data.devices.map(deviceCard));
  draw();
}
function draw() {
  if (paused) return;
  const visible = rows.filter((e) => e.time >= Date.now() / 1000 - 900);
  const finished = new Set(visible.filter((e) => e.ms != null).map((e) => e.call));
  const recent = visible.filter((e) => e.state !== "started" || !finished.has(e.call)).slice(0, 30);
  const items = recent.map((e) => {
    const row = el("div", "");
    row.className = "row";
    const time = el("time", new Date(e.time * 1000).toLocaleTimeString([], { hour12: false }));
    const name = el("b", e.tool || e.state);
    const device = el("span", data.devices.find((d) => d.id === e.device)?.label ?? "Former browser");
    device.className = "device";
    const result = el("span", e.state === "ok" ? e.ms + " ms" : e.tool ? e.state : "");
    result.className = "result" + (["failed", "timeout", "interrupted"].includes(e.state) ? " bad" : "");
    row.append(time, name, device, result);
    if (e.tool)
      row.title = [
        e.agent && "Agent " + e.agent,
        e.tab_id && "Tab " + e.tab_id,
        e.window_id && "Window " + e.window_id,
      ]
        .filter(Boolean)
        .join("\n");
    return row;
  });
  $("events").replaceChildren(
    ...(items.length ? items : [el("p", "Recent browser actions will appear here.")]),
  );
}
$("pause").onclick = () => {
  paused = !paused;
  text("pause", paused ? "Resume" : "Pause");
  draw();
};
let updated, frame;
async function start() {
  await refresh();
  $("login").hidden = true;
  $("home").hidden = $("logout").hidden = false;
  text("notice", "");
  detect();
  source = new EventSource("/api/events");
  source.addEventListener("reset", () => {
    rows = [];
    draw();
  });
  source.onopen = () => text("stream", "");
  source.onerror = () => text("stream", "Reconnecting");
  source.onmessage = (msg) => {
    const event = JSON.parse(msg.data);
    rows.unshift(event);
    rows.length = Math.min(rows.length, 500);
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = null;
        draw();
      });
    if (!event.tool) {
      clearTimeout(updated);
      updated = setTimeout(refresh, 300);
    }
  };
  setInterval(() => refresh().catch(() => location.reload()), 5000);
}
window.onunhandledrejection = (e) => text("notice", e.reason.message);
start().catch(() => {
  $("login").hidden = false;
});
