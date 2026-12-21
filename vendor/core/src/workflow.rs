//! Per-task workflow state. Reads and mutations share the caller's transaction.
use crate::{CoreError, TaskItem, TaskStatus, credentials, db, store, workspace};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

pub(crate) fn migrate(c: &Connection) -> Result<(), CoreError> {
    if !c.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('task_change') WHERE name='actor')", [], |row| {
        row.get::<_, bool>(0)
    })? {
        c.execute_batch("ALTER TABLE task_change ADD COLUMN actor TEXT NOT NULL DEFAULT '';")?;
    }
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS task_workflow(
      task_id TEXT PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
      data TEXT NOT NULL CHECK(json_valid(data))
    );",
    )?;
    credentials::migrate(c)
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum State {
    #[default]
    None,
    Pending,
    Approved,
    Rejected,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Workflow {
    assignee: String,
    blockers: Vec<String>,
    reviewer: String,
    requester: String,
    reason: String,
    revision: i64,
    state: State,
}

pub(crate) type Workflows = BTreeMap<String, Workflow>;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    Workflow { id: String, revision: i64, assignee: String, blockers: Vec<String>, reviewer: String },
    Decision { id: String, revision: i64, approve: bool, reason: String, password: String },
}

fn invalid() -> CoreError {
    CoreError::invalid("Invalid work item workflow.")
}

pub(crate) fn read(c: &Connection, p: &str, shared: bool) -> Result<Workflows, CoreError> {
    let mut q=c.prepare_cached("SELECT t.id,w.data FROM task_workflow w JOIN task t ON t.id=w.task_id WHERE t.project_id=? AND (NOT ? OR t.archived_at IS NULL)")?;
    let mut rows = q.query(params![p, shared])?;
    let mut map = Workflows::new();
    while let Some(row) = rows.next()? {
        let data: String = row.get(1)?;
        map.insert(row.get(0)?, serde_json::from_str(&data).map_err(|_| invalid())?);
    }
    Ok(map)
}

fn save(c: &Connection, id: &str, w: &Workflow) -> Result<(), CoreError> {
    let data = serde_json::to_string(w).map_err(|_| invalid())?;
    c.execute(
        "INSERT INTO task_workflow(task_id,data) VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET data=excluded.data",
        params![id, data],
    )?;
    Ok(())
}

fn check(c: &Connection, p: &str, id: &str, w: &Workflow, all: &Workflows) -> Result<(), CoreError> {
    let people = crate::people::read(c, p)?;
    if !w.assignee.is_empty() && !people.contains(&w.assignee) {
        return Err(CoreError::invalid("Choose an assignee from this project's People."));
    }
    if w.reviewer.is_empty() != (w.state == State::None)
        || w.reason.len() > 2048
        || w.requester.len() > 256
        || !(1..9_007_199_254_740_991).contains(&w.revision)
    {
        return Err(invalid());
    }
    if !w.reviewer.is_empty()
        && (!people.contains(&w.reviewer)
            || w.reviewer == w.assignee
            || w.requester.is_empty()
            || w.reviewer.to_lowercase() == w.requester.to_lowercase())
    {
        return Err(CoreError::invalid("Choose a project reviewer other than the requester and assignee."));
    }
    if w.blockers.len() > 100 || w.blockers.iter().collect::<HashSet<_>>().len() != w.blockers.len() {
        return Err(CoreError::invalid("Choose up to 100 distinct prerequisites."));
    }
    for other in &w.blockers {
        if !c.query_row(
            "SELECT EXISTS(SELECT 1 FROM task WHERE id=? AND project_id=? AND archived_at IS NULL)",
            params![other, p],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(CoreError::invalid("Choose an active prerequisite from this project."));
        }
    }
    let mut visit: Vec<_> = w.blockers.iter().collect();
    let mut seen = HashSet::new();
    while let Some(next) = visit.pop() {
        if next == id {
            return Err(CoreError::invalid("These links would create a circular dependency."));
        }
        if seen.insert(next)
            && let Some(child) = all.get(next)
        {
            visit.extend(&child.blockers);
        }
    }
    Ok(())
}

