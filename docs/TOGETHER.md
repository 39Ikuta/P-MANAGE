# p-manage Together · Windows 0.4.7

Together gives two people a live board while the owner has p-manage open. Install 0.4.7 on both PCs for the same controls. Start a new session after updating. Both PCs need direct private IPv4 connectivity over Wi-Fi or Ethernet. They can be on different subnets when their network allows routing between them. It requires no cloud account, internet connection, database share or separate server.

## Wi-Fi to Ethernet and different subnets

1. The host starts a session on a connection that the coworker can reach. Select **Copy invite** and send it privately. Send the unique session password separately.
2. The guest selects **Collaborate → Join nearby** and pastes the invite into **Private invite**. A room does not have to appear in the nearby list. Together checks which local adapter Windows would use to reach the host. Confirm trust if prompted, enter a name and the session password, then choose **Request to join**.
3. The host checks the request with the coworker before approving. Only the selected project is shared. End the session to invalidate its invite.

A copied invite contains the private address and temporary port, a certificate fingerprint and a fresh random key. Keep it confidential. A nearby announcement contains only the public connection details and room alias. Password verification and explicit approval still apply to both paths. Use the current version on both PCs. Earlier invites work only within one subnet.

## Automatic connection

Open **Collaborate** on each PC. Together selects a connected Wi-Fi or Ethernet adapter and prefers Windows Private connections. If multiple adapters appear, choose the one connected to the same local network as your coworker. Both setup forms check for connection changes every five seconds. **Join nearby** also looks for rooms automatically.

On both PCs, **Connection** shows the current Wi-Fi name when Windows can supply it. Otherwise you’ll see **Wi-Fi** or **Ethernet**. **Connected** means the adapter is connected. Expand **Connection details** to check the adapter, local IP address and Windows profile. The Wi-Fi name stays on your PC. Different networks can use the same name, so always check which network you joined. Changing connections clears the password, invitation and trust choice.

Windows sometimes labels home or office Wi-Fi **Public**. Earlier versions excluded that connection, so you could see a private network warning even with a working internet connection. On 0.4.7, check **I trust this network for this session** only when you know and trust the network. Each participant on a Public profile makes this choice independently. The app keeps that decision in memory and checks the selected network identity. Changing Windows network profiles or firewall settings is unnecessary for the app to offer the connection.

## Share a project

1. Save your local drafts. Open the project, then choose **Collaborate → Start session**.
2. Check the project name, task count and selected connection. The guest can read and change **all active cards, including their notes**, and shared workspace notes. Creator names and recent activity are also visible. Use a project that is appropriate to share.
3. Enter a display name. Set a unique password of 12–128 characters, or use **Generate**. Share it privately with the intended coworker. Start sharing.
4. Tell the other person the room name and compare the verification code in person. Alternatively, use **Copy invite** and provide the invite through a trusted channel. The invite identifies the host and omits the password.
5. Check who is requesting access before clicking **Allow**. Names are self-reported. Only one guest can join.
6. You can keep working on other projects while hosting. A join request also appears in the top bar. Click the request to review it. Use **Hosting · Return to project** or the **Shared** entry on Home or in the sidebar to return. The guest stays on the original project. To share a different one, end the session and start another.

## Join and edit

1. Select **Collaborate → Join nearby**. Choose the room and check all four groups of the code against the host’s screen before entering your password. If discovery fails, paste a trusted invite instead.
2. Enter your display name and the session password. Select **Request to join**. The host has 30 seconds to respond.
3. After approval, look for **Shared** beside the project in your regular **Project spaces** sidebar or on Home. Select another project whenever you need to. Your personal board stays private and you remain connected. Click the shared project to return. With the sidebar collapsed, use **Shared project** in the top bar. Work in Board or List. Search, filters and view changes are independent. Both people can create tasks, edit task fields, create and assign labels and modules, select cycles, and move tasks. Only the host can archive or restore a task.
4. Wait for the save to finish. If another person saves the same card, compare their version with your draft. **Use latest** discards your draft. **Review my changes** retains your draft so you can merge it manually before saving. If a card was archived, copy unsent text before closing it.
5. **Leave** removes the shared entry and returns to local work. The entry also disappears when the host ends your access. **Remove guest** closes admission for the rest of the session. **End session** stops sharing without deleting saved changes. Use a fresh session and password the next time.

