# YardShift Plan (T0–T9)

Approved cross-platform Tauri 2 + Vite/TypeScript + Rust workspace phases:

- **T0 — Scaffold & Tooling**: Initialize repository (`main`), workspace `Cargo.toml`, Vite/TypeScript/Vitest config, Tauri 2 config, updater placeholder, icons, and `.gitignore`.
- **T1 — `yardshift-core`**: Core fleet/shift domain model, validation, persistence helpers, and unit tests.
- **T2 — `yardshift-sync`**: Peer sync protocol, QR pairing payloads, conflict handling, and unit tests.
- **T3 — Tauri Backend (`src-tauri`)**: Commands, state management, desktop updater verification, and Android/desktop wiring.
- **T4 — Frontend Shell & UI**: Main workspace layout, responsive desktop/mobile views, theme, and IPC client.
- **T5 — QR Pairing & Sync Flow**: Camera/QR scan (`jsqr`) and generation (`qrcode-generator`) UI connected to `yardshift-sync`.
- **T6 — Updates & Diagnostics**: Desktop signed updater UI, feed verification, and diagnostic views.
- **T7 — Packaging & CI**: GitHub Actions build/release workflows, signing, and feed publishing.
- **T8 — Verification**: Cross-platform build checks, Rust/TS unit tests, and security/secret audit.
- **T9 — Release**: Tag, signed artifacts, feed update, and documentation.