fn decision(w: &Workflow) -> String {
    let state = match w.state {
        State::None => return String::new(),
        State::Pending => "Pending",
        State::Approved => "Approved",
        State::Rejected => "Rejected",
    };
    format!("{state} · {} {}", w.reviewer, w.reason).trim_end().to_string()
}

fn record(c: &Connection, id: &str, old: &Workflow, new: &Workflow) -> Result<(), CoreError> {
    let keys = |items: &[String]| -> Result<String, CoreError> {
        let mut labels = vec![];
        for other in items {
            labels.push(c.query_row(
                "SELECT p.key||'-'||t.number FROM task t JOIN project p ON t.project_id=p.id WHERE t.id=?",
                [other],
                |r| r.get::<_, String>(0),
            )?);
        }
        Ok(labels.join(", "))
    };
    let mut fields = vec![];
    for (field, before, after) in [
        ("assignee", old.assignee.clone(), new.assignee.clone()),
        ("blocked by", keys(&old.blockers)?, keys(&new.blockers)?),
        ("approval", decision(old), decision(new)),
    ] {
        if before != after {
            store::record(c, id, field, &before, &after)?;
            fields.push(field);
        }
    }
    if !fields.is_empty() {
        workspace::task_event(c, id, "edited", "", &fields.join(", "))?;
    }
    save(c, id, new)
}

pub(crate) fn apply(c: &Connection, p: &str, op: &Value, host: bool) -> Result<(), CoreError> {
    let op = Operation::deserialize(op).map_err(|_| invalid())?;
    let (id, rev) = match &op {
        Operation::Workflow { id, revision, .. } | Operation::Decision { id, revision, .. } => (id.clone(), *revision),
    };
    let t = db::task(c, &id).map_err(|_| invalid())?;
    if t.project_id != p || t.archived_at.is_some() {
        return Err(invalid());
    }
    let all = read(c, p, false)?;
    let old = all.get(&id).cloned().unwrap_or_default();
    if rev != old.revision {
        return Err(CoreError::invalid("Workflow changed. Reopen the work item."));
    }
    let actor = workspace::actor();
    let mut new = old.clone();
    new.revision += 1;
    match op {
        Operation::Workflow { assignee, blockers, reviewer, .. } => {
            if !host && reviewer != old.reviewer {
                return Err(CoreError::invalid("Only the host can choose a reviewer."));
            }
            if !old.reviewer.is_empty() && reviewer.is_empty() {
                return Err(CoreError::invalid("A review requirement cannot be removed. Choose another reviewer."));
            }
            if reviewer == old.reviewer
                && assignee == old.assignee
                && blockers == old.blockers
                && old.state != State::Rejected
            {
                return Ok(());
            }
            if !reviewer.is_empty() {
                if t.status == TaskStatus::Done {
                    return Err(CoreError::invalid("Reopen this item before requesting review."));
                }
                if !credentials::enrolled(c, p)?.contains(&reviewer) {
                    return Err(CoreError::invalid("Enroll this reviewer in People first."));
                }
                new.requester = actor;
                new.state = State::Pending;
                new.reason.clear();
            }
            new.assignee = assignee;
            new.blockers = blockers;
            new.reviewer = reviewer;
        }
        Operation::Decision { approve, reason, password, .. } => {
            if old.state != State::Pending
                || actor.to_lowercase() != old.reviewer.to_lowercase()
                || t.status == TaskStatus::Done
            {
                return Err(CoreError::invalid("Only the requested reviewer can decide a pending review."));
            }
            if reason.trim().is_empty() || reason.len() > 2048 {
                return Err(CoreError::invalid("Provide a decision reason of up to 2 KiB."));
            }
            credentials::verify(c, p, &old.reviewer, &password)?;
            new.reason = reason.trim().to_owned();
            new.state = if approve { State::Approved } else { State::Rejected };
        }
    }
    check(c, p, &id, &new, &all)?;
    record(c, &id, &old, &new)
}

