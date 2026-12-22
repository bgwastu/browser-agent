<img src="extension/icon.svg" width="68" alt="Browser Agent logo">

# Browser Agent

[![AI Assisted](https://www.aihonestybadge.com/badges/ai-assisted-small.svg)](https://www.aihonestybadge.com/ai-assisted-badge)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Give an MCP client access to your Chrome or Brave tabs. Pair browsers, target windows and follow live activity from a private console. Built with Rust and WebAssembly.

## Quickstart

Install stable Rust and Make, then run from the repository root.

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
make extension
(umask 077 && set -C && cargo run --locked -- keys > .env)
set -a; . ./.env; set +a
cargo run --locked
```

1. Open [the console](http://127.0.0.1:3000) and sign in with `ADMIN_KEY` from `.env`.
2. Enable Developer mode on the Extensions page. Load `extension/dist` or the unzipped [latest extension](https://github.com/bgwastu/browser-agent/releases/latest/download/browser-agent-extension.zip).
3. Choose **Pair this browser**, check the server address and confirm in the extension. For a different profile, choose **Pair with a code**.
4. Choose **Connect agent** and replace the placeholder in your client's configuration with `MCP_KEY`.

**Only connect trusted agents.** They can read and change signed-in pages, run scripts in them, upload any file on your computer by path, and every confirmation dialog they trigger is accepted. Use a dedicated browser profile and keep your keys private.

For Docker, run `docker compose up --build -d` with the generated keys. If another service uses port 3000, set `BROWSER_AGENT_PORT=3001` in `.env` and open `http://127.0.0.1:3001`. The container still listens on port 3000. For remote access set `ORIGIN` to the external HTTPS origin without a trailing slash. Preserve the Host header, upgrade WebSockets on `/ext` and disable buffering for `/api/events`. Keep the internal port private.

## Browser automation

Use the v2 server and extension together. Reload the existing unpacked extension in place and refresh the MCP tool list. Give each client its own `X-Agent-Id`. Clients sharing a label share tab names and ownership. Labels prevent accidental conflicts between trusted clients. Anyone with the MCP key can choose a label and access unowned tabs.

- `status` lists device IDs and connection state. Pass `device_id` when multiple browsers are paired.
- `tabs` finds available tabs by query, group or window.
- `execute` runs 1–12 ordered steps on one tab and returns the final result. Start with a URL to open a tab. Reuse its `tab_id` or a name for later calls.

```json
{
  "name": "orders",
  "steps": [
    {"action": "navigate", "url": "https://example.org"},
    {"action": "wait", "selector": "h1"},
    {"action": "read", "query": "Example"}
  ]
}
```

Use refs from a read to fill or click. A read prefers the visible dialog or main region. Use `text: true` for plain text without refs. Use `scope: "all"` for the whole page. Reads return the matching outline up to the transport budget. The server and extension allow 32 MiB per serialized reply, including JSON and metadata. Set `max_chars` for smaller pages. When a response includes a continuation, repeat the same read with the returned `offset`. Offsets count UTF-16 units. An emoji may consume two units even when `max_chars` is 1. A changing page can shift subsequent offsets.

Wait for text, a CSS selector or a URL substring. Each call has 90 seconds including time in the server and browser queues. A failed step stops the batch. Check the tab before retrying because earlier changes persist. Action summaries can be truncated independently of reads. Use a new read for the current page.

## Control and diagnostics

- **Stop** on the page interrupts work on that tab. **Resume** permits new calls. **Pause all** in the extension pauses the browser. Commands already sent to a page can still take effect.
- **Pause feed** freezes the console display while browser work continues. The console shows in-flight and queued calls for each browser. Activity lists server queue time, browser round-trip time including the tab queue, and reply size.
- `tabs` marks tabs owned by this agent and user tabs. Close only your own task tabs. Ownership lasts for the browser session. Names are shared by clients with the same agent label. After navigation, read the new page before using its controls.
- An upload step can use local paths or a mix of URLs and inline data. Use separate steps for local paths and other sources.
- For `logs`, `clear: true` removes only the returned entries after filtering and pagination. Stopping recording discards the recording.

Chrome blocks control of a tab that holds another extension's frame, such as a password manager or autofill menu. When one blocks an agent's call, Browser Agent removes it. A click or key press cut off this way is reported as possibly done rather than repeated. If an extension keeps getting in the way, disable it in the agent's profile.

Network logs omit query strings, most headers and non-JSON bodies. JSON redaction is best effort. Page content, console output and logs can still contain private data.

## Development

The popup, console and `status` show the commit the extension was built from. Run `make test` with Node.js 22 or newer for the JavaScript checks and Rust tests. To test the unpacked extension with disposable profiles, run `make extension`, set `CHROMIUM` to the Chrome for Testing executable and run `cargo test --locked --test browser -- --ignored --nocapture --test-threads=1`. Reload the extension after rebuilding.
