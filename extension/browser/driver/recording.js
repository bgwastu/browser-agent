const LOG_LIMIT = 500;
/** Tabs recording logs (since the first logs call), with what they recorded. */
const consoleLog = new Map();
const networkLog = new Map();
let sequence = Date.now() * 1000;
const dropped = new WeakMap();
function noteDrop(collection) {
  dropped.set(collection, (dropped.get(collection) ?? 0) + 1);
}
function capped(list, entry) {
  entry.seq = ++sequence;
  list.push(entry);
  if (list.length > LOG_LIMIT) {
    noteDrop(list);
    list.splice(0, list.length - LOG_LIMIT);
  }
}
function remoteText(value) {
  if (value.value !== undefined)
    return typeof value.value === "string" ? value.value : JSON.stringify(value.value);
  return value.description ?? value.unserializableValue ?? value.type ?? "";
}
// Keep diagnostics useful without retaining raw credential-bearing metadata.
function logUrl(raw) {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) return url.protocol;
    return url.origin + url.pathname.replace(/[^/]{32,}/g, "[redacted]");
  } catch {
    return "[redacted]";
  }
}
function logHeaders(headers) {
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) =>
      /^(content-type|content-length|content-encoding|cache-control|accept|accept-encoding)$/i.test(k),
    ),
  );
}
function logBody(body) {
  if (body.length > 500000) return "[large body omitted]";
  try {
    return JSON.stringify(JSON.parse(body), (key, value) => {
      if (
        /passw|passwd|token|secret|auth|session|cookie|credential|api.?key|csrf|xsrf|signature|^code$|^key$/i.test(
          key,
        )
      )
        return "[redacted]";
      if (typeof value === "string") {
        if (/^(bearer |basic |eyJ)/i.test(value)) return "[redacted]";
        if (/^https?:/i.test(value)) return logUrl(value);
      }
      return value;
    });
  } catch {
    return "[non-JSON body omitted]";
  }
}
/** Records console and network events of tabs that are recording. */
function recordEvent(tabId, method, params) {
  const logs = consoleLog.get(tabId);
  const requests = networkLog.get(tabId);
  if (logs === undefined || requests === undefined) return;
  switch (method) {
    case "Runtime.consoleAPICalled": {
      const args = params.args ?? [];
      const frame = params.stackTrace?.callFrames?.[0];
      const text = args.map(remoteText).join(" ").slice(0, 4_000);
      capped(logs, {
        level: String(params.type ?? "log"),
        text,
        ...(frame?.url && !text.includes(frame.url)
          ? { source: `${logUrl(frame.url)}:${frame.lineNumber + 1}` }
          : {}),
      });
      break;
    }
    case "Runtime.exceptionThrown": {
      const details = params.exceptionDetails ?? {};
      const text = (details.exception?.description ?? details.text ?? "").slice(0, 4_000);
      capped(logs, {
        level: "exception",
        text,
        ...(details.url && !text.includes(details.url)
          ? { source: `${logUrl(details.url)}:${(details.lineNumber ?? 0) + 1}` }
          : {}),
      });
      break;
    }
    case "Log.entryAdded": {
      const entry = params.entry ?? {};
      if (entry.source === "console-api") break;
      capped(logs, {
        level: entry.level ?? "log",
        text: `${entry.text ?? ""}`.slice(0, 4_000),
        ...(entry.url ? { source: logUrl(entry.url) } : {}),
      });
      break;
    }
    case "Page.frameNavigated": {
      const frame = params.frame ?? {};
      if (frame.parentId === undefined) capped(logs, { level: "navigated", text: logUrl(frame.url) });
      break;
    }
    case "Network.requestWillBeSent": {
      const request = params.request ?? {};
      // Other extensions' content scripts load from their own origin: not the page's traffic.
      if (/^(chrome|brave|edge)-extension:|^data:/.test(request.url ?? "")) break;
      const id = String(params.requestId);
      requests.set(id, {
        seq: ++sequence,
        id,
        method: request.method ?? "GET",
        url: logUrl(request.url),
        type: String(params.type ?? "Other"),
        ...(request.headers ? { headers: logHeaders(request.headers) } : {}),
        ...(request.postData ? { post: logBody(request.postData).slice(0, 20_000) } : {}),
      });
      if (requests.size > LOG_LIMIT) {
        noteDrop(requests);
        requests.delete(requests.keys().next().value);
      }
      break;
    }
    case "Network.responseReceived": {
      const entry = requests.get(String(params.requestId));
      const response = params.response ?? {};
      if (entry !== undefined) {
        entry.seq = ++sequence;
        entry.status = response.status;
        entry.mime = response.mimeType;
        if (response.headers) entry.responseHeaders = logHeaders(response.headers);
      }
      break;
    }
    case "Network.loadingFinished": {
      const entry = requests.get(String(params.requestId));
      if (entry !== undefined) {
        entry.seq = ++sequence;
        entry.size = Number(params.encodedDataLength ?? 0);
      }
      break;
    }
    case "Network.loadingFailed": {
      const entry = requests.get(String(params.requestId));
      if (entry !== undefined) {
        entry.seq = ++sequence;
        entry.error = String(params.errorText ?? "failed");
      }
      break;
    }
  }
}

function logPage(tabId, params) {
  const requests = networkLog.get(tabId);
  const query = params.query?.trim().toLowerCase() ?? "";
  const limit = Math.min(Math.max(params.limit ?? 50, 1), LOG_LIMIT);
  const kind = params.kind ?? "console";
  const network = kind === "network";
  const collection = network ? requests : consoleLog.get(tabId);
  const all = [...collection.values()]
    .filter(
      (e) =>
        (params.since === undefined || e.seq > params.since) &&
        (!params.errors_only ||
          (network ? e.error || e.status >= 400 : ["error", "exception"].includes(e.level))) &&
        (!params.resource_type || e.type === params.resource_type) &&
        (network ? [e.method, e.url, e.status, e.type] : [e.level, e.text])
          .join(" ")
          .toLowerCase()
          .includes(query),
    )
    .sort((a, b) => a.seq - b.seq);
  const page = params.since === undefined ? all.slice(-limit) : all.slice(0, limit);
  const entries = page.map(({ headers, post, responseHeaders, ...safe }) => safe);
  if (params.clear) {
    if (network) {
      for (const entry of page) requests.delete(entry.id);
    } else {
      const returned = new Set(page);
      consoleLog.set(
        tabId,
        collection.filter((entry) => !returned.has(entry)),
      );
      dropped.set(consoleLog.get(tabId), dropped.get(collection) ?? 0);
    }
  }
  return {
    kind,
    total: all.length,
    dropped: dropped.get(collection) ?? 0,
    entries,
    cursor: page.at(-1)?.seq ?? sequence,
    more: params.since !== undefined && page.length < all.length,
  };
}

export { LOG_LIMIT, consoleLog, networkLog, recordEvent, logBody, logPage };
