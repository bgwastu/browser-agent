# The commit a build came from, marked -dirty when it has uncommitted changes.
COMMIT := $(shell git describe --always --dirty --abbrev=7 --exclude='*' 2>/dev/null || echo unknown)

.PHONY: extension test
extension:
	cargo build --locked -p protocol --release --target wasm32-unknown-unknown
	set -eu; stage=$$(mktemp -d extension/.dist.XXXXXX); \
	trap 'rm -rf "$$stage"' EXIT; \
	cp -R extension/browser/. "$$stage/"; \
	sed 's/"version": "\([^"]*\)",/"version": "\1", "version_name": "$(COMMIT)",/' extension/browser/manifest.json > "$$stage/manifest.json"; \
	cp LICENSE "$$stage/"; \
	wasm-bindgen --target web --no-typescript --out-dir "$$stage" target/wasm32-unknown-unknown/release/protocol.wasm; \
	rm -rf extension/dist; mv "$$stage" extension/dist
test: test-js
	cargo test --workspace --locked

.PHONY: test-js
test-js:
	find extension/browser web -name '*.js' -exec sh -ec 'for file do node --input-type=module --check < "$$file"; done' sh {} +
	node --test tests/*.test.mjs

.PHONY: icons
icons:
	@for size in 16 32 48 128; do \
		rsvg-convert -w $$size -h $$size extension/icon.svg -o extension/browser/icons/icon-$$size.png || exit 1; \
	done
