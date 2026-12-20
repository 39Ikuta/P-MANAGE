# AI connections and automation — p-manage 0.2.0

**Developed by: PNSLAI Dev Team**

## Connect a provider

1. Open **Settings → AI connections**.
2. Paste a Gemini or OpenAI API key and select **Save connection**. The password field clears after saving.
3. Select **Load models**, choose a model ID and save again. You may enter an exact ID manually.
4. Select **Test connection** to verify text generation. This uses the provider's API quota.
5. Open **AI assistant**, choose a project/provider, enter an instruction and select **Generate proposal**.
6. Read the summary/actions. Select **Apply** or **Discard proposal**.

Gemini uses a Google AI Studio API key. OpenAI/Codex uses an OpenAI API key and an API-accessible GPT/Codex model that supports Responses. App login credentials are not API keys. Account access and model compatibility are determined by the provider; model names are not hardcoded.

Examples: “Summarize this project's progress and overdue work”; “Create tasks for preparing the monthly office report in To Do”; “Move the completed records review to Done”; “Mark procurement urgent and due on 2026-12-20.”

The assistant proposes creating, editing, moving, completing and archiving tasks. It does not permanently delete data, execute code, open websites, access credentials, or edit other projects. Saving a key makes no background provider requests. Scheduled unattended jobs and a new inbound HTTP API are not included in this release.

## Credentials and provider data

Keys and selected models are encrypted with Windows DPAPI in `ai/credentials.dpapi` beside the database. There is no additional app passphrase. Keys are never returned to the interface, stored in browser local storage, or included in workspace JSON exports, backups or source packages. Use **Remove key** to remove one provider.

A newly entered password crosses native IPC once and the field clears. Rust makes provider calls to fixed HTTPS endpoints with authentication headers. Redirects are disabled; instruction/response sizes and request time are bounded. Provider error bodies are not echoed into errors or logs. Corrupt encrypted files are preserved rather than silently reset.

Generate sends the selected project's active task titles/notes, lanes, labels, modules, cycles, project details, instruction and calendar date to the selected provider. Other projects, archived task content, task history and API keys are excluded from model context. The OpenAI request uses `store: false`. Provider policies and account settings govern the submitted data.

DPAPI credentials are tied to the Windows user and usually the computer. Workspace exports remain portable; re-enter API keys on a new account/device. **Storage & application details** shows the exact data path.

## Reviewed board changes

Responses must match a strict schema, with at most 25 actions. Actions are first validated in an isolated in-memory project using the board's existing rules. Nothing is written to the real board during generation. The backend retains the reviewed actions; Apply submits only a random proposal ID.

Proposals expire after 15 minutes and cannot be applied twice. Save task drafts before generating/applying AI changes. A newer project edit invalidates the proposal. Before Apply, a workspace backup is saved under `backups/before-ai-*`.

On Apply, actions are replayed in isolation so creation/history times reflect application time. A SQLite `BEGIN IMMEDIATE` transaction checks the reviewed snapshot and imports the prepared project atomically. External CLI/MCP writes cannot slip between the comparison and commit. Task history and unrelated projects are preserved.

## External agents

The retained OpenBoard CLI/MCP can be built separately:

```powershell
cargo build --manifest-path vendor/core/Cargo.toml --bin openboard --release
```

Configure your agent to run a stdio MCP server using the database path shown in Settings:

```text
openboard --store "<full path to p-manage.sqlite>" mcp
```

The existing create/edit/move/archive tools operate on this board with history. p-manage does not modify Codex login/configuration files or install the agent command on PATH. This app's API keys serve its in-app assistant; external agents retain their own authentication.

## Verification limits

Rust tests cover authentication/wire formats against local HTTP fixtures, bounds/redirect refusal, DPAPI encryption, actions, atomic application, cross-project refusal, stale proposals and external edits. Browser tests use an injected isolated transport for the review/apply/discard/error flows. Native tests cover actual encrypted persistence, removal, export exclusion and assistant setup using synthetic keys.

No real provider keys were supplied. Live account permissions, quota, model access and generation must be checked using **Test connection** and a first proposal with your keys. No live provider quota was consumed by these tests.

## Official references

- [Gemini generateContent](https://aistudio.google.com/api-reference/generate-content) and [models](https://aistudio.google.com/api-reference/models)
- [OpenAI Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) and [models](https://developers.openai.com/api/reference/resources/models/methods/list)
- [Windows CryptProtectData](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata)
