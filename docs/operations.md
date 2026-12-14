# Running Browser Agent

The Rust service embeds the console. The extension runs a local WebAssembly build of the same protocol crate. JavaScript adapters call Chromium APIs and inspect the DOM. The page, overlay and debugger adapters derive from the earlier MIT Browser Agent and [upstream project](https://github.com/qwadrox/bb-plugin-desktop-browser-agent). Copyright notices remain in LICENSE.

## Configuration

| Setting | Purpose |
| --- | --- |
| ADMIN_KEY | Console login. Use the generated 256-bit key. |
| ALLOW_SHARED_KEY | Defaults to false. Set to true to allow identical admin and MCP keys of at least 20 printable ASCII characters without spaces. Every MCP client then has admin access. |
| MCP_KEY | Bearer credential for POST /mcp. Trusted clients share access to all devices. |
| BIND | Listen address, default 127.0.0.1:3000 |
| ORIGIN | Exact external origin without a trailing slash. Use HTTPS except on loopback. |
| DEVICE_FILE | Writable path for labels and device credential hashes, default devices.json |

Keep .env private. Generate it only once. To rotate admin or client access replace the relevant value and restart. Revoke extension credentials in the console. Extension storage holds the paired device credential. Clearing local extension storage alone leaves the server registration intact.

For containers, generate .env as in the quickstart and run `docker compose up --build -d`. Keep the published port on loopback. For remote operation configure a trusted TLS reverse proxy that preserves the external Host header, upgrades /ext, and disables buffering for /api/events. Set ORIGIN accordingly. Do not expose the internal HTTP port. Run a single service instance per device file. Monitor GET /healthz for liveness. Check the console for device readiness.

The old Bun path-secret URLs are incompatible with this release. Stage separately, use fresh keys, install the new extension, pair each profile and update client URLs and authorization headers. Keep the prior image and extension available for rollback. The old extension's connection and permissions are not imported.

## Using the tools

Call browser_tabs at task start. With multiple devices, copy the device ID from the console and supply device_id on each tool. Pass window_id to browser_navigate for new tabs in a normal window. Read a popup by tab_id. Private windows and internal pages are excluded. Close only task-created tabs whose ownership is clear. Group names and X-Agent-Id are labels.

Use browser_read with scope, interactive or query for smaller responses. browser_click, browser_key, browser_fill, browser_eval and browser_upload return page changes. browser_screenshot supports a ref crop, quality and max_edge. browser_logs starts recording on first use. Poll console and network separately with since, then set recording to stop. The last 500 entries per kind are held in the worker and older records can be lost. Request details and page output may contain secrets.

Pause blocks new work. Disconnect closes the socket. Neither reverses completed actions or guarantees cancellation of an in-flight browser command. Check the page before repeating an interrupted action. Use a separate operator profile. The extension's origin filter is a convenience guard and cannot isolate a hostile agent. A trusted agent can execute scripts and interact with logged-in sites. Main-world scripts, path/URL uploads and automatic confirmations require explicit opt-in. Extension credentials are scoped to a device. The operator console has administrative control.

Activity is volatile. It shows up to 500 events from the last 15 minutes. Agent aliases are hashed per server run. The feed excludes raw page data, arguments and errors. Disconnecting and reconnecting keeps the device registration. To diagnose missing windows compare the popup's local IDs with browser_tabs in the same device. Check the selected profile and whether the page is restricted, discarded, frozen or stopped.

## Development

Run `cargo test --workspace --locked` and `cargo clippy --workspace --all-targets --locked -- -D warnings`. After `make extension`, set CHROMIUM to a Chrome for Testing executable and run `cargo test --locked --test browser -- --ignored --nocapture`. The test uses disposable profiles. Reload the unpacked extension after rebuilding.

## Publishing

Pushes to main run the Rust and browser checks, render the extension icons from the SVG with librsvg, and smoke-test native Linux images for AMD64 and ARM64. The publish job creates a GitHub release containing the unpacked extension ZIP and a multi-platform container at `ghcr.io/bgwastu/browser-agent` tagged with the commit SHA and `latest`. Use `make icons` after changing the SVG locally.

The console checks for the extension in the current browser profile independently of the device list. Choose **Pair this browser**, verify the server address in the extension and confirm within two minutes. The extension requests a one-time code only after confirmation. Use **Pair with a code** to connect another profile.

If detection fails, enable the extension on the console site and reload the page. For an unpacked extension update, replace the files in its existing folder, reload Browser Agent on the Extensions page and refresh the console. This keeps the existing registration.
