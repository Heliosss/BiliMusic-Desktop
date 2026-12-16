# plugin-platform-codec

Pure Rust UTF-8 and standard Base64 primitives for the BiliMusic plugin
platform (tracked in #207). With default features the crate has no
dependencies, no build script, no FFI and no runtime state, so `cargo test`
runs without Node, npm, Tauri, rquickjs, bindgen or libclang. Optional
`specta` / `specta-export` features generate the TypeScript type fragment and
are never enabled by the runtime path.

## Behavior

- `text::encode` / `text::encode_into` mirror the `TextEncoder` polyfill in
  `packages/plugin-platform/src/platform.ts（生成 platform.js）`: inputs are UTF-16 code units,
  unpaired surrogates become U+FFFD, `encode_into` returns `{ read, written }`
  in UTF-16 units / bytes, never splits a scalar, and leaves the destination
  tail untouched.
- `text::decode` / `text::decode_for_label` mirror `TextDecoder` in the same
  file: only UTF-8 labels are accepted, `stream: true` is rejected, malformed
  sequences follow the polyfill's per-byte replacement scan, `fatal` throws
  `TypeError`, and a leading U+FEFF is stripped unless `ignore_bom` is set.
- `base64::encode` / `base64::encode_into` emit padded RFC 4648 standard
  Base64 (the format `encodeBytes` in `packages/plugin-sdk` produces).
  `base64::decode` is strict: length multiple of four, alphabet-only characters,
  padding only in the final one or two positions, and zero pad bits.
- Errors expose stable `CodecError::kind()` strings shared with the conformance
  fixture. `js_error_name()` returns the Web API class (`TypeError` /
  `RangeError`); `sdk_error_code()` returns `invalid_argument` for Base64
  failures.
- Budgets are explicit: `text::encode_bounded`, `text::decode_bounded`,
  `base64::encode_bounded`, `base64::decode_bounded`, `text::decoded_max_units`
  and `base64::decoded_max_len` let the host check allocation ceilings before
  allocating. `encode_into` variants write into caller-owned buffers.

## Shared conformance fixture

`packages/plugin-platform/fixtures/codec-conformance.json` (version 1, 75
cases) is the single cross-language sample set. It stores strings as UTF-16
code unit arrays, includes error kinds, and covers offset views. Tests read it
with `include_str!`, so Rust tests do not shell out to Node. The JavaScript
package tests apply the same cases to `platform.js`.

## TypeScript contract (Specta)

`CodecErrorKind`, `CodecError`, `Base64Error`, `EncodeInto` and
`TextDecodeOptions` derive `specta::Type` behind the optional `specta` feature.
The `specta-export` feature adds the deterministic `export-codec-types`
binary, which renders declarations-only TypeScript with a
`// @generated ... // scope: globals` header and no runtime values:

```sh
cargo run --manifest-path crates/plugin-platform-codec/Cargo.toml \
  --features specta-export --bin export-codec-types -- \
  --out packages/plugin-platform/src/generated/rust-globals.ts

cargo run --manifest-path crates/plugin-platform-codec/Cargo.toml \
  --features specta-export --bin export-codec-types -- \
  --check packages/plugin-platform/src/generated/rust-globals.ts
```

`--check` exits non-zero when the committed fragment is stale (the drift gate
for the plugin-platform build chain); without arguments the fragment goes to
stdout. The exporter sorts registrations deterministically, so repeated runs
are byte-identical, and normalizes LF lines with no trailing whitespace and a
single final newline so `git diff --check` and `--check` stay clean. Exported type names are prefixed (`Codec*`) to avoid
clashing with ES2023 globals. `usize` counters are exported as TS `number`
through `#[specta(type = u32)]`; hosts must reject values above `u32::MAX`
at the bridge boundary. Specta can record function metadata with
`collect_functions!`, but callable bindings still require the bridge's command
export; this crate exports types only. Optional build-time dependencies
(`specta`, `specta-typescript`, `specta-serde`, `serde`) are pinned and
compiled only for `specta-export`; default builds and path dependencies stay
dependency-free.

## Verification

```sh
cargo test --manifest-path crates/plugin-platform-codec/Cargo.toml
cargo fmt --manifest-path crates/plugin-platform-codec/Cargo.toml --check
cargo clippy --manifest-path crates/plugin-platform-codec/Cargo.toml --all-targets -- -D warnings
cargo clippy --manifest-path crates/plugin-platform-codec/Cargo.toml \
  --features specta-export --all-targets -- -D warnings
```

## Landing and build impact

The crate intentionally lives outside a root Cargo workspace. The first change
leaves it standalone, so `src-tauri/Cargo.lock`, the OHOS generated build
directory and every target build are untouched. Wiring into the host uses a
`path` dependency in `src-tauri/Cargo.toml` in the follow-up dual-package PR,
with `src-tauri/Cargo.lock` and the OHOS lock/build path reviewed together with
licpp. With default features the crate has zero dependencies, so it adds no
rquickjs/bindgen feature unification; each target still needs a normal
`cargo build`/`cargo test` pass. The TypeScript exporter is a separate
build-time feature, not a runtime dependency.
