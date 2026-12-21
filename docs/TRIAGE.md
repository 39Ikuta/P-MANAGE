# Department triage for p-manage Together

## Project Space navigation

Choose a project. The menu next to its name switches between Overview, Work items, Triage, People, Modules, Labels, Cycles and Archive. It stays available when the sidebar is collapsed.

- **Overview** shows the member list and active Triage counts. Select either summary to open that section.
- **People** lists the people assigned to this project. Enter a display name and select **Add member**. To remove someone, choose **Remove** and confirm. Use a distinct name for each person in the project. The project owner manages the list locally and the host manages it during sharing. Guests can see the list. Changes appear in Activity and are included in project backups.
- **Triage** counts active items. It includes unfinished reviews on completed work. The Work items count covers all unarchived items. Adding or removing a project member leaves the work item, owner and reviewer fields unchanged.
- **Collaborate** controls access separately. Adding a member does not send an invitation. Removing a member does not disconnect a guest. Use the session controls to revoke access. Treat names in exports and shared workspaces as internal information.

Version 0.4.9 opens schema 11. For existing desktop projects the app makes a pre-upgrade SQLite backup before migration. Existing projects start with an empty member list. No one is enrolled from older notes or review records.

## Assessment and scope
The 0.4.7 board records priority, due dates, activity, creators and shared files. A creator is not necessarily responsible for follow-up. Overview estimates throughput from completed work, which cannot establish that an exception has been checked. Work item notes can be searched and edited by collaborators. Keep review metadata separate from those notes.

## Workflow and acceptance criteria
1. Open Triage from any local or shared project. Create a work item with its normal title, priority and due date. All open items automatically enter the queue, including existing work. Use the board editor for task changes. Archived work stays out. Completed items with unfinished triage stay visible until reviewed.
2. Route each item by department and work type. CorPlan covers plans, KPI reporting and board papers. Compliance covers submissions, control checks and findings. Finance covers reconciliation, liquidity and credit exceptions. These are internal tracking categories. No statutory rules, customer case files, payments or access decisions are implied.
3. Record risk separately from board priority. Show escalations and critical risks first, then overdue and today’s work, then upcoming work. Within each group sort by risk, nearest open deadline or follow-up, priority and item number. Show the reason and both dates. Filter by department and attention needed. Find work by key, title, owner or internal reference.
4. Assign an owner and a separate reviewer. Track next action, follow-up date, an internal reference and an evidence reference. Require a distinct reviewer and evidence to mark Reviewed. Show missing information and outstanding reviews. Review is a coordination label. It does not verify the identity of an approver or certify compliance. Keep evidence in the approved record system. Use opaque references only. All members of the shared project can see and change triage. Avoid customer names, account numbers, credentials and transaction details.
5. Store a revisioned record per task on the host. Reject stale, cross-project, archived and malformed writes. Record the actor and review state in Activity without copying evidence or sensitive fields. Back up before schema migration, include records in workspace exports and accept old backups. Both peers should run the updated build.

## Working a queue
Open the project and choose **Triage** below Work items. Choose **New work item** for intake, then select its row to set the department and risk. **Open item** changes the board deadline, priority, notes and status. Select an attention count to narrow the list. **All items** clears that filter.

| Team | Example | Next action | Evidence code |
| --- | --- | --- | --- |
| CorPlan | Monthly KPI variance | Confirm the cause with the owner before the board pack deadline | KPI-42 |
| Compliance | Audit finding | Check the remediation against the control register | AUD-19 |
| Finance | Outstanding reconciliation | Ask a separate reviewer to check the variance | REC-08 |

A follow-up earlier than the due date drives attention first. Counts overlap because an escalation can also be overdue. After task completion only the outstanding review and follow-up matter. Use **Closed reviews** to retrieve completed, reviewed work. Reopening a work item brings it back into the active queue with the previous review preserved. Set the stage back to **Awaiting review** when another check is needed.

The host stores records in the local database and includes them in JSON exports. Protect exports as internal documents. Version 0.4.8 migrates the desktop database to schema 10. It creates a SQLite copy in the backups folder before upgrading an older database. Keep the original copy if reverting to 0.4.7. Changes made after migration are absent from that copy.

## Verification plan
Test through public local commands, shared host and guest operations, project export/import, visible queue ordering and actual UI interactions. Use synthetic records only. Work in failing then passing slices. Re-run domain, core, desktop, build and workspace regression checks.
