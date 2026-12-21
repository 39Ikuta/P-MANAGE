//! Host-owned, project-scoped operations for p-manage Together.
//! Neither the general dispatcher nor a workspace export crosses this boundary.

use std::collections::HashMap;

use rusqlite::{Connection, TransactionBehavior};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{ProjectStore, move_task, record, record_edits};
use crate::db;
use crate::error::CoreError;
use crate::model::{PinKind, Priority, TaskItem, TaskKind, TaskStatus, required_text, validate_date};

const MAX_BOARD_SIZE: usize = 14 * 1024 * 1024;
type Orders = HashMap<String, Vec<String>>;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Operation {
    Group {
        collection: String,
        base: Option<Value>,
        name: Option<String>,
        color: Option<String>,
        #[serde(default)]
        remove: bool,
    },
    Create {
        task: NewCard,
    },
    Edit {
        base: TaskItem,
        task: TaskItem,
        #[serde(default)]
        orders: Orders,
        #[serde(default)]
        index: u32,
    },
    Move {
        base: TaskItem,
        lane_id: String,
        index: u32,
        orders: Orders,
    },
    Archive {
        base: TaskItem,
    },
    Restore {
        id: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewCard {
    lane_id: String,
    title: String,
    #[serde(default)]
    notes: String,
    priority: Option<Priority>,
    due_date: Option<String>,
    #[serde(default)]
    kind: TaskKind,
    module_id: Option<String>,
    cycle_id: Option<String>,
    #[serde(default)]
    label_ids: Vec<String>,
}

impl ProjectStore {
    pub fn shared_snapshot(&self, project_id: &str) -> Result<Value, CoreError> {
        let mut connection = self.connection();
        let tx = connection.transaction()?;
        let board = snapshot(&tx, project_id)?;
        tx.commit()?;
        Ok(board)
    }

    /// The caller supplies the project and role from the trusted local session.
    /// Compare under the write lock and publish only after a successful commit.
    pub fn shared_apply(&self, project_id: &str, op: &Value, is_host: bool) -> Result<Value, CoreError> {
        if op["kind"].as_str().is_some_and(|kind| kind.starts_with("note_") || kind.starts_with("person_") || matches!(kind,"workflow"|"decision")) {
            let mut connection = self.connection();
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if matches!(op["kind"].as_str(), Some("person_add" | "person_remove")) {
                if !is_host { return Err(CoreError::invalid("Only the host can manage project members.")); }
                crate::people::apply(&tx, project_id, op)?;
            } else if matches!(op["kind"].as_str(),Some("workflow"|"decision")) {
                crate::workflow::apply(&tx,project_id,op,is_host)?;
            } else {
                let note = crate::workspace::NoteOp::deserialize(op).map_err(|_| invalid())?;
                crate::workspace::apply_note(&tx, project_id, note)?;
            }
            let board = snapshot(&tx, project_id)?;
            tx.commit()?;
            return Ok(board);
        }
        let operation = Operation::deserialize(op).map_err(|_| invalid())?;
        let mut connection = self.connection();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        match operation {
            Operation::Group { collection, base, name, color, remove } => {
                let labels = collection == "labels";
                if !labels && (collection != "modules" || color.is_some()) {
                    return Err(invalid());
                }
                let current = snapshot(&tx, project_id)?;
                let groups = current[&collection].as_array().ok_or_else(invalid)?;
                let existing = if let Some(ref base) = base {
                    Some(groups.iter().find(|item| *item == base).ok_or_else(||
                        CoreError::invalid("This group changed. Reopen it to see the latest version."))?)
                } else { None };
                let id = existing.and_then(|g|g["id"].as_str());
                let action = if remove {
                    if !is_host {return Err(CoreError::invalid("Only the host can remove a group."));}
                    let sql = if labels {"DELETE FROM label WHERE id=?1 AND project_id=?2"}
                        else {"DELETE FROM module WHERE id=?1 AND project_id=?2"};
                    let group_id = id.ok_or_else(invalid)?;
                    crate::workflow::removing_group(&tx, if labels { "label" } else { "module" }, group_id)?;
                    tx.execute(sql,[group_id,project_id])?;
                    "removed"
                } else {
                    let name = required_text(&name.ok_or_else(invalid)?, "Name")?;
                    if name.chars().count()>80 || name.chars().any(char::is_control) {
                        return Err(CoreError::invalid("Use a name of 1–80 characters."));
                    }
                    if groups.iter().any(|g| g["id"].as_str()!=id &&
                        g["name"].as_str().is_some_and(|s|s.trim().to_lowercase()==name.to_lowercase())) {
                        return Err(CoreError::invalid("This name is already in use."));
                    }
                    if labels {
                        let color=color.ok_or_else(invalid)?;
                        if color.len()!=7 || !color.starts_with('#') || !color[1..].bytes().all(|b|b.is_ascii_hexdigit()) {
                            return Err(CoreError::invalid("Choose a valid label color."));
                        }
                        let mut label = match id {
                            Some(id)=>db::label(&tx,id)?,
                            None=>crate::model::TaskLabel {id:db::new_id(),project_id:project_id.into(),
                                sort_order:db::next_label_order(&tx,project_id)?,name:String::new(),color:String::new()},
                        };
                        label.name=name;
                        label.color=color;
                        db::upsert_label(&tx,&label)?;
                    } else {
                        let mut module = match id {
                            Some(id)=>db::module(&tx,id)?,
                            None=>crate::model::Module {id:db::new_id(),project_id:project_id.into(),
                                sort_order:db::next_order(&tx,"module",project_id)?,name:String::new(),description:String::new()},
                        };
                        module.name=name;
                        db::upsert_module(&tx,&module)?;
                    }
                    if existing.is_some() {"updated"} else {"created"}
                };
                let group=if labels {"label"} else {"module"};
                crate::workspace::log(&tx,project_id,None,&format!("{action} a {group}"))?;
            }
            Operation::Create { task } => create(&tx, project_id, task)?,
            Operation::Edit { base, task, orders, index } => {
                check_card(&tx, project_id, &base)?;
                if task.id != base.id || task.project_id != project_id || task.archived_at.is_some() {
                    return Err(invalid());
                }
                // Only editable fields come from the draft. Number, timestamps,
                // ordering and status remain under host control.
                let edited = TaskItem {
                    title: required_text(&task.title, "Title")?,
                    notes: task.notes,
                    priority: task.priority,
                    due_date: task.due_date,
                    kind: task.kind,
                    cycle_id: task.cycle_id,
                    module_id: task.module_id,
                    label_ids: task.label_ids,
                    ..base.clone()
                };
                validate_fields(&tx, &edited)?;
                db::upsert_task(&tx, &edited)?;
                record_edits(&tx, &base, &edited)?;
                if base.label_ids != edited.label_ids {
                    db::set_task_labels(&tx, &edited.id, &edited.label_ids)?;
                    let names = |ids: &[String]| -> Result<String, CoreError> {
                        let mut names = ids
                            .iter()
                            .map(|id| db::label(&tx, id).map(|label| label.name))
                            .collect::<Result<Vec<_>, _>>()?;
                        names.sort();
                        Ok(names.join(", "))
                    };
                    record(&tx, &base.id, "labels", &names(&base.label_ids)?, &names(&edited.label_ids)?)?;
                }
                if task.lane_id != base.lane_id {
                    relocate(&tx, &base, &task.lane_id, index, &orders)?;
                }
            }
            Operation::Move { base, lane_id, index, orders } => {
                check_card(&tx, project_id, &base)?;
                relocate(&tx, &base, &lane_id, index, &orders)?;
            }
            Operation::Archive { mut base } if is_host => {
                check_card(&tx, project_id, &base)?;
                base.archived_at = Some(db::now_millis());
                db::upsert_task(&tx, &base)?;
                db::delete_pin_for_item(&tx, PinKind::Task, &base.id)?;
                record(&tx, &base.id, "archived", "", "")?;
            }
            Operation::Restore { id } if is_host => {
                let mut task = db::task(&tx, &id)?;
                if task.project_id != project_id || task.archived_at.is_none() {
                    return Err(invalid());
                }
                task.archived_at = None;
                db::upsert_task(&tx, &task)?;
                record(&tx, &id, "restored", "", "")?;
            }
            _ => return Err(invalid()),
        }
        // Roll back edits to a closed project and boards too large to synchronize.
        let board = snapshot(&tx, project_id)?;
        tx.commit()?;
        Ok(board)
    }
}

fn snapshot(conn: &Connection, project_id: &str) -> Result<Value, CoreError> {
    let p = db::project(conn, project_id)?;
    if p.archived {
        return Err(CoreError::invalid("This project is archived."));
    }
    let modules: Vec<_> = db::modules(conn, Some(project_id))?
        .into_iter()
        .map(|m| json!({"id":m.id, "name":m.name, "project_id":m.project_id, "sort_order":m.sort_order}))
        .collect();
    let mut board = json!({
        "project": {"id":p.id, "name":p.name, "key":p.key, "icon":p.icon, "color":p.color},
        "lanes":db::lanes(conn,project_id)?,
        "tasks":db::tasks_in_project(conn,project_id)?,
        "labels":db::labels(conn,project_id)?,
        "modules":modules,
        "cycles":db::cycles(conn,Some(project_id))?,
    });
    let workspace = crate::workspace::view(conn, project_id, true)?;
    if let (Some(board), Value::Object(fields)) = (board.as_object_mut(), workspace) {
        board.extend(fields);
    }
    if serde_json::to_vec(&board).map_err(|_| invalid())?.len() > MAX_BOARD_SIZE {
        return Err(CoreError::invalid("The shared project exceeds the 14 MiB session limit."));
    }
    Ok(board)
}

fn invalid() -> CoreError {
    CoreError::invalid("Invalid shared project operation.")
}

fn conflict() -> CoreError {
    CoreError::invalid("This card changed. Review the latest board before saving.")
}

fn check_card(conn: &Connection, project_id: &str, base: &TaskItem) -> Result<(), CoreError> {
    if base.project_id != project_id
        || base.archived_at.is_some()
        || db::task(conn, &base.id).map_err(|_| conflict())? != *base
    {
        return Err(conflict());
    }
    Ok(())
}

fn validate_fields(conn: &Connection, task: &TaskItem) -> Result<(), CoreError> {
    if let Some(date) = &task.due_date {
        validate_date(date).map_err(|_| CoreError::invalid("Invalid due date."))?;
    }
    if let Some(id) = &task.cycle_id
        && db::cycle(conn, id).map_err(|_| invalid())?.project_id != task.project_id
    {
        return Err(invalid());
    }
    if let Some(id) = &task.module_id
        && db::module(conn, id).map_err(|_| invalid())?.project_id != task.project_id
    {
        return Err(invalid());
    }
    let mut ids = std::collections::HashSet::new();
    for id in &task.label_ids {
        if !ids.insert(id) || db::label(conn, id).map_err(|_| invalid())?.project_id != task.project_id {
            return Err(invalid());
        }
    }
    Ok(())
}

fn create(conn: &Connection, project_id: &str, draft: NewCard) -> Result<(), CoreError> {
    let lane = db::lane(conn, &draft.lane_id).map_err(|_| invalid())?;
    if lane.project_id != project_id {
        return Err(invalid());
    }
    let task = TaskItem {
        id: db::new_id(),
        project_id: project_id.to_string(),
        lane_id: lane.id,
        number: db::take_task_number(conn, project_id)?,
        title: required_text(&draft.title, "Title")?,
        notes: draft.notes,
        status: TaskStatus::Todo,
        priority: draft.priority.unwrap_or(Priority::NoPriority),
        due_date: draft.due_date,
        sort_order: conn.query_row(
            "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM task WHERE lane_id = ?1",
            [&draft.lane_id],
            |row| row.get(0),
        )?,
        created_at: db::now_millis(),
        completed_at: None,
        label_ids: draft.label_ids,
        kind: draft.kind,
        cycle_id: draft.cycle_id,
        module_id: draft.module_id,
        archived_at: None,
    }
    .with_status(lane.status);
    validate_fields(conn, &task)?;
    db::upsert_task(conn, &task)?;
    db::set_task_labels(conn, &task.id, &task.label_ids)?;
    record(conn, &task.id, "created", "", &lane.name)
}

/// The public board skips archived rows but the original move helper counts
/// them. Check both visible orders, then map the drop anchor to its real index.
fn relocate(conn: &Connection, base: &TaskItem, lane_id: &str, index: u32, orders: &Orders) -> Result<(), CoreError> {
    let lane = db::lane(conn, lane_id).map_err(|_| invalid())?;
    if lane.project_id != base.project_id {
        return Err(invalid());
    }
    let visible = db::tasks_in_project(conn, &base.project_id)?;
    for id in [base.lane_id.as_str(), lane_id] {
        let expected = orders.get(id).ok_or_else(conflict)?;
        if !visible.iter().filter(|task| task.lane_id == id).map(|task| &task.id).eq(expected) {
            return Err(conflict());
        }
    }
    let target: Vec<_> = orders[lane_id].iter().filter(|id| **id != base.id).collect();
    let at = index as usize;
    if at > target.len() {
        return Err(invalid());
    }
    let mut all = db::task_ids_in_lane(conn, lane_id)?;
    all.retain(|id| *id != base.id);
    let position = match target.get(at) {
        Some(anchor) => all.iter().position(|id| id == *anchor).ok_or_else(conflict)?,
        None => all.len(),
    };
    move_task(conn, &base.id, lane_id, u32::try_from(position).map_err(|_| invalid())?)?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{model::Lane, store::IN_MEMORY};
    use std::sync::{Arc, Barrier};

    fn fixture() -> (Arc<ProjectStore>, String, Vec<Lane>) {
        let store = ProjectStore::open(IN_MEMORY.into()).unwrap();
        let p = store.create_project("Shared".into()).unwrap().id;
        let lanes = store.lanes(p.clone()).unwrap();
        (store, p, lanes)
    }

    #[test]
    fn shared_groups_respect_scope_roles_conflicts_and_assignments() {
        let (store,p,lanes) = fixture();
        let other = store.create_project("Other".into()).unwrap();
        for collection in ["labels","modules"] {
            let mut create = json!({"kind":"group","collection":collection,"name":"Delivery"});
            if collection=="labels" { create["color"]=json!("#478DD1"); }
            let snapshot = store.shared_apply(&p, &create, false).unwrap();
            let first = snapshot[collection][0].clone();
            assert_eq!(first["name"],"Delivery");
            assert!(store.shared_apply(&p,&create,true).is_err());
            let mut rename = create.clone();
            rename["base"]=first;
            rename["name"]=json!("Release");
            assert!(store.shared_apply(&other.id,&rename,true).is_err());
            let updated=store.shared_apply(&p,&rename,false).unwrap();
            assert!(store.shared_apply(&p,&rename,true).is_err());
            let group=&updated[collection][0];
            let mut task=json!({"title":"Task","lane_id":lanes[0].id});
            if collection=="labels" {task["label_ids"]=json!([group["id"]]);}
            else {task["module_id"]=group["id"].clone();}
            let assigned=store.shared_apply(&p,&json!({"kind":"create","task":task}),false).unwrap();
            let delete=json!({"kind":"group","collection":collection,"base":group,"remove":true});
            assert!(store.shared_apply(&p,&delete,false).is_err());
            let result=store.shared_apply(&p,&delete,true).unwrap();
            assert_eq!(result[collection],json!([]));
            assert_eq!(result["tasks"].as_array().unwrap().len(),assigned["tasks"].as_array().unwrap().len());
            for t in result["tasks"].as_array().unwrap() {
                assert_eq!(t["label_ids"],json!([]));
                assert!(t["module_id"].is_null());
            }
        }
    }

    #[test]
    fn projection_keeps_only_live_cards_and_display_fields() {
        let (store, p, lanes) = fixture();
        let mut project = store.projects(false).unwrap().remove(0);
        project.notes = "private project".into();
        store.update_project(project).unwrap();
        store.create_module(p.clone(), "Visible".into(), "private description".into()).unwrap();
        let other = store.create_project("private project name".into()).unwrap();
        let outside = store.lanes(other.id).unwrap().remove(0);
        store.create_task(outside.id, "private task".into(), false).unwrap();
        let task = store.create_task(lanes[0].id.clone(), "private history".into(), false).unwrap();
        store.update_task(TaskItem { title: "Current".into(), ..task }).unwrap();
        let archived = store.create_task(lanes[0].id.clone(), "private archive".into(), false).unwrap();
        store.archive_task(archived.id).unwrap();
        let board = store.shared_snapshot(&p).unwrap();
        assert!(!board.to_string().contains("private"));
        assert!(board["project"].get("notes").is_none());
        assert!(board["modules"][0].get("description").is_none());
        assert_eq!(board["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(board["tasks"][0]["title"], "Current");
        store.set_project_archived(p.clone(), true).unwrap();
        assert!(store.shared_snapshot(&p).is_err());
        assert!(
            store
                .shared_apply(&p, &json!({"kind":"create","task":{"title":"Denied","lane_id":lanes[0].id}}), true)
                .is_err()
        );
    }

    #[test]
    fn guest_cannot_escape_project_or_use_host_actions() {
        let (store, p, lanes) = fixture();
        let other = store.create_project("Other".into()).unwrap().id;
        let lane = store.lanes(other.clone()).unwrap().remove(0);
        let a = store.create_task(lanes[0].id.clone(), "Here".into(), false).unwrap();
        let b = store.create_task(lane.id.clone(), "Away".into(), false).unwrap();
        let label = store.create_label(other.clone(), "Other".into(), "red".into()).unwrap();
        let module = store.create_module(other.clone(), "Other".into(), "".into()).unwrap();
        let cycle = store.create_cycle(other, "Other".into(), "2026-12-01".into(), "2026-12-31".into()).unwrap();
        let before = store.shared_snapshot(&p).unwrap();
        for op in [
            json!({"kind":"create","task":{"title":"Bad","lane_id":lane.id}}),
            json!({"kind":"edit","base":b,"task":b}),
            json!({"kind":"move","base":a,"lane_id":lane.id,"index":0,"orders":{(a.lane_id.clone()):[a.id],(lane.id.clone()):[b.id]}}),
            json!({"kind":"archive","base":a}),
            json!({"kind":"import_json"}),
        ] {
            assert!(store.shared_apply(&p, &op, false).is_err());
        }
        for (field, value) in [
            ("module_id", json!(module.id)),
            ("cycle_id", json!(cycle.id)),
            ("label_ids", json!([label.id])),
            ("project_id", json!(b.project_id)),
            ("id", json!(b.id)),
            ("due_date", json!("2026-02-31")),
        ] {
            let mut op = json!({"kind":"edit","base":a,"task":a});
            op["task"][field] = value;
            assert!(store.shared_apply(&p, &op, false).is_err(), "{field}");
        }
        assert_eq!(before, store.shared_snapshot(&p).unwrap());
        let archived = store.shared_apply(&p, &json!({"kind":"archive","base":a}), true).unwrap();
        assert_eq!(archived["tasks"], json!([]));
        let restore = json!({"kind":"restore","id":a.id});
        assert!(store.shared_apply(&p, &restore, false).is_err());
        let mut restored = store.shared_apply(&p, &restore, true).unwrap();
        let activity = restored["events"].as_array_mut().unwrap();
        assert!(activity.remove(0)["action"].as_str().unwrap().starts_with("restored "));
        assert!(activity.remove(0)["action"].as_str().unwrap().starts_with("archived "));
        assert_eq!(before, restored);
    }

    #[test]
    fn failed_label_insert_rolls_back_fields_number_history_and_order() {
        let (store, p, lanes) = fixture();
        let label = store.create_label(p.clone(), "One".into(), "red".into()).unwrap();
        let new = json!({"kind":"create","task":{"title":"New","lane_id":lanes[0].id,"label_ids":[label.id]}});
        let fail = || {
            store.connection().execute_batch("CREATE TEMP TRIGGER fail_labels BEFORE INSERT ON task_label BEGIN SELECT RAISE(ABORT,'injected'); END;").unwrap()
        };
        fail();
        assert!(store.shared_apply(&p, &new, false).is_err());
        store.connection().execute_batch("DROP TRIGGER fail_labels").unwrap();
        let before = store.shared_apply(&p, &new, false).unwrap();
        let task = &before["tasks"][0];
        assert_eq!(task["number"], 1);
        let another = store.create_label(p.clone(), "Two".into(), "blue".into()).unwrap();
        let id = task["id"].as_str().unwrap().to_string();
        let history = store.task_history(id.clone()).unwrap();
        let mut edit = json!({"kind":"edit","base":task,"task":task,"orders":{(lanes[0].id.clone()):[id],(lanes[1].id.clone()):[]}});
        edit["task"]["title"] = json!("Revised");
        edit["task"]["label_ids"] = json!([another.id]);
        edit["task"]["lane_id"] = json!(lanes[1].id);
        fail();
        assert!(store.shared_apply(&p, &edit, false).is_err());
        assert_eq!(store.shared_snapshot(&p).unwrap()["tasks"], before["tasks"]);
        assert_eq!(store.task_history(id.clone()).unwrap(), history);
        store.connection().execute_batch("DROP TRIGGER fail_labels").unwrap();
        let after = store.shared_apply(&p, &edit, false).unwrap();
        assert_eq!(after["tasks"][0]["lane_id"], lanes[1].id);
        assert_eq!(after["tasks"][0]["label_ids"], json!([another.id]));
        assert_eq!(after["tasks"][0]["title"], "Revised");
        assert!(store.task_history(id).unwrap().len() >= history.len() + 3);
    }

    #[test]
    fn lane_cas_ignores_archives_but_rejects_stale_order() {
        let (store, p, lanes) = fixture();
        let a = store.create_task(lanes[0].id.clone(), "A".into(), false).unwrap();
        let hidden = store.create_task(lanes[1].id.clone(), "Hidden".into(), false).unwrap();
        store.archive_task(hidden.id).unwrap();
        let b = store.create_task(lanes[1].id.clone(), "B".into(), false).unwrap();
        let mut op = json!({"kind":"move","base":a,"lane_id":lanes[1].id,"index":1,"orders":{(a.lane_id.clone()):[a.id],(b.lane_id.clone()):[b.id]}});
        let c = store.create_task(lanes[1].id.clone(), "C".into(), false).unwrap();
        assert!(store.shared_apply(&p, &op, false).is_err());
        op["orders"][&b.lane_id] = json!([b.id, c.id]);
        let board = store.shared_apply(&p, &op, false).unwrap();
        let ids: Vec<_> = board["tasks"].as_array().unwrap().iter().map(|t| t["id"].as_str().unwrap()).collect();
        assert_eq!(ids, [b.id, a.id, c.id]);
    }

    #[test]
    fn concurrent_edit_has_one_winner_and_independent_card_can_save() {
        let (store, p, lanes) = fixture();
        let a = store.create_task(lanes[0].id.clone(), "A".into(), false).unwrap();
        let b = store.create_task(lanes[1].id.clone(), "B".into(), false).unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let threads = ["X", "Y"].map(|title| {
            let store = store.clone();
            let barrier = barrier.clone();
            let p = p.clone();
            let mut op = json!({"kind":"edit","base":a,"task":a});
            op["task"]["title"] = json!(title);
            std::thread::spawn(move || {
                barrier.wait();
                store.shared_apply(&p, &op, false)
            })
        });
        let results = threads.map(|thread| thread.join().unwrap());
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert!(results.iter().find_map(|r| r.as_ref().err()).unwrap().to_string().starts_with("This card changed."));
        let mut op = json!({"kind":"edit","base":b,"task":b});
        op["task"]["title"] = json!("Independent");
        store.shared_apply(&p, &op, true).unwrap();
    }

    #[test]
    fn over_limit_snapshot_aborts_before_commit() {
        let (store, p, lanes) = fixture();
        // A short addition would push an existing project beyond the wire limit.
        let original = store.create_task(lanes[0].id.clone(), "Existing".into(), false).unwrap();
        let size = serde_json::to_vec(&store.shared_snapshot(&p).unwrap()).unwrap().len();
        let full = TaskItem { notes: "x".repeat(MAX_BOARD_SIZE - size), ..original };
        db::upsert_task(&store.connection(), &full).unwrap();
        drop(full);
        let op = json!({"kind":"create","task":{"title":"One too many","lane_id":lanes[0].id}});
        let error = store.shared_apply(&p, &op, false).unwrap_err();
        assert!(error.to_string().contains("14 MiB"));
        assert_eq!(store.shared_snapshot(&p).unwrap()["tasks"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn two_connections_allocate_distinct_numbers_and_reject_an_external_change() {
        let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("together-{}.sqlite", db::new_id()));
        let open = || ProjectStore::open(file.to_str().unwrap().to_string()).unwrap();
        let host = open();
        let external = open();
        let p = host.create_project("Paired".into()).unwrap().id;
        let lane = host.lanes(p.clone()).unwrap().remove(0);
        let barrier = Arc::new(Barrier::new(2));
        let writers = [host.clone(), external.clone()].map(|store| {
            let barrier = barrier.clone();
            let p = p.clone();
            let op = json!({"kind":"create","task":{"title":"One","lane_id":lane.id}});
            std::thread::spawn(move || {
                barrier.wait();
                store.shared_apply(&p, &op, false).unwrap();
            })
        });
        for writer in writers {
            writer.join().unwrap()
        }
        let cards = host.tasks(p.clone()).unwrap();
        assert_eq!(cards.len(), 2);
        assert_eq!((cards[0].number, cards[1].number), (1, 2));
        let stale = json!({"kind":"edit","base":cards[0],"task":cards[0]});
        external.update_task(TaskItem { title: "External".into(), ..cards[0].clone() }).unwrap();
        assert!(host.shared_apply(&p, &stale, false).is_err());
        drop(host);
        drop(external);
        let reopened = open();
        assert_eq!(reopened.shared_snapshot(&p).unwrap()["tasks"][0]["title"], "External");
        assert!(reopened.task_history(cards[0].id.clone()).unwrap().len() >= 2);
        drop(reopened);
        std::fs::remove_file(file).unwrap();
    }
}
