# What building the WebAssembly module needs, for bin/build-wasm.sh. A deploy runs that with --check before it
# builds anything.
# Nothing but the Rust standard library for the `wasm32-unknown-unknown` target: no wasm-bindgen,
# no wasm-pack, no wasm-opt (see crates/turlink-wasm). Compatible with bash 3.2.
WASM_TARGET=wasm32-unknown-unknown

# Whether the Rust compiler on PATH has the standard library for the WebAssembly target. Asking the
# compiler where it keeps that library works the same with rustup and without it.
wasm_target_installed() {
	local libdir
	libdir=$(rustc --print target-libdir --target "$WASM_TARGET" 2>/dev/null) || return 1
	ls "$libdir"/libstd-*.rlib >/dev/null 2>&1
}

# Stops with what to do when the target is missing. A deploy calls this before it builds anything, so
# a machine that cannot build the module is refused in a second, not after minutes of release build.
require_wasm_target() {
	if ! command -v rustc >/dev/null 2>&1; then
		echo "refusing: rustc is not installed here, so the WebAssembly module cannot be built." >&2
		return 1
	fi
	if ! wasm_target_installed; then
		echo "refusing: the Rust target $WASM_TARGET is not installed, so the WebAssembly module cannot be built." >&2
		echo "Install it once, then run this again:  rustup target add $WASM_TARGET" >&2
		return 1
	fi
}
