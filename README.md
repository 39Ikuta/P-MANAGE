# p-manage

**Pinoy Management Office Board**

**Developed by: PNSLAI Dev Team**

p-manage is a fork of OpenBoard rebuilt for Windows with Tauri v2, Rust, SQLite, and a TypeScript interface. Manage projects on your PC or collaborate over a local network. No account or dedicated server is required.

Version **0.4.9** brings [People and Triage into Project Spaces](docs/TRIAGE.md#project-space-navigation). Open Overview to see the team and current queue together. Use the menu beside the project name to change sections even with the sidebar hidden. Upgrade both PCs. This build backs up the existing desktop database before migrating it to schema 11.

Version **0.4.8** adds [department triage](docs/TRIAGE.md) to local and shared projects. Route work to CorPlan, Compliance or Finance, track reviews and find closed evidence references. Update both PCs. The host makes a pre-upgrade copy of the existing desktop database. Older builds cannot open the upgraded database.

Version **0.4.7** adds [offline conversations, linked files, a Gantt timeline and a project dashboard](docs/TOGETHER.md#chat-and-file-transfers). Update both PCs. Select the chat bubble at the bottom right to open live chat or read saved conversations offline. A guest keeps the content already synced to their PC after removal. See the [feature specification and verification plan](docs/TOGETHER-0.4.7-SPEC.md).

Version **0.4.4** gives shared projects the same expandable sidebar sections as personal projects, with live counts and host-only archive access. See [shared project navigation](docs/TOGETHER.md#shared-project-sidebar).

Version **0.4.3** supports collaboration between Wi-Fi and Ethernet on reachable private subnets. For different subnets, use **Copy invite** on the host and **Collaborate → Join nearby → Private invite** on the guest. Send the password separately. Both people can switch projects while connected. Wi-Fi and Ethernet connections are detected automatically. The connection picker shows your Wi-Fi name when available. Expand **Connection details** for the local address and Windows profile. On a Windows Public connection, confirm trust for this session only when you know the network. See [p-manage Together](docs/TOGETHER.md).

Version **0.4.0** introduced required session names, live online status, workspace notes, work item creators, recent activity, a collapsible sidebar and confirmed project deletion with recovery backups. Joined projects appear on Home and in the sidebar with a **Shared** badge until access ends. Read the [workspace and recovery guide](docs/TOGETHER.md) before upgrading.

Version **0.3.0** introduced **[p-manage Together](docs/TOGETHER.md)**. Choose **Collaborate** to share one project with one coworker on the same local network. The host approves access and keeps the saved work. Install the same desktop version on both PCs.

Version **0.2.0** introduced **Gemini and OpenAI/Codex API connections** and an AI board assistant. Open **Settings → AI connections** to save a key, select a model and test it. Open **AI assistant** for summaries and reviewed task actions. Keys use Windows-user encryption and stay out of workspace exports. See the [AI setup and integration guide](docs/AI.md).

## Run on Windows

Use the NSIS setup in `src-tauri/target/release/bundle/nsis/` after building, or double-click `Start-p-manage.cmd` to launch the built executable. The installer is unsigned. It installs for the current Windows user.

## Build from source

Prerequisites: Node.js, Rust stable with the MSVC target, Microsoft C++ Build Tools, Windows SDK, and WebView2. See [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```powershell
npm ci
.\Build-Windows.ps1          # build EXE and Windows installer
.\Build-Windows.ps1 -Dev     # run the native development app
.\Build-Windows.ps1 -Test    # frontend and Rust tests
```

The helper detects the Rust toolchain already provisioned on Quarter Master's machine if cargo is absent from PATH. Other Windows developers can install Rust normally.

## Use

Create a project from Home. Work items support Kanban drag-and-drop, a list view, priority, due date, type, labels, modules, cycles, notes and change history. Select a card to edit it, then **Save changes**. Archive keeps history; Restore returns an item to the board. Project settings support a custom key, emoji, color, project JSON export, and archiving. Archived projects can be restored from Settings.

Search all project tasks with **Ctrl K**, create work with **Ctrl N**, return Home with **Ctrl 0**, export with **Ctrl Shift E**, and close a panel with **Esc**. Settings includes light/dark/system appearance and card density.

The native database is `p-manage.sqlite` inside Tauri's per-user `ph.pnslai.p-manage` application data directory. **Settings → Storage & application details** displays the exact path. `backups/` contains one JSON backup per day and a timestamped backup before each import. Export JSON for portable backups. Import accepts original OpenBoard JSON and can merge or replace the workspace. Replacing prompts for confirmation. Existing OpenBoard databases are never opened or changed automatically.

Business data lives in Rust/SQLite. Browser local storage holds appearance preferences only. No production/sample office records are inserted on installation. To explore upstream example data, explicitly import `vendor/samples/sample-data.json` in Settings.

For QA or a separate local workspace, set `P_MANAGE_DATA_DIR` to an absolute folder before launching. Native smoke tests set this override and a separate WebView2 profile, then verify the backend path before creating fixtures.

## Source and attribution

`vendor/core` retains the upstream OpenBoard Rust crate, tests, CLI and MCP implementation. Version 0.2 adds a small conditional project merge in `store.rs`/`transfer.rs` to apply reviewed AI actions atomically against a checked snapshot. Its AGENTS guide and samples remain beside it for its embedded guide and import tests. The application calls the core's safe JSON dispatcher through a Rust Tauri command; it does not use its C ABI. The Windows installer includes the third-party license in `LICENSE.txt` alongside the executable. The bundled app is p-manage, developed by PNSLAI Dev Team.

The upstream CLI/MCP are source tools, not installed system-wide by the p-manage installer. Build the CLI separately with `cargo build --manifest-path vendor/core/Cargo.toml --bin openboard --release`; pass `--store <p-manage.sqlite path>` to use the same data. macOS-specific window gestures, Liquid Glass, SF Symbols and dock controls are not ported. See `docs/IMPLEMENTATION.md` and `docs/VERIFICATION.md` for implementation and measured verification status.
