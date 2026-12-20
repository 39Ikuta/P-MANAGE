# p-manage implementation

Requested by Quarter Master: rebuild the supplied OpenBoard archive for Windows using Tauri v2 and Rust; name it p-manage (Pinoy Management Office Board), developed by PNSLAI Dev Team.

The 0.1.0 baseline retained the MIT OpenBoard Rust core under vendor/. Version 0.2.0 adds a small conditional-import extension in store.rs/transfer.rs to protect reviewed AI commits from concurrent external writes. Its existing SQLite schema, history, ordering, search, import validation, CLI and MCP are reused. A new TypeScript/Vite interface calls that Rust core through Tauri commands. Rust owns persistence under the app identifier; the WebView never stores business data in browser storage. Native file dialogs grant access to selected JSON import/export files. Daily backups and pre-import backups are written by Rust. Single-instance behavior prevents duplicate app windows. No accounts or server required.

Windows UI: blue sidebar, warm paper surfaces, compact Kanban/list views, project overview, home across projects, task details/history, labels, modules, cycles, archive, global search, settings, custom lanes and project themes. Keyboard shortcuts use Ctrl on Windows. Empty installation starts without fabricated office records. Sample data can be explicitly loaded from the included upstream JSON.

Verification: frontend strict typecheck/build; upstream Rust tests; native release build; runtime CRUD/history/reload/import/export and keyboard UI smoke checks. Advanced macOS-specific glass/window gestures and SF Symbols are replaced by Windows conventions. CLI/MCP remain source-compatible upstream tools and are not installed system-wide.

Version 0.2.0 adds a separate p-manage-ai Rust crate for DPAPI credentials, fixed HTTPS Gemini/OpenAI adapters, bounded requests/responses, validated proposals, and one-transaction conditional application. The new frontend AI module contains provider settings and a reviewed project assistant. See AI.md for setup, data scope, and verification limits.
