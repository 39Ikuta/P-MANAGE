# p-manage Together 0.4.7 • Product specification and implementation plan

Prepared 20 December 2026 before implementation. Baseline is the Windows desktop 0.4.6 release. This specification covers one host, one approved guest and one selected project at a time.

## Outcomes and boundaries

- Both participants can read messages and save completed files on their own computer after leaving, closing the app or losing the network. Access to saved content must work without starting a session.
- A bottom-right bubble opens and closes chat, including from Home. Shared work items show their linked files in Details. Cycles visualizes every active work item from creation to completion. Labels classify work across areas. Modules group deliverables by area.
- The host remains authoritative. Live editing, sending and new downloads from the peer require an approved connection. There is no offline outbox, offline guest board, internet relay or remote wipe. Ending access stops future synchronization. A copy already delivered to a guest survives removal or deletion at the host.
- Both PCs should run 0.4.7. Preserve existing host history and metadata. New offline features require the updated protocol on both ends. Temporary chat that already expired is unrecoverable.

## Chat and local access

1. Show a keyboard-accessible rounded chat icon at bottom right following the provided reference. Press it again or use the close control to dismiss the panel. Keep the composer and unread count through project navigation. New incoming messages count as unread when hidden. Loading earlier history never counts as new.
2. During collaboration open the active thread. Show sender, local timestamp, message, file name and size. Keep Enter to send, Shift + Enter for newline, cancellation and explicit Save file. Preserve original author names across changes of display name.
3. Outside the session show a local conversation picker with project and participant context. Open a thread read-only. Load the latest 100, then older pages. Keep downloading verified local copies possible without a peer. Empty state explains how to start. Show progress or incomplete state during guest sync. Do not claim an incomplete file is saved.
4. The host reads the existing project database, including 0.4.6 threads. The guest automatically caches prior history and new completed files while admitted, without manual Save. Catch up in bounded batches and retry missed content on a later connection. Never store unrelated boards or use display names to select a thread.
5. Preserve the existing Windows profile protection, fresh approval, password, pinned encrypted transport, scoped identity, safe file names and SHA-256 verification. Keep chat out of board snapshots, AI, activity content and JSON exports. Only local commands may list offline threads. Treat a shared Windows login and app data folder as one identity. Files never auto-open. Per-file limit is 10 MiB and the live transfer budget is 32 MiB per admission. Retained history consumes local storage.

## Work-item attachments

- On a saved shared work item add a Files section by the details fields in the reference. Both participants can choose and send a file. Link it to the current item, show the original file name and size, and offer Save file. Use the same verified transfer and conversation storage as chat. Show a work-item reference on the chat entry.
- Validate that the task belongs to the active shared project. Do not accept arbitrary paths, cross-project task IDs or caller-supplied author names. Publish a link only after all bytes pass verification. Failed or cancelled uploads leave no entry. Keep prior files accessible through chat after archiving an item. The host's regular Details view should expose previously linked files offline. Guests can retrieve their copies from offline chat without importing the board.

## Overview dashboard and projection

- Make Overview the project health dashboard for both roles and personal projects. Use the current project's visible work, including completed work but excluding archived items, other projects and private chat. Keep notes and recent activity accessible. Refresh on live edits and project navigation.
- Show totals, completed percentage, open and in-progress counts, overdue work, and work with upcoming deadlines. Provide labeled graphs of status distribution, recent completions over time and completion by module or priority. Include useful drill-downs into work needing attention. Every visual needs readable text values and a zero-data state. Preserve legibility at narrow sizes in both themes.
- Show a forecast for finishing the remaining work from observed completions in the trailing 28 calendar days. Use a shorter observed period for younger projects, with at least seven days of exposure and three completed items before projecting. Estimate remaining days as open items divided by the average completed per day, rounded up. Show the observation window, rate, assumptions of unchanged scope and pace and an explicit insufficient-data or completed state. Avoid a misleading date if there is no recent velocity or invalid input. Do not invent historical records or imply an AI prediction.
- Test zero, sparse and populated projects, known dates and counts, same totals across live peers, and refresh after completion. The dashboard uses existing project data without external analytics.

## Cycles and Gantt

- In both regular and shared projects put a dated Gantt timeline in Cycles. Preserve named cycles and assignment controls. Show all active work items, including those without a cycle, without creating duplicate work records. Selecting a timeline row opens the item.
- Start at the creation date, use due date for the planned end, and show actual completion when completed. For unfinished undated tasks extend through today. Mark overdue work, distinguish completed work, show today's position and handle same-day tasks, early dates and long ranges. A reopened item returns to active tracking. Use local calendar dates. Refresh on normal board changes from either participant.
- Keep a readable task label and date context on narrow windows, horizontal scrolling where needed, clear empty state, status text in addition to color and keyboard-accessible item actions.

## Labels and Modules

| Section | Meaning | Example | Assignment |
| --- | --- | --- | --- |
| Labels | Searchable colored tags for cross-cutting attributes | Blocked, Needs review, Client request | Zero or more per item |
| Modules | A feature, deliverable or workstream | Authentication, Reporting, Deployment | Zero or one per item |

- Explain each concept on its page. Let host and guest create, rename and organize shared definitions without ending a session. Labels have a color. Modules have a name and progress. Keep private module descriptions off the wire. Show related items with completed and total counts and a way to find unassigned work. Open linked items and change assignments in Details. Allow starting new work with the selected group prefilled.
- Host-only removal requires confirmation. Removing a definition detaches assignments without deleting tasks. Reject blanks, duplicate names, invalid colors, cross-project references, stale overwrites and unauthorized deletion on the host. Publish the committed result to both boards and preserve it after restart. Keep user drafts on conflicts. Preserve existing local management tools.

## Plan, quality gates and rollout

1. Extend protected history with a scoped, paged guest copy and local-only browse/read commands. Add integrity, wrong-project, restart, old-history and incomplete-transfer tests.
2. Build the bubble, offline picker and work-item file controls. Use shared attachment IDs and bind references to the current project. Verify two-way downloads by comparing bytes before and after restarting both apps with no active session.
3. Render the Gantt from existing task dates and status. Extend the host's transactional allowlist for shared labels and modules. Test both roles, permissions, completion, assignment changes and conflicts.
4. Build and run TypeScript, Rust, desktop and browser regressions using isolated data. Exercise a routed pair and nearby discovery where possible. Check the release version and archive against source. Report physical network or installation checks separately.
5. Deliver the local Windows installer, source and user guide. No Git push, installation over user data, firewall changes or public release. Back up important files separately before deleting a host project or replacing the workspace.