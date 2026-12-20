# Verification — 2026-12-09

Product: **p-manage — Pinoy Management Office Board**. **Developed by: PNSLAI Dev Team**.

- Strict TypeScript check and Vite production build: passed.
- Frontend domain tests: 4 passed, 0 failed.
- Upstream Rust library suite: 62 passed, 0 failed.
- Upstream source integrity at 0.1.0: all 13 Rust source files matched the supplied archive copy. Version 0.2.0 deliberately extends store.rs/transfer.rs for atomic conditional AI commits.
- Windows x64 release executable and NSIS installer: built successfully. Final native runtime regression: **20 checks passed, 0 JavaScript errors**. Actual native Open/Save dialogs, selected-file grants, rejected unselected paths, import roundtrip/rollback, daily/pre-import backups and process restart persistence all passed.
- Independent read-only review: six concrete integration/draft issues corrected; follow-up review reported no remaining blocking findings in those changes. Runtime checks remain separate evidence.

The review fixes cover Windows HTML5 drag-and-drop, Backlog-only restrictions, board-lane ordering, draft preservation across view changes and pinning, completing tasks with unsaved text, and invalidating drafts after imports.

Native tests use `P_MANAGE_DATA_DIR` and an isolated WebView2 profile under `artifacts/`. Before any fixture writes, the smoke test asserts the backend data directory. Windows KnownFolder APIs did not honor the initial APPDATA test override. The initial fixture contained exactly one `PNSLAI Office Operations` / `OPS` project and no tasks; it was verified with read-only SQLite queries and moved to `artifacts/initial-qa-data`. No existing office records were present or changed.

## Reproduce

```powershell
npm ci
npm test
npm run build
.\Build-Windows.ps1
node tests/native-smoke.mjs
```

Native smoke checks exercise the actual release WebView and Rust/SQLite backend through CDP. JSON evidence and screenshots are saved in a timestamped `artifacts/native-*` directory. Native file pickers are discovered with Windows UI Automation and operated through their Win32 edit/button handles. WM_CHAR input is used because this machine exposes their controls as generic panes without the usual UI Automation patterns. The app is not installed system-wide by these tests.

The Windows drag-and-drop setting follows the [Tauri configuration reference](https://v2.tauri.app/reference/config/#dragdropenabled). Rust IPC follows the [Tauri command guide](https://v2.tauri.app/develop/calling-rust/).

## Known differences and limits

- This is a Windows adaptation with a new interface. macOS Liquid Glass, SF Symbols, dock controls and touchpad space-switch gestures are not ported.
- Notes are editable plain text/Markdown source; rich Markdown rendering is not implemented.
- Task edits use an explicit Save action. Unsaved drafts survive interface navigation during the current process, and are discarded when the process exits.
- Task pins are supported. Pinning modules or cycles and command execution from the search palette are not exposed in this interface.
- The retained upstream CLI/MCP can be built separately, but is not installed on PATH by this installer.
- No signing certificate was supplied. Installer and executable are unsigned.

## Final artifact evidence

- Native run: `artifacts/native-1796782398521/result.json` (20/20).
- Screenshots: same directory, `board.png`, `home.png`, `task-history.png`, `settings-dark.png`.
- Executable: src-tauri\target\release\p-manage.exe (9771008 bytes).
- Installer: src-tauri\target\release\bundle\nsis\p-manage_0.1.0_x64-setup.exe (2553209 bytes).
- Windows executable metadata confirms Product `p-manage`, Company `PNSLAI Dev Team`. Authenticode reports `NotSigned`.
- New default app data directory is absent after QA: all final fixtures are isolated in artifacts.


## 0.2.0 AI integration ? 2026-12-09

- Strict TypeScript/Vite production build: passed; frontend JavaScript 68.24 kB (19.83 kB gzip).
- Core Rust suite after conditional-merge extension: **62 passed**.
- AI Rust suite: **12 passed**, covering DPAPI persistence/corruption, authentication headers, both provider generation wire formats, response bounds, redirect refusal, unknown actions, cross-project refusal, one-time atomic apply, apply-time history timestamps, stale proposals and a separate database writer.
- Frontend domain suite: **4 passed**.
- Isolated AI UI scenarios: **9 passed**, using an injected test transport; `artifacts/ai-ui-1796784231693/result.json`.
- Final release board regression: **20 passed**, 0 JavaScript errors; `artifacts/native-1796784814029/result.json`.
- Final release AI settings/setup: **14 passed**, 0 JavaScript errors; `artifacts/ai-native-1796784849881/result.json`.
- npm production dependency audit: **0 vulnerabilities reported**.
- Native credential tests used synthetic keys; real account access and generation are not verified without the user's keys. Use Settings ? AI connections ? Test connection.
- Installer is unsigned. No production keys, account login files or live provider quota were used by automated tests. Workspace data and credentials stay outside the source package.
- The original extracted OpenBoard source/archive remain untouched. Two vendored core source files are intentionally extended for conditional atomic AI commits; the other 11 Rust source files match the original archive.

The old 0.1.0 executable/setup were preserved under `artifacts/v0.1.0/`. Version 0.2.0 adds no database schema migration and keeps the same application identifier/data path. See AI.md for setup, provider data scope and external agent integration instructions.
