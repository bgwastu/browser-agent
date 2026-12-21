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

For Docker, run `docker compose up --build -d` with the generated keys. For remote access set `ORIGIN` to the external HTTPS origin without a trailing slash. Preserve the Host header, upgrade WebSockets on `/ext` and disable buffering for `/api/events`. Keep the internal port private.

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

Use refs from a read to fill or click. Reads prefer the visible dialog or main region. Use `scope: "all"` for the whole page. A read returns all of what it covers: set `max_chars` to take part of it and `offset` to continue. `text: true` reads the words as plain text with links as `[words](address)` and no refs, which is shorter for reading a page than for acting on it. `eval` returns its value and nothing about the page. Wait for text, a CSS selector or a URL substring. A failed step stops the batch. Check the tab before retrying because earlier changes persist. Close only your own task tabs. Ownership lasts for the browser session.

Chrome blocks control of a tab that holds another extension's frame, such as a password manager or autofill menu. When one blocks an agent's call, Browser Agent removes it. A click or key press cut off this way is reported as possibly done rather than repeated. If an extension keeps getting in the way, disable it in the agent's profile.

Network logs omit query strings, most headers and non-JSON bodies. JSON redaction is best effort. Page content, console output and logs can still contain private data.

## Development

The popup, console and `status` show the commit the extension was built from. Run `make test`. To test the unpacked extension with disposable profiles, run `make extension`, set `CHROMIUM` to the Chrome for Testing executable and run `cargo test --locked --test browser -- --ignored --nocapture`. Reload the extension after rebuilding.
