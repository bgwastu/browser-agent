.PHONY: extension test
extension:
	cargo build --locked -p protocol --release --target wasm32-unknown-unknown
	mkdir -p extension/dist
	cp -R extension/browser/. extension/dist/
	cp LICENSE extension/dist/
	wasm-bindgen --target web --no-typescript --out-dir extension/dist target/wasm32-unknown-unknown/release/protocol.wasm
test:
	cargo test --workspace --locked

.PHONY: icons
icons:
	@for size in 16 32 48 128; do \
		rsvg-convert -w $$size -h $$size docs/brand/browser-agent.svg -o extension/browser/icons/icon-$$size.png || exit 1; \
	done
