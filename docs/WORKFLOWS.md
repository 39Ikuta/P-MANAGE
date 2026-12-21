# Workflows in p-manage 0.5.0

## Start with one work item

1. Open **Settings → Local profile** and set a display name. Use the same name in Together for the **Assigned to me** and **Review by me** filters.
2. Open the project and choose **People**. Add the people who work on this project. Membership is separate from sharing access. Assigning a task does not invite anyone.
3. Open a saved item in **Work items**. Select **Assignee, blockers & approval**. Choose an assignee, select any prerequisite tasks under **Blocked by**, then select **Save workflow**. Task content uses **Save changes** separately. Save one set of edits before starting the other.
4. Open **Overview** to see assigned, unassigned, blocked and pending work. In **Cycles**, inspect the prerequisite IDs. Completing the prerequisite clears the warning. A link is advisory. Both ends remain visible from the linked items. Remove links before archiving a prerequisite.
5. Combine a work filter, text and priority, open **Save filter**, name it and save. **Saved filters** remembers the criteria on this PC for this project. It reruns the query as work changes. **Clear** returns to all work. Saved searches can contain sensitive terms. They use local browser storage and do not travel with project JSON or Together.

## Require a reviewer for selected items

Keep the reviewer blank for routine work. To require approval, enroll a reviewer locally on the host before sharing. In **People**, select the reviewer under **Approval reviewers**. Have that person enter and confirm a dedicated password of 12–128 characters. A reviewer name must fit the 32-character display-name limit. Changing a password requires the previous password. Do not use a Windows, banking or session password.

The host selects an enrolled reviewer who is different from the requester and the assignee. Select **Save workflow** to request review. Once requested, a reviewer remains required. The host may select another enrolled reviewer. Work assigned to a departing member needs to be reassigned before removing that person. Reopen completed items to change the workflow.

The reviewer uses the matching local profile or Together display name. Choose **Review by me**, open the task, enter the reason and reviewer password, and approve or request changes. A rejected item can be resubmitted. Reopening a completed item or editing reviewed content requires review again. An approval enables completion. It does not mark the item done automatically.

The desktop checks the password against a project-specific verifier on the host. Failed attempts are limited in the running process. During Together the host receives the decision and password over the existing protected connection. Only review with a trusted host. The host controls enrollment, the app and its local database. These checks demonstrate possession of a password. They do not independently verify the person's real-world identity, enforce organizational separation of duties or provide a tamper-proof compliance record.

## History and recovery

Open **History** on a local work item for field changes with old value, new value, actor and time. Older entries without an actor show **Unknown**. Ordinary edits use self-reported display names. The project Activity feed stays compact and shows up to 100 recent visible events. A guest can see current workflow details including decision reasons on shared items. Detailed historical values stay on the host. Keep sensitive material out of shared fields.

Update both PCs before sharing. The first launch upgrades the database to schema 12 and makes a SQLite copy in the workspace backups folder before upgrading an existing schema. Earlier versions cannot open schema 12. Keep the original backup if you may need to return to 0.4.9.

JSON exports include task relationships, members, review state and history. They exclude reviewer passwords and password hashes. After restoring onto a fresh machine or replacing the workspace from JSON, re-enroll reviewers. Open approved items return to pending on a fresh restore. A merge preserves a matching local decision on unchanged work. Protect SQLite backups as sensitive data. They contain local records and may include password verifiers.

## Verification

From the desktop source, run the following checks with the local Rust toolchain on PATH.

```powershell
npm.cmd test
npm.cmd run build
node tests/project-insights.mjs
node tests/workspace-ui.mjs
node tests/together-ui.mjs
cargo test --manifest-path vendor/core/Cargo.toml --lib
cargo test --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path crates/p-manage-ai/Cargo.toml --lib --target-dir vendor/core/target
cargo build --manifest-path src-tauri/Cargo.toml --release --features tauri/custom-protocol
node tests/workflow-native.mjs
```

The native check uses a separate test directory and WebView2 profile. Set WORKFLOW_PREVIOUS to a schema 11 desktop executable to include an upgrade test. Set WORKFLOW_EXE to test an alternate build. Close other running copies before starting the native test.