## Chat and file transfers

Use version 0.4.7 on both computers. Click the chat bubble at the bottom right to open or close chat. It stays available when you switch projects. Outside a session it opens **Saved chats**. During a session it follows the shared project.

- Type a message and press **Enter** to send, or **Shift + Enter** for a new line. The closed chat shows an unread count. Messages are limited to 2,000 characters.
- To share a file, choose it and click **Send file**. Either person can send. Files must be nonempty, at most 10 MiB each. Both people can send up to 32 MiB combined per connection, including pending uploads. Files from prior sessions do not count against the limit. Some filenames and high-risk file types such as scripts, shortcuts and executables are blocked.
- Select **Save file…** to receive an attachment. The app checks its SHA-256 digest and prompts for a destination. Files do not open automatically. Verification checks the bytes, and cannot determine whether a file is safe to open. Accept files only from people you trust.
- Keep both apps connected until transfer finishes. Cancel a transfer in progress or retry after reconnecting. File contents use the active encrypted connection. No separate network service is required.
- The **Project chat** heading confirms that the host saves sent messages and completed files. A **Session chat** heading means an older participant is using temporary chat. Data from expired temporary sessions cannot be recovered.

### Continue a conversation

1. The same host shares the original project again. Send a fresh invite and password. Both people may use new display names.
2. The guest joins with the same Windows account and p-manage data folder. The host must approve the request again. Removing a guest stops new updates. The guest retains previously synced messages and files.
3. Open **Chat**. The most recent 100 entries load automatically. Choose **Load earlier messages** to go back another 100 at a time. Restored messages keep their original authors and dates. Either person can choose **Save file…** on a restored attachment, including one they originally sent.

The host stores messages and completed attachments in the local project database. Windows protects their contents under the host account. The guest keeps a Windows-protected profile key in the local app data folder. After approval, the guest proves possession of a project-specific key using a fresh challenge tied to the session. A different guest profile starts a separate chat even with the same display name. Anyone using the same Windows account and app profile shares its identity.

### Read messages and save files offline

When sharing ends, open the bubble on Home or in a personal project. Choose the project and participant in **Saved chats**. Read earlier messages and select **Save file…** to write a verified copy. Sending and editing require an active session.

The host can open conversations saved in 0.4.6. A guest needs to connect to that host and project once with both apps updated to 0.4.7. The guest automatically receives earlier history and new content. Keep both apps open until the guest sees **Saved on this computer and the host**. An interrupted transfer resumes from the last completed entry on the next authorized connection. The guest archive is stored in `together-offline.sqlite` under the guest app data folder. The guest's personal project database does not receive a copy of the shared board.

Windows protects message and file contents for each account. The people using a single Windows login and data folder can read its saved conversations. **Removing the guest, deleting the project or replacing the host workspace cannot erase the guest's existing copies.** Changing devices, clearing app data or losing a profile key can prevent access. Keep independent copies of important files. Archives consume local disk space. JSON exports and backups exclude these conversations and files.

### Attach a file to an item

Save the new work item, open it during a shared session, and find **Files** above **Notes**. Choose a file and click **Attach file**. Both participants can download it from the item and from the chat entry marked with its work-item number. The host can reopen **Details** offline. Guests use **Saved chats** offline. Details lists the latest 100 attached files per conversation for that item. Earlier files remain in chat history.

## Shared project sidebar

Select the project marked **Shared** to open it. Select its name again to collapse or expand its six sections. Collapsing the menu leaves the session running.

