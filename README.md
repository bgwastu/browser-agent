<img src="docs/brand/browser-agent.svg" width="68" alt="Browser Agent logo">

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

**Only connect trusted agents.** They can read and change signed-in pages. Use a dedicated browser profile and keep your keys private.

[Console preview](docs/console.png)   [Operations and testing](docs/operations.md)   [MIT license](LICENSE)
