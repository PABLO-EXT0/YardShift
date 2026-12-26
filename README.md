# YardShift

YardShift is an open-source, cross-platform shift and dispatch planner built with **Tauri 2**, **Rust**, and **TypeScript/Vite**. It targets Linux, Windows, and Android from a single workspace.

## Design principles

- **Empty-first**: YardShift ships with no bundled customer, fleet, employee, or schedule data. You start from an empty workspace and add only your own configuration and records.
- **Configurable dispatch rules**: Define shifts, roles, yard locations, and scheduling rules to fit your own workflow rather than hard-coding any single operation.
- **Desktop ↔ phone encrypted peer sync**: Pair a desktop instance and a mobile device directly via QR code (`qrcode-generator` / `jsqr`) to synchronize state over an encrypted peer protocol (`yardshift-sync`) without relying on a central cloud server.
- **Signed releases & gated publishing**: Desktop AppImage/NSIS and Android APK releases are signed in a protected GitHub `release` environment requiring manual approval, with a pinned Android certificate and minisign updater signatures. See [docs/RELEASE.md](docs/RELEASE.md).

## Workspace layout

| Path | Description |
| --- | --- |
| `crates/yardshift-core` | Core domain model, validation, persistence helpers, and unit tests |
| `crates/yardshift-sync` | Peer sync protocol, QR pairing payloads, conflict handling, and unit tests |
| `src-tauri` | Tauri 2 desktop & Android backend |
| `src` | Frontend UI and IPC client (TypeScript + Vite) |
| `.github/workflows` | CI (`ci.yml`) and gated release (`release.yml`) workflows |
| `.github/scripts` | Release collection, signing verification, feed generation, and push scripts |

## Prerequisites

- **Node.js** 22+ and `npm`
- **Rust** stable toolchain (`cargo`, `rustfmt`, `clippy`)
- **Linux system packages** (for Tauri builds): `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `libssl-dev`, `pkg-config`, `libgtk-3-dev`, `libxdo-dev`, `libfuse2`
- **Android** (optional): JDK 17, Android SDK `platforms;android-36`, `build-tools;36.0.0`, NDK `27.2.12479018`, and Rust target `aarch64-linux-android`

## Build and test

```sh
# Install frontend dependencies
npm ci

# Run frontend tests and build
npm test
npm run build

# Format, lint, and test Rust workspace
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Test release scripts locally (uses a throwaway key, publishes nothing)
.github/scripts/test-release-scripts.sh
```

To build platform packages:

```sh
# Linux (.deb and .AppImage)
npx tauri build --ci --bundles deb,appimage

# Windows (NSIS installer)
npx tauri build --ci --bundles nsis

# Android (aarch64 APK)
npx tauri android init --ci   # first time only, if src-tauri/gen/android is missing
npx tauri android build --ci --apk --target aarch64
```

## License

Licensed under **GPL-3.0-only**. See [LICENSE](LICENSE).
