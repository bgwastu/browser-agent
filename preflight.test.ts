import { describe, expect, it } from "bun:test";
import { preflightWebSocket } from "./extension/src/preflight.js";
import { startServer } from "./server/src/server.js";

describe("preflightWebSocket", () => {
  it("allows connecting to a browser-agent server returning 426", async () => {
    const { server } = startServer({ port: 0, secret: "test-secret" });
    try {
      const result = await preflightWebSocket(`ws://127.0.0.1:${server.port}/ext/test-secret`);
      expect(result).toEqual({ ok: true });
    } finally {
      await server.stop(true);
    }
  });

  it("blocks 401 Basic Auth challenges before opening a WebSocket", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="automata"' },
        });
      },
    });
    try {
      const result = await preflightWebSocket(`ws://127.0.0.1:${server.port}/browser-agent/ext/secret`);
      expect(result).toEqual({
        ok: false,
        reason: "auth",
        status: 401,
        error: "Server requires HTTP authentication (401); cannot connect WebSocket from extension.",
      });
    } finally {
      await server.stop(true);
    }
  });

  it("blocks 407 proxy auth challenges", async () => {
    const mockFetch = (async () => new Response("Proxy Auth Required", { status: 407 })) as unknown as typeof fetch;
    const result = await preflightWebSocket("wss://example.com/ext/secret", mockFetch);
    expect(result).toEqual({
      ok: false,
      reason: "auth",
      status: 407,
      error: "Server requires HTTP authentication (407); cannot connect WebSocket from extension.",
    });
  });

  it("blocks responses carrying a www-authenticate header regardless of status", async () => {
    const mockFetch = (async () =>
      new Response("Auth", {
        status: 200,
        headers: { "www-authenticate": 'Bearer realm="test"' },
      })) as unknown as typeof fetch;
    const result = await preflightWebSocket("wss://example.com/ext/secret", mockFetch);
    expect(result).toEqual({
      ok: false,
      reason: "auth",
      status: 200,
      error: "Server requires HTTP authentication (200); cannot connect WebSocket from extension.",
    });
  });

  it("rejects embedded credentials in the server URL", async () => {
    let called = false;
    const mockFetch = (async () => {
      called = true;
      return new Response("ok");
    }) as unknown as typeof fetch;
    const result = await preflightWebSocket("wss://user:pass@example.com/ext/secret", mockFetch);
    expect(called).toBe(false);
    expect(result).toEqual({
      ok: false,
      reason: "auth",
      status: 401,
      error: "Server URL must not include embedded credentials.",
    });
  });

  it("rejects invalid URLs and unsupported protocols", async () => {
    expect(await preflightWebSocket("not a url")).toEqual({
      ok: false,
      reason: "invalid",
      error: "Invalid server URL.",
    });
    expect(await preflightWebSocket("https://example.com/ext")).toEqual({
      ok: false,
      reason: "invalid",
      error: "Unsupported server protocol: https:",
    });
  });

  it("returns network error when fetch throws", async () => {
    const mockFetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const result = await preflightWebSocket("wss://example.com/ext/secret", mockFetch);
    expect(result).toEqual({
      ok: false,
      reason: "network",
      error: "Could not reach server; retrying.",
    });
  });
});
