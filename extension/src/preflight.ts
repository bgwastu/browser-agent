export type PreflightResult =
  | { ok: true }
  | { ok: false; reason: "auth"; status: number; error: string }
  | { ok: false; reason: "network"; error: string }
  | { ok: false; reason: "invalid"; error: string };

const PREFLIGHT_TIMEOUT_MS = 10_000;

/**
 * Checks the server over HTTP(S) before opening a WebSocket from the service worker.
 *
 * Chromium's WebSocketAuthenticationHandler crashes on a 401/407 auth challenge when
 * the WebSocket is opened from an MV3 service worker (no WebContents to host a prompt).
 */
export async function preflightWebSocket(wsUrl: string, fetchImpl: typeof fetch = fetch): Promise<PreflightResult> {
  let parsed: URL;
  try {
    parsed = new URL(wsUrl);
  } catch {
    return { ok: false, reason: "invalid", error: "Invalid server URL." };
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return { ok: false, reason: "invalid", error: `Unsupported server protocol: ${parsed.protocol}` };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "auth", status: 401, error: "Server URL must not include embedded credentials." };
  }

  parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";

  try {
    const response = await fetchImpl(parsed.toString(), {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);

    if (
      response.status === 401 ||
      response.status === 407 ||
      response.headers.has("www-authenticate") ||
      response.headers.has("proxy-authenticate")
    ) {
      return {
        ok: false,
        reason: "auth",
        status: response.status,
        error: `Server requires HTTP authentication (${response.status}); cannot connect WebSocket from extension.`,
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "network", error: "Could not reach server; retrying." };
  }
}