pub(crate) fn restore(
    c: &Connection,
    p: &str,
    cards: &HashSet<&String>,
    workflows: &Workflows,
) -> Result<(), CoreError> {
    if workflows.is_empty() {
        return Ok(());
    }
    let mut all = read(c, p, false)?;
    for (id, w) in workflows {
        if !cards.contains(id) || db::task(c, id)?.project_id != p || w.blockers.iter().any(|b| !cards.contains(b)) {
            return Err(invalid());
        }
        let mut incoming = w.clone();
        // A JSON import cannot grant approval to open work or clear an existing gate.
        if let Some(existing) = all.get(id) {
            if !existing.reviewer.is_empty() && existing.reviewer != incoming.reviewer {
                return Err(invalid());
            }
            // A shadow workspace cannot carry credentials. Keep the local decision on
            // unchanged work. The task and label guards already invalidated edited work.
            if existing.reviewer == incoming.reviewer
                && existing.assignee == incoming.assignee
                && existing.blockers == incoming.blockers
            {
                continue;
            }
            if !existing.reviewer.is_empty() && db::task(c, id)?.status == TaskStatus::Done {
                return Err(CoreError::invalid("Reopen approved work before changing the workflow."));
            }
            incoming.revision = incoming.revision.max(existing.revision + 1);
        }
        if db::task(c, id)?.status == TaskStatus::Done {
            if !matches!(incoming.state, State::Approved | State::None) {
                return Err(invalid());
            }
        } else if incoming.state == State::Approved {
            incoming.state = State::Pending;
            incoming.reason.clear();
        }
        all.insert(id.clone(), incoming);
    }
    for id in workflows.keys() {
        let w = &all[id];
        check(c, p, id, w, &all)?;
        save(c, id, w)?;
    }
    Ok(())
}

pub(crate) fn check_removal(c: &Connection, p: &str, name: &str) -> Result<(), CoreError> {
    if read(c, p, false)?.values().any(|w| w.assignee == name || w.reviewer == name) {
        return Err(CoreError::invalid("Reassign this member's work and reviews before removing them."));
    }
    Ok(())
}

pub(crate) fn check_links(c: &Connection, id: &str) -> Result<(), CoreError> {
    if c.query_row(
        "SELECT EXISTS(SELECT 1 FROM task_workflow w,json_each(w.data,'$.blockers') b WHERE b.value=?)",
        [id],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(CoreError::invalid("Remove links to this prerequisite before archiving or deleting it."));
    }
    Ok(())
}

