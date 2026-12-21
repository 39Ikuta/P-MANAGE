# p-manage · Pinoy Management Office Board

**Windows desktop · v0.5.0**

**Developed by: PNSLAI Dev Team**

p-manage is a local Windows project manager forked from OpenBoard and rebuilt with Tauri v2, Rust, SQLite, and TypeScript. You can plan work, track deadlines, and review changes on one PC without an account or a dedicated server. With **Together**, you can share one project with one colleague on a reachable private network.

[Build on Windows](#build-on-windows) · [Start a project](#start-a-project) · [Share a project](#share-a-project-with-together) · [Back up and recover](#back-up-and-recover) · [Developer guide](#developer-guide)

## What's new in 0.5.0

- Assign a work item to a project member and find it with **Assigned to me**.
- Link prerequisites, see blocked work in **Overview** and **Cycles**, and follow a dependency in either direction.
- Require a reviewer and a decision reason on selected work. An item awaiting review cannot move to Done.
- Save named combinations of text, priority, and work filters for each project on this PC.
- Read the editor, timestamp, and previous and new values together in a work item's **History**.

**Upgrading from 0.4.9?** Update both PCs before sharing. The first launch backs up the existing SQLite database, then upgrades it to schema 12. Keep the backup if you might need to return to an earlier version. Older builds cannot open the upgraded database.

## Build on Windows

The repository contains the desktop source. Prepare Windows with Git, Node.js and npm, stable Rust with the MSVC toolchain, Visual Studio C++ Build Tools with a Windows SDK, and Microsoft Edge WebView2. Use PowerShell from the directory where you want the checkout.

~~~powershell
git clone https://github.com/39Ikuta/P-MANAGE.git
Set-Location P-MANAGE
npm.cmd ci
.\Build-Windows.ps1
~~~

The default build creates the desktop executable at `src-tauri/target/release/p-manage.exe` and the per-user NSIS installer under `src-tauri/target/release/bundle/nsis/`. The installer is unsigned. After building, run **Start-p-manage.cmd** to open the release executable. Without a release build, this launcher starts development mode.

For active development, run `.\Build-Windows.ps1 -Dev`. The TypeScript interface runs through Vite and the native window connects to the Rust backend. Running `npm.cmd run build` alone checks TypeScript and builds the web assets.

## Start a project

For a monthly financial close, create a project named **Monthly close** with the key **FIN**. The first two tasks might be **Reconcile the ledger** and **Submit the report**.

1. In **Settings → Local profile**, enter your display name. Use the same name on the project roster and in Together so your personal filters match.
2. Choose **New project** on Home. Enter the name and project key. In **People**, add the preparer and reviewer.
3. In **Work items**, create both tasks. Give each a due date, priority, and notes. Save the items before adding workflow details.
4. Open the report task. In **Assignee, blockers & approval**, choose the preparer and select the ledger task under **Blocked by**. Select **Save workflow**.
5. Complete the ledger task. The report's blocker warning clears. If the report requires approval, complete the [review process](#request-and-decide-a-review) before moving it to Done.

New workspaces start empty. To explore with example data, import [the included sample](vendor/samples/sample-data.json) into a test workspace.

### Where to find your work

| Project section | What you can do |
| --- | --- |
| **Overview** | Check completion, overdue work, assignments, blockers, pending reviews, weekly throughput, and module progress. Open a deadline or an item needing attention. |
| **Work items** | Drag cards on the board or work in a list. Edit status, priority, type, due date, module, cycle, labels, and notes. Save task details and workflow changes separately. |
| **People** | Maintain the project roster and enroll reviewers. Adding a member does not grant network access. |
| **Modules** | Group related work by area, such as Financial reporting or Branch operations. Each item can belong to one module. |
| **Labels** | Apply multiple tags such as Evidence needed and Board review across modules. |
| **Cycles** | Follow every active item on the Gantt timeline, including tasks without a named cycle. Creation marks the start. Due dates show the plan and the actual bar runs to today or completion. |
| **Archive** | Set work aside and restore it with its history. Only the host can archive and restore shared work. |

The **finish forecast** divides remaining items by the recent daily completion rate and rounds up. It uses up to 28 calendar days of active project history and needs at least seven observed days and three dated completions. For example, 14 completions over 14 days with five items remaining gives an estimate of five more days. Reopening an item changes the count. The estimate assumes scope and pace stay steady.

### Search, notes, and history

- Use **Ctrl+K** to search local work across projects. In a joined project, it focuses the shared work filter. Search by words in a title or note, an ID such as `FIN-2`, or a label.
- In **Work items**, combine text, priority, and a filter such as **Blocked**, **Review by me**, or **Due this week**. Choose **Save filter**, name it, then select **Save on this PC**. Reopening the view runs the criteria against the current work.
- Use **Notes** for project-wide context and a card's notes for task-specific details. **Activity** shows up to 100 recent visible changes. Local **History** shows individual field changes. Older entries with no recorded actor show **Unknown**.
- Use **Ctrl+N** to create a project from Home or a work item in a local project. **Ctrl+0** returns Home, **Ctrl+Shift+E** exports workspace data, and **Esc** closes a panel or dialog.

## Request and decide a review

**Dependencies are advisory. Approval requirements are enforced.** Routine tasks can stay unassigned and have no reviewer.

1. Before sharing, open **People → Approval reviewers** on the host PC. Select an existing member. Have the reviewer enter and confirm a dedicated 12–128 character password. Changing it requires the current password.
2. Open the item and choose a reviewer different from the requester and assignee. Select **Save workflow**. Only the host can choose or replace a reviewer during sharing. Once requested, review remains required.
3. The reviewer uses the matching local or session name, opens **Review by me**, enters a decision reason and reviewer password, then approves or requests changes.
4. Address rejected work and resubmit it. Approval permits completion. Editing reviewed content or reopening a completed item requires a new review.

A display name is self-reported. A reviewer password confirms possession of a credential enrolled on the host. The host controls the database and receives review decisions over the session connection. Use a trusted host and a separate password. The history is intended for coordination and internal review. It does not establish independent identity or provide a tamper-proof compliance record.

See [Workflows](docs/WORKFLOWS.md) for review rules, saved views, and restore behavior.

## Share a project with Together

The host keeps the authoritative copy. One guest can collaborate on the selected project. Both people can switch to other projects without ending the session. A **Shared** badge leads back to the shared board.

| Host | Guest |
| --- | --- |
| Open **Collaborate → Start session**. Verify the project and network, enter a display name, and set or generate a session password. | Open **Collaborate → Join nearby**. Select the room and compare its verification code with the host, or use a trusted private invite. |
| Send the invite and password separately. Confirm who requested access before selecting **Allow**. | Enter a distinct display name and the session password. Select **Request to join** and wait for the host. |

Both participants can edit active work, see notes and current workflow information, and follow who is online. The host manages membership, project settings, and archives. The guest does not receive the host's other projects or detailed task history. If two people edit a card at once, compare the saved version with your draft before resubmitting.

**Wi-Fi and Ethernet** can work together when the PCs can reach each other. If discovery misses the room, including across routed private subnets, use **Copy invite** on the host and **Join nearby → Private invite** on the guest. A shared internet connection alone does not guarantee a route between devices. Guest Wi-Fi isolation, firewall rules, or network boundaries can block the connection. On a Windows Public profile, confirm session trust only on a network you know. The choice leaves the Windows profile unchanged.

### Chat and files

Use the bottom-right chat bubble for messages and file transfers. On a saved shared task, use **Files → Attach file** to associate a file with that item. The attachment is also available in chat. Each nonempty file can be up to 10 MiB. Both participants share a 32 MiB transfer allowance per connection.

After the session ends, open **Saved chats** to read messages and save completed attachments offline. Wait for synchronization before disconnecting. Removing a guest stops new updates but leaves previously synced copies on the guest PC. The guest's offline archive does not include an editable copy of the project. Read the [Together guide](docs/TOGETHER.md) for connection troubleshooting, reconnection, and file recovery.

## Back up and recover

Open **Settings → Storage & application details** for the exact data directory. The main database is `p-manage.sqlite`. Guest chat history uses `together-offline.sqlite`. Protect that folder and its backups as project data.

| Action | Result |
| --- | --- |
| **Export** | Save a project or workspace as portable JSON with tasks, relationships, membership, workflow state, and history. |
| **Import → Merge** | Add records and update matching IDs while retaining unrelated projects. Use this to recover a deleted project from its pre-deletion backup. |
| **Import → Replace** | Replace the workspace after confirmation. The app saves a backup before import. Use this only when you intend to replace existing data. |
| **Archive** | Keep the item or project available for restoration. Archived projects can be managed in Settings. |
| **Delete project** | Confirm the project name in the Windows dialog. The host saves a project backup, ends sharing, and removes that project's local records, chat, and files. |

The app keeps daily JSON backups under `backups/` and makes a SQLite copy before a schema upgrade. **JSON excludes chat, transferred files, reviewer credentials, and AI keys.** Save important attachments separately. On a fresh JSON restore, re-enroll reviewers and renew approval for open work. Saved filters remain on the PC where they were created.

## Optional AI assistant

Local project management works without AI. To enable it, open **Settings → AI connections**, add a Gemini or OpenAI API key, choose a supported model, and test the connection. The Windows account protects the stored key using DPAPI. Provider requests require internet access and may use paid quota.

In **AI assistant**, select a project and ask for a summary or a proposed change. For example, ask it to identify overdue work and propose follow-up tasks. Generating a proposal sends your instruction and selected project context, including active task titles and notes, to the provider. Check your organization's data policy before using this with confidential work.

Review the proposed actions and select **Apply** or **Discard proposal**. A changed project invalidates a stale proposal. See [AI connections and automation](docs/AI.md) for provider setup, data handling, and limits.

## Developer guide

| Path | Responsibility |
| --- | --- |
| [src/](src/) | TypeScript and CSS for project navigation, board, timeline, dashboard, workflows, and chat. |
| [src-tauri/](src-tauri/) | Tauri commands, app startup, local storage setup, Windows integration, and Together's host and guest transport. |
| [vendor/core/](vendor/core/) | OpenBoard-derived Rust core, SQLite migrations, workflow checks, search, history, and JSON transfer. |
| [crates/p-manage-ai/](crates/p-manage-ai/) | Provider connections, Windows credential handling, proposal validation, and reviewed changes. |
| [tests/](tests/) | Frontend behavior, WebView2 smoke tests, and paired collaboration checks. |
| [docs/](docs/) | Feature guides, specifications, and historical verification notes. |

### Run checks

~~~powershell
.\Build-Windows.ps1 -Test
cargo test --locked --manifest-path src-tauri/Cargo.toml
node tests/project-insights.mjs
node tests/workspace-ui.mjs
node tests/together-ui.mjs
~~~

The helper runs the Node, Rust core, and AI tests. The next command tests the desktop backend. The UI checks use Microsoft Edge. After building the release executable, close other running copies and run `node tests/workflow-native.mjs` for an isolated Windows workflow check. Set `WORKFLOW_PREVIOUS` to a trusted 0.4.9 executable to exercise the upgrade path.

For manual QA, set `P_MANAGE_DATA_DIR` to an absolute test folder before starting the app. The [Together guide](docs/TOGETHER.md) covers paired tests using a separate loopback QA build.

### Source and license

p-manage is distributed under the [MIT License](LICENSE). The repository retains the [upstream license](vendor/LICENSE), Rust core, sample data, and [CLI and MCP guide](vendor/AGENTS.md). The Windows installer packages the desktop application. Developers can build the optional CLI separately with `cargo build --manifest-path vendor/core/Cargo.toml --bin openboard --release`.