- **Overview** shows totals, open and completed work, in-progress items, overdue work, deadlines, status distribution, weekly completions and module progress. Select an upcoming or overdue item to edit it. The dashboard excludes archived work. Notes and activity stay accessible here and in **Work items**.
- **Finish forecast** uses dated completions over up to 28 calendar days, beginning with the oldest visible work item's creation if more recent. It requires at least 7 observed days and 3 dated completions. Remaining days equal open items divided by completed items per day, rounded up. The estimate assumes steady pace and scope. Reopening a task removes its completion from the current figures.
- **Work items** shows the current active task count. Your Board or List choice and unsent note draft stay in place while you browse the other sections.
- **Modules** group work by area. Assign at most one per item. **Labels** add colored tags and can be combined. Both people can create or edit groups, expand a row to see related work or create a new item there. Select **No module** or **No labels** for unassigned work. Only the host can remove definitions. Confirming detaches them and keeps the tasks.
- **Cycles** includes every active item in the Gantt timeline, even without a named cycle. Creation is the start. Planned bars and markers use due dates. The actual bar ends today or on the completion date. Click a row to change its status, deadline or assignment. Named cycles remain below the chart.
- **Archive** lets the host view and restore archived tasks. Guests see a host-only explanation. Archived task data stays on the host.

## Names, notes and activity

- Both people enter a name for each new session. Use different names of up to 32 characters. **Online now** shows connected people and their roles. A pending request or a disconnected guest with a reserved seat does not increase the count. A guest who loses contact sees **Connection lost** until the board reconnects.
- Each work item shows its original creator. **Activity** lists the latest 100 visible changes with names, local times, item numbers, edited fields and lane moves. Both people see activity for active cards and workspace notes. The local board also includes archived work. Display names are self-reported and can be reused in future sessions. This history is for coordination and does not verify identity.
- **Notes** above the board holds shared project notes. Both participants can add, edit or delete a note. A conflicting save keeps the draft available for review. The project description and the notes on each work item stay separate.
- Outside a session, set **Settings → Local profile → Display name** for new changes. The default is **Local user**. Older items without a recorded creator show **Unknown**. Use the sidebar toggle to collapse or expand navigation. The app remembers the choice.

## Delete and recover a project

The owner can open **Overview → Project settings** locally or **Project settings** below the shared board while hosting. Choose **Delete project** and check the project name in the Windows warning. **Cancel** leaves the workspace and any session intact. Confirming removes that project from the host, including its tasks, workspace notes, activity, saved chats and shared files, and ends sharing. Neither project recovery from JSON nor a replacement import restores chat or shared files. Guests cannot delete the host’s project.

The app writes a project-only `backups/before-delete-*.json` before removing anything. A backup failure cancels deletion. To recover, open the data directory shown in **Settings → Storage & application details**, select that backup in **Import**, and choose **Merge**. Keep backup files private. The first upgrade of an existing desktop database also saves `backups/before-workspace-v9-*.sqlite`. An older app needs the pre-upgrade copy. It cannot read the upgraded database.

## Storage, privacy and network limits

- The host writes to its existing local SQLite database and keeps the normal daily backups. The guest uses a transient board view. The app does not import the project into the guest database. Someone who can view content can still copy it.
- Other projects, the archive, detailed task history, the project description, module descriptions, personal pins, AI credentials, AI requests and arbitrary filesystem operations are outside the guest protocol. Both people can navigate their own workspace. The host edits the shared project from its **Shared** entry while other projects stay local. End hosting before importing a workspace, applying AI changes or deleting another project. The guest’s local export and AI tools only use personal data. Avoid concurrent edits from external CLI/MCP processes.
- The session uses a temporary TLS certificate and a pinned WebSocket connection. The host keeps a salted Argon2id verifier in memory. The app limits login attempts, requires host approval and rotates the reconnect token. The local discovery record contains a room alias and connection information including the public fingerprint. It does not carry the password or board content.
- Shared snapshots are limited to 14 MiB. A serialized edit, including the original card and any lane ordering information, must fit in 768 KiB. Start a fresh session after 10,000 guest edit receipts. The app exchanges version checks and sends the active board when its revision changes. Large boards cost more bandwidth.
- After a connection loss, editing pauses for the guest. A seat is reserved for up to 60 seconds after detection. A pending save is retried with the same operation ID only within that session. After a crash or timeout check the host board before re-entering a change. Unsaved drafts are memory-only. Quitting the host, switching away from its network or suspending it can end access.
- If no connection appears, check for an active physical Wi-Fi or Ethernet adapter with a private IPv4 address. VPN-only, domain-managed and ambiguous connections are excluded. An internet subscription alone is insufficient. The two devices must be able to reach each other locally. Follow your office network policy. Do not disable the firewall or forward ports.
- Discovery uses mDNS on UDP 5353. **Copy invite** bypasses multicast discovery, but the guest still needs a direct TCP connection to the address and temporary port in the invite. The guest checks its Windows route against eligible physical adapters before connecting and on reconnect. The host checks the return route for guests on another subnet. Only private IPv4 addresses are eligible. No public relay is involved.
- A selected connection confirms Windows found a local route. A timeout can still mean the host stopped sharing, a firewall blocked TCP, or Wi-Fi client isolation or a VLAN policy prevents communication. Check that the network permits direct traffic between the two PCs. If policy prevents it, use an approved common network. Do not disable firewalls or open internet-facing ports.