fn review(c: &Connection, id: &str) -> Result<Option<Workflow>, CoreError> {
    let data: Option<String> = c
        .query_row(
            "SELECT data FROM task_workflow WHERE task_id=? AND json_extract(data,'$.reviewer')<>''",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    data.map(|s| serde_json::from_str(&s).map_err(|_| invalid())).transpose()
}

fn invalidate(c: &Connection, t: &TaskItem, old: &Workflow) -> Result<(), CoreError> {
    if t.status == TaskStatus::Done {
        return Err(CoreError::invalid("Reopen approved work before editing it."));
    }
    let mut new = old.clone();
    new.state = State::Pending;
    new.reason.clear();
    new.revision += 1;
    record(c, &t.id, old, &new)
}

pub(crate) fn replacing_labels(c: &Connection, id: &str, labels: &[String]) -> Result<(), CoreError> {
    if let Some(old) = review(c, id)? {
        let current = db::task(c, id)?;
        if current.label_ids.iter().collect::<HashSet<_>>() != labels.iter().collect::<HashSet<_>>() {
            invalidate(c, &current, &old)?;
        }
    }
    Ok(())
}

// A group deletion can change an item's classification through a foreign key
// action, without a direct edit to the item itself.
pub(crate) fn removing_group(c: &Connection, kind: &str, id: &str) -> Result<(), CoreError> {
    let sql = match kind {
        "label" => "SELECT task_id FROM task_label WHERE label_id=?",
        "module" => "SELECT id FROM task WHERE module_id=?",
        "cycle" => "SELECT id FROM task WHERE cycle_id=?",
        _ => return Err(invalid()),
    };
    let ids = c.prepare_cached(sql)?.query_map([id], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    for task_id in ids {
        if let Some(old) = review(c, &task_id)? {
            invalidate(c, &db::task(c, &task_id)?, &old)?;
        }
    }
    Ok(())
}

/// All desktop, board, shared and lane-wide writes converge at db::upsert_task.
pub(crate) fn guard(c: &Connection, t: &TaskItem) -> Result<(), CoreError> {
    if t.archived_at.is_some() {
        check_links(c, &t.id)?;
    }
    // A merge must not carry a private item, assignee or dependency into a
    // different project merely because the incoming file reuses its identifier.
    if c.query_row(
        "SELECT EXISTS(SELECT 1 FROM task WHERE id=? AND project_id<>?)",
        params![t.id, t.project_id],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(CoreError::invalid("A work item cannot move across projects on import."));
    }
    let Some(w) = review(c, &t.id)? else { return Ok(()) };
    let before = db::task(c, &t.id)?;
    if t.status == TaskStatus::Done && w.state != State::Approved {
        return Err(CoreError::invalid("Reviewer approval is required before marking this work done."));
    }
    if before.title != t.title
        || before.notes != t.notes
        || before.kind != t.kind
        || before.priority != t.priority
        || before.due_date != t.due_date
        || before.module_id != t.module_id
        || before.cycle_id != t.cycle_id
        || (before.status == TaskStatus::Done && t.status != TaskStatus::Done)
    {
        invalidate(c, t, &w)?;
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use crate::{ImportMode, ProjectStore, with_actor};
    use serde_json::json;

    #[test]
    fn approvals_require_enrolled_reviewer_and_follow_all_lane_actions() {
        let db = ProjectStore::open(":memory:".into()).unwrap();
        let p = db.create_project("Finance".into()).unwrap().id;
        let lanes = db.lanes(p.clone()).unwrap();
        let task = db.create_task(lanes[1].id.clone(), "Report".into(), false).unwrap();
        let id = &task.id;
        db.workspace(p.clone(), Some(json!({"kind":"person_add","name":"Alex"}))).unwrap();
        db.enroll_reviewer(&p, "Alex", "reviewer secret phrase", "").unwrap();
        let req = json!({"kind":"workflow","id":id,"revision":0,"assignee":"","blockers":[],"reviewer":"Alex"});
        assert!(with_actor("Alex", || db.shared_apply(&p, &req, true)).is_err());
        assert!(with_actor("Jess", || db.shared_apply(&p, &req, false)).is_err());
        with_actor("Jess", || db.shared_apply(&p, &req, true)).unwrap();
        let finish = || db.move_task(id.clone(), lanes[3].id.clone(), 0);
        assert!(finish().is_err());
        assert!(db.delete_lane(lanes[1].id.clone(), lanes[3].id.clone()).is_err());
        assert!(db.set_lane_status(lanes[1].id.clone(), crate::TaskStatus::Done).is_err());
        let mut decision =
            json!({"kind":"decision","id":id,"revision":1,"approve":true,"reason":"Reviewed","password":"wrong"});
        assert!(with_actor("Alex", || db.shared_apply(&p, &decision, false)).is_err());
        decision["password"] = json!("reviewer secret phrase");
        assert!(with_actor("Jess", || db.shared_apply(&p, &decision, true)).is_err());
        let approved = with_actor("Alex", || db.shared_apply(&p, &decision, false)).unwrap();
        assert_eq!(approved["workflows"][id]["state"], "approved");
        assert!(!approved.to_string().contains("reviewer secret phrase"));
        let mut changed = task.clone();
        changed.title = "New scope".into();
        db.update_task(changed).unwrap();
        assert!(finish().is_err());
        assert!(with_actor("Alex", || db.shared_apply(&p, &decision, false)).is_err());
        decision["revision"] = json!(3);
        with_actor("Alex", || db.shared_apply(&p, &decision, false)).unwrap();
        finish().unwrap();
    }

    #[test]
    fn approval_covers_group_removals_and_rejected_work_needs_review() {
        let db = ProjectStore::open(":memory:".into()).unwrap();
        let p = db.create_project("Finance".into()).unwrap().id;
        let lanes = db.lanes(p.clone()).unwrap();
        let task = db.create_task(lanes[0].id.clone(), "Report".into(), false).unwrap();
        let label = db.create_label(p.clone(), "Policy".into(), "#0f1112".into()).unwrap();
        let task = db.set_task_labels(task.id, vec![label.id.clone()]).unwrap();
        let id = &task.id;
        db.workspace(p.clone(), Some(json!({"kind":"person_add","name":"Alex"}))).unwrap();
        db.enroll_reviewer(&p, "Alex", "reviewer secret phrase", "").unwrap();
        let request =
            |revision, reviewer: &str| {
                with_actor("Jess", || {
                    db.workspace(p.clone(),Some(json!({
            "kind":"workflow","id":id,"revision":revision,"assignee":"","blockers":[],"reviewer":reviewer
        })))
                })
            };
        request(0, "Alex").unwrap();
        let decide = |revision, approve| {
            with_actor("Alex", || {
                db.workspace(p.clone(),Some(json!({
            "kind":"decision","id":id,"revision":revision,"approve":approve,"reason":"Evidence","password":"reviewer secret phrase"
        })))
            })
        };
        decide(1, false).unwrap();
        assert!(request(2, "").is_err());
        let orders = json!({(lanes[0].id.clone()):[id],(lanes[3].id.clone()):[]});
        let done = json!({"kind":"move","base":task,"index":0,"lane_id":lanes[3].id,"orders":orders});
        assert!(db.shared_apply(&p, &done, false).is_err());
        request(2, "Alex").unwrap();
        decide(3, true).unwrap();
        let backup = db.export_json().unwrap();
        let shadow = ProjectStore::open(":memory:".into()).unwrap();
        shadow.import_json(backup, ImportMode::Replace).unwrap();
        assert_eq!(shadow.shared_snapshot(&p).unwrap()["workflows"][id]["state"], "pending");
        shadow.create_task(lanes[0].id.clone(), "Separate item".into(), false).unwrap();
        db.import_json(shadow.export_json().unwrap(), ImportMode::Merge).unwrap();
        assert_eq!(db.shared_snapshot(&p).unwrap()["workflows"][id]["state"], "approved");
        db.delete_label(label.id).unwrap();
        assert!(db.set_task_status(id.clone(), crate::TaskStatus::Done).is_err());
        assert_eq!(db.shared_snapshot(&p).unwrap()["workflows"][id]["state"], "pending");
    }

    #[test]
    fn owner_and_prerequisites_follow_project_roster_and_survive_restore() {
        let db = ProjectStore::open(":memory:".into()).unwrap();
        let p = db.create_project("Finance".into()).unwrap().id;
        let lane = db.lanes(p.clone()).unwrap()[0].id.clone();
        let a = db.create_task(lane.clone(), "Collect".into(), false).unwrap().id;
        let b = db.create_task(lane, "Report".into(), false).unwrap().id;
        let change = |id: &str, blocker: &str| json!({"kind":"workflow","id":id,"revision":0,"assignee":"Sam","blockers":[blocker],"reviewer":""});
        assert!(db.workspace(p.clone(), Some(change(&b, &a))).is_err());
        db.workspace(p.clone(), Some(json!({"kind":"person_add","name":"Sam"}))).unwrap();
        let w = with_actor("Jess", || db.workspace(p.clone(), Some(change(&b, &a)))).unwrap();
        assert_eq!(w["workflows"][&b]["assignee"], "Sam");
        assert_eq!(w["workflows"][&b]["revision"], 1);
        assert!(db.shared_apply(&p, &change(&a, &b), false).is_err());
        assert!(db.shared_apply(&p, &change(&b, &a), false).is_err());
        assert!(db.shared_apply(&p, &change(&a, &a), false).is_err());
        assert!(db.workspace(p.clone(), Some(json!({"kind":"person_remove","name":"Sam"}))).is_err());
        let copy = ProjectStore::open(":memory:".into()).unwrap();
        copy.import_json(db.export_json().unwrap(), ImportMode::Replace).unwrap();
        assert_eq!(copy.shared_snapshot(&p).unwrap()["workflows"][&b]["blockers"], json!([a]));
        assert!(db.archive_task(a.clone()).is_err());
        assert!(db.delete_task(a.clone()).is_err());
        let private = db.create_project("Private".into()).unwrap().id;
        let private_lane = db.lanes(private.clone()).unwrap()[0].id.clone();
        let mut data: serde_json::Value = serde_json::from_str(&db.export_json().unwrap()).unwrap();
        let crossing = data["tasks"].as_array_mut().unwrap().iter_mut().find(|x| x["id"] == a).unwrap();
        crossing["project_id"] = json!(private);
        crossing["lane_id"] = json!(private_lane);
        data["workspace"] = json!({});
        assert!(db.import_json(data.to_string(), ImportMode::Merge).is_err());
    }
}