## Verification for developers

Build in the original desktop checkout. Use the Rust environment described in Build-Windows.ps1. Run each step only after the preceding command succeeds.

~~~powershell
.\Build-Windows.ps1 -Test
npm.cmd run build
cargo test --manifest-path src-tauri/Cargo.toml
node tests/together-ui.mjs
node tests/workspace-ui.mjs
cargo build --manifest-path src-tauri/Cargo.toml --features loopback-qa,tauri/custom-protocol
node tests/together-native.mjs
$env:PMT_NEARBY = '1'
$env:PMT_QA_PUBLIC = '1'
$env:PMT_DELETE = '1'
node tests/together-native.mjs
Remove-Item Env:PMT_DELETE, Env:PMT_NEARBY
$env:PMT_ROUTED = '1'
$env:PMT_CHAT = '1'
node tests/together-native.mjs
Remove-Item Env:PMT_QA_PUBLIC, Env:PMT_CHAT
$env:PMT_BENCH = '1'
node tests/together-native.mjs
~~~

The routed QA case uses two bound loopback addresses on simulated /25 subnets with a simulated source selection. This checks the real TLS and approval protocol. A separate check with two physical devices is needed for router and firewall behavior. The QA feature limits sessions to loopback and omits the single-instance plugin for isolated test processes. Never distribute that executable. Build the normal installer with **.\Build-Windows.ps1** without QA features. Run **node tests/native-smoke.mjs** and **node tests/ai-native-smoke.mjs** against that release with no other p-manage process open.

On a Public-only test machine, run **node tests/together-native.mjs** with `PMT_PUBLIC=1` to check that the production app detects the physical adapter and blocks hosting and discovery until confirmation. The test leaves the network closed. Set `PMT_ROUTE_FIXTURE` to a private address on a different subnet that Windows would route via the first eligible Public adapter to verify source selection without initiating a join. Optionally set `PMT_EXPECT_SSID` for that test process to compare the displayed name with Windows. The test masks the selector in its screenshot. The paired QA test uses a simulated Public profile on loopback for the confirmed path. To also verify the desktop upgrade, point `PMT_PREVIOUS_EXE` at a trusted 0.3.0 executable. The test creates a synthetic project in a separate profile, checks the pre-upgrade database and verifies that new notes retain the local display name.

For physical acceptance, use two Windows PCs with isolated test data. Test both discovery and a pasted invite, first on Wi-Fi and then across wired and wireless adapters on the same subnet. With the internet disconnected, check both edit directions, wrong password, decline, conflict, brief loss, expiry, restart and removal. Confirm a second project stays private. Send messages and a file, close both apps, then re-share the same project. Verify that the approved returning guest can save the identical file and a different profile using the same name sees no old messages. Verify blocked inbound traffic produces a useful error and protected networks remain excluded. Record network profile, Windows builds and results separately from local QA.
