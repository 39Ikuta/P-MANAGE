//! Project activity and collaborative notes. Only the native caller chooses the
//! actor. The transport never deserializes an actor supplied by the peer.
use crate::{CoreError, ProjectStore, db, transfer};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashSet},
    io::Write,
    path::Path,
};

thread_local! {
    static ACTOR: RefCell<String> = const { RefCell::new(String::new()) };
}

pub(crate) fn actor() -> String {
    ACTOR.with_borrow(Clone::clone)
}

/// Scope the display name to one synchronous operation, including nested calls.
pub fn with_actor<T>(actor: &str, f: impl FnOnce() -> T) -> T {
    struct Restore(String);
    impl Drop for Restore {
        fn drop(&mut self) {
            ACTOR.replace(std::mem::take(&mut self.0));
        }
    }
    let _restore = Restore(ACTOR.replace(actor.trim().to_owned()));
    f()
}

pub(crate) fn migrate(c: &Connection) -> Result<(), CoreError> {
    c.execute_batch(
        "
        CREATE TABLE workspace_note (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          body TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision >= 1),
          author TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE INDEX note_project ON workspace_note(project_id,updated_at);
        CREATE TABLE task_creator (
          task_id TEXT PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE, actor TEXT NOT NULL
        );
        CREATE TABLE workspace_event (
          seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
          project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
          task_id TEXT REFERENCES task(id) ON DELETE CASCADE,
          actor TEXT NOT NULL, at INTEGER NOT NULL, action TEXT NOT NULL
        );
        CREATE INDEX event_project ON workspace_event(project_id, seq);
        CREATE INDEX event_task ON workspace_event(task_id);
    ",
    )?;
    Ok(())
}

pub(crate) fn backup_before_migration(c: &Connection, applied: usize) -> Result<(), CoreError> {
    if let Some(path) = c.path().map(Path::new)
        && path.file_name().is_some_and(|name| name.eq_ignore_ascii_case("p-manage.sqlite"))
    {
        let dir = path.with_file_name("backups");
        std::fs::create_dir_all(&dir)?;
        let version = applied.max(8) + 1;
        let target = dir.join(format!("before-workspace-v{version}-{}.sqlite", db::new_id()));
        c.execute("VACUUM INTO ?1", [target.to_string_lossy().as_ref()])?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct Note {
    id: String,
    body: String,
    revision: i64,
    author: String,
    updated_by: String,
    updated_at: i64,
}

#[derive(Serialize, Deserialize)]
struct Event {
    id: String,
    task_id: Option<String>,
    actor: String,
    at: i64,
    action: String,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Workspace {
    #[serde(default)]
    workflows: crate::workflow::Workflows,
    #[serde(default)]
    triage: BTreeMap<String, crate::triage::Record>,
    #[serde(default)]
    people: Vec<String>,
    notes: Vec<Note>,
    events: Vec<Event>,
    creators: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum NoteOp {
    NoteAdd { body: String },
    NoteEdit { id: String, revision: i64, body: String },
    NoteDelete { id: String, revision: i64 },
}

fn check_body(body: &str) -> Result<(), CoreError> {
    if body.trim().is_empty() || body.len() > 64 * 1024 {
        return Err(CoreError::invalid("Enter a note up to 64 KiB."));
    }
    Ok(())
}

pub(crate) fn apply_note(c: &Connection, p: &str, op: NoteOp) -> Result<(), CoreError> {
    let actor = ACTOR.with_borrow(Clone::clone);
    let now = db::now_millis();
    let (rows, action) = match op {
        NoteOp::NoteAdd { body } => {
            check_body(&body)?;
            (
                c.execute(
                    "INSERT INTO workspace_note (id,project_id,body,revision,author,updated_by,updated_at)
                        VALUES (?1,?2,?3,1,?4,?4,?5)",
                    params![db::new_id(), p, body, actor, now],
                )?,
                "added a workspace note",
            )
        }
        NoteOp::NoteEdit { id, revision, body } => {
            check_body(&body)?;
            (
                c.execute(
                    "UPDATE workspace_note SET body=?4,revision=revision+1,updated_by=?5,updated_at=?6
                        WHERE project_id=?1 AND id=?2 AND revision=?3",
                    params![p, id, revision, body, actor, now],
                )?,
                "edited a workspace note",
            )
        }
        NoteOp::NoteDelete { id, revision } => (
            c.execute(
                "DELETE FROM workspace_note WHERE project_id=?1 AND id=?2 AND revision=?3",
                params![p, id, revision],
            )?,
            "deleted a workspace note",
        ),
    };
    if rows != 1 {
        return Err(CoreError::invalid("This note changed. Review the latest version before saving."));
    }
    log(c, p, None, action)
}

pub(crate) fn log(c: &Connection, p: &str, task: Option<&str>, action: &str) -> Result<(), CoreError> {
    c.execute(
        "INSERT INTO workspace_event(id,project_id,task_id,actor,at,action) VALUES(?,?,?,?,?,?)",
        params![db::new_id(), p, task, ACTOR.with_borrow(Clone::clone), db::now_millis(), action],
    )?;
    Ok(())
}

/// Deliberately omit old/new text, names of labels, and other history payloads.
pub(crate) fn task_event(c: &Connection, id: &str, field: &str, old: &str, new: &str) -> Result<(), CoreError> {
    if !matches!(field, "created" | "edited" | "labels" | "status" | "reordered" | "archived" | "restored") {
        return Ok(());
    }
    let (p, key): (String, String) = c.query_row(
        "SELECT p.id,p.key||'-'||t.number FROM project p JOIN task t ON t.project_id=p.id WHERE t.id=?",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let action = match field {
        "created" => {
            let actor = ACTOR.with_borrow(Clone::clone);
            if !actor.is_empty() {
                c.execute("INSERT INTO task_creator(task_id,actor) VALUES(?,?)", params![id, actor])?;
            }
            format!("created {key}")
        }
        "status" => format!("moved {key} from {old} to {new}"),
        "edited" => format!("edited {key} · {new}"),
        "labels" => format!("updated labels on {key}"),
        "reordered" => format!("reordered {key} in {new}"),
        _ => format!("{field} {key}"),
    };
    log(c, &p, Some(id), &action)
}

fn creators(c: &Connection, p: Option<&str>, shared: bool) -> Result<BTreeMap<String, String>, CoreError> {
    let mut stmt = c.prepare_cached(
        "SELECT t.id,a.actor FROM task t JOIN task_creator a ON a.task_id=t.id
                      WHERE (?1 IS NULL OR t.project_id=?1) AND (NOT ?2 OR t.archived_at IS NULL)",
    )?;
    Ok(stmt.query_map(params![p, shared], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?)
}

fn read(c: &Connection, p: &str, shared: bool, limit: i64) -> Result<Workspace, CoreError> {
    let mut n = c.prepare_cached(
        "SELECT id,body,revision,author,updated_by,updated_at FROM workspace_note
                      WHERE project_id=? ORDER BY updated_at DESC,rowid DESC",
    )?;
    let notes = n
        .query_map([p], |r| {
            Ok(Note {
                id: r.get(0)?,
                body: r.get(1)?,
                revision: r.get(2)?,
                author: r.get(3)?,
                updated_by: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })?
        .collect::<Result<_, _>>()?;
    let mut e = c.prepare_cached(
        "SELECT e.id,e.task_id,e.actor,e.at,e.action FROM workspace_event e
            LEFT JOIN task t ON t.id=e.task_id WHERE e.project_id=?1
            AND (e.task_id IS NULL OR (t.project_id=?1 AND (NOT ?2 OR t.archived_at IS NULL)))
            ORDER BY e.seq DESC LIMIT ?3",
    )?;
    let events = e
        .query_map(params![p, shared, limit], |r| {
            Ok(Event { id: r.get(0)?, task_id: r.get(1)?, actor: r.get(2)?, at: r.get(3)?, action: r.get(4)? })
        })?
        .collect::<Result<_, _>>()?;
    Ok(Workspace { workflows:crate::workflow::read(c,p,shared)?, people: crate::people::read(c,p)?, triage: BTreeMap::new(), notes, events, creators: creators(c, Some(p), shared)? })
}

pub(crate) fn view(c: &Connection, p: &str, shared: bool) -> Result<Value, CoreError> {
    let w = read(c, p, shared, 100)?;
    let events: Vec<_> = w
        .events
        .into_iter()
        .map(|e| json!({"actor":e.actor,"at":e.at,"action":e.action,"task_id":e.task_id}))
        .collect();
    Ok(json!({"notes":w.notes,"events":events,"creators":w.creators,"people":w.people,
        "workflows":w.workflows,"reviewers":crate::credentials::enrolled(c,p)?}))
}

impl ProjectStore {
    pub(crate) fn workspace(&self, p: String, op: Option<Value>) -> Result<Value, CoreError> {
        let mut c = self.connection();
        let tx = c.transaction_with_behavior(if op.is_some() {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        })?;
        let project = db::project(&tx, &p)?;
        if let Some(op) = op {
            if project.archived {
                return Err(CoreError::invalid("This project is archived."));
            }
            if matches!(op["kind"].as_str(), Some("person_add" | "person_remove")) {
                crate::people::apply(&tx, &p, &op)?;
            } else if matches!(op["kind"].as_str(), Some("workflow" | "decision")) {
                crate::workflow::apply(&tx, &p, &op, true)?;
            } else {
                apply_note(&tx, &p, NoteOp::deserialize(op).map_err(|_| CoreError::invalid("Invalid note change."))?)?;
            }
        }
        let result = view(&tx, &p, false)?;
        tx.commit()?;
        Ok(result)
    }

    pub(crate) fn creators(&self) -> Result<Value, CoreError> {
        Ok(json!(creators(&self.connection(), None, false)?))
    }

    pub fn delete_with_backup(&self, id: &str, expected_name: &str, backup: &Path) -> Result<(), CoreError> {
        let mut c = self.connection();
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = db::project(&tx, id)?;
        if current.name != expected_name {
            return Err(CoreError::invalid("Project name changed. Confirm deletion again."));
        }
        let data = transfer::export_project(&tx, id)?;
        let mut file = std::fs::File::create_new(backup)?;
        file.write_all(data.as_bytes())?;
        file.sync_all()?;
        if tx.execute("DELETE FROM project WHERE id=?1", [id])? != 1 {
            return Err(CoreError::not_found(id));
        }
        tx.commit()?;
        Ok(())
    }
}

pub(crate) type Backup = BTreeMap<String, Workspace>;

pub(crate) fn export(c: &Connection, only: Option<&str>) -> Result<Backup, CoreError> {
    db::projects(c, true)?
        .into_iter()
        .filter(|p| only.is_none_or(|id| id == p.id))
        .map(|p| {
            let mut w = read(c, &p.id, false, -1)?;
            // Legacy reviews belong only in backups, never in live workspace snapshots.
            w.triage = crate::triage::read(c, &p.id)?;
            Ok((p.id, w))
        })
        .collect()
}

pub(crate) fn import(
    c: &Connection,
    backup: &Backup,
    projects: &[crate::Project],
    tasks: &[crate::TaskItem],
) -> Result<(), CoreError> {
    let invalid = || CoreError::import("Invalid project or task in workspace metadata.");
    for (p, w) in backup {
        if !projects.iter().any(|project| project.id == *p) {
            return Err(invalid());
        }
        let cards: HashSet<_> = tasks.iter().filter(|task| task.project_id == *p).map(|task| &task.id).collect();
        for name in &w.people {
            crate::people::restore(c, p, name)?;
        }
        crate::workflow::restore(c,p,&cards,&w.workflows)?;
        for (id, record) in &w.triage {
            if !cards.contains(id) {
                return Err(invalid());
            }
            record.restore(c, id)?;
        }
        for note in w.notes.iter().rev() {
            check_body(&note.body)?;
            if !(1..9_007_199_254_740_991).contains(&note.revision) {
                return Err(invalid());
            }
            let rows = c.execute(
                "INSERT INTO workspace_note(id,project_id,body,revision,author,updated_by,updated_at)
                   VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,revision=excluded.revision,
                   author=excluded.author,updated_by=excluded.updated_by,updated_at=excluded.updated_at
                   WHERE workspace_note.project_id=excluded.project_id",
                params![note.id, p, note.body, note.revision, note.author, note.updated_by, note.updated_at],
            )?;
            if rows != 1 {
                return Err(invalid());
            }
        }
        for (id, actor) in &w.creators {
            if !cards.contains(id) {
                return Err(invalid());
            }
            c.execute("INSERT INTO task_creator(task_id,actor) VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET actor=excluded.actor",params![id,actor])?;
        }
        for e in w.events.iter().rev() {
            if e.task_id.as_ref().is_some_and(|id| !cards.contains(id)) {
                return Err(invalid());
            }
            c.execute(
                "INSERT INTO workspace_event(id,project_id,task_id,actor,at,action)
                      VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
                params![e.id, p, e.task_id, e.actor, e.at, e.action],
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ImportMode, TaskItem, ffi};
    use std::{fs, sync::Arc};

    fn memory() -> Arc<ProjectStore> {
        ProjectStore::open(":memory:".into()).unwrap()
    }
    fn scratch() -> std::path::PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join(format!("workspace-{}", db::new_id()));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn history_keeps_each_editor_and_each_save() {
        let db = memory();
        let p = db.create_project("Finance".into()).unwrap().id;
        let mut t = db.create_task(db.lanes(p).unwrap()[0].id.clone(), "Draft".into(), false).unwrap();
        for (actor, title) in [("Alex","A"),("Alex","B"),("Cody","C")] {
            t.title = title.into();
            t = with_actor(actor, || db.update_task(t)).unwrap();
        }
        let history = ffi::call(&db, "task_history", &json!({"task_id":t.id}));
        assert_eq!(history["ok"][0]["actor"],"Cody");
        assert_eq!(history["ok"][0]["old_value"],"B");
        assert_eq!(history["ok"][1]["actor"],"Alex");
        assert_eq!(history["ok"][2]["old_value"],"Draft");
    }

    fn triage_op(id: &str) -> Value {
        json!({"kind":"triage","id":id,"revision":0,"fields":{
            "category":"reconciliation","risk":"high","stage":"assigned","owner":"Ana","reviewer":"Ben",
            "reference":"EX-12","evidence":"DOC-5","action":"Verify balance","follow_up":"2027-01-04"
        }})
    }

    #[test]
    fn retired_triage_cannot_be_written_through_local_commands() {
        let db = memory();
        let p = db.create_project("Finance".into()).unwrap().id;
        let t = db.create_task(db.lanes(p.clone()).unwrap()[0].id.clone(), "Variance".into(), false).unwrap();
        let args = json!({"project_id":p, "op":triage_op(&t.id)});
        let snapshot = || {
            let mut data: Value = serde_json::from_str(&db.export_json().unwrap()).unwrap();
            data.as_object_mut().unwrap().remove("exported_at");
            data
        };
        let before = snapshot();
        for command in ["workspace_triage", "workspace_note", "workspace_people"] {
            let response = ffi::call(&db, command, &args);
            assert!(response.get("error").is_some(), "{response}");
        }
        assert_eq!(snapshot(), before);
        assert!(ffi::call(&db, "workspace", &args)["ok"].get("triage").is_none());
    }

    #[test]
    fn retired_triage_is_unavailable_to_host_and_guest() {
        let db = memory();
        let p = db.create_project("CorPlan".into()).unwrap().id;
        let other = db.create_project("Private".into()).unwrap().id;
        let t = db.create_task(db.lanes(p.clone()).unwrap()[0].id.clone(), "Board pack".into(), false).unwrap();
        let mut op = triage_op(&t.id);
        for revision in [0,1] {
            op["revision"] = json!(revision);
            for project in [&p, &other] {
                assert!(db.shared_apply(project, &op, false).is_err());
                assert!(db.shared_apply(project, &op, true).is_err());
                assert!(db.shared_snapshot(project).unwrap().get("triage").is_none());
            }
        }
        db.archive_task(t.id.clone()).unwrap();
        assert!(db.shared_apply(&p, &op, false).is_err());
        assert!(!db.shared_snapshot(&p).unwrap().to_string().contains("DOC-5"));
    }

    #[test]
    fn legacy_triage_import_requires_independent_reviewer_and_evidence_and_valid_fields() {
        let db = memory();
        let p = db.create_project("Compliance".into()).unwrap().id;
        let t = db.create_task(db.lanes(p.clone()).unwrap()[0].id.clone(), "Filing".into(), false).unwrap();
        let mut op = triage_op(&t.id);
        op["fields"]["stage"] = json!("reviewed");
        let mut backup: Value = serde_json::from_str(&db.export_json().unwrap()).unwrap();
        for (key, value) in [("reviewer", " aNA "), ("reviewer", ""), ("owner"," "), ("evidence"," "),
                             ("risk","none"), ("category","unknown"), ("follow_up","2027-02-29"),
                             ("stage","approved"), ("reference","a\nb")] {
            let mut invalid = op.clone();
            invalid["fields"][key] = json!(value);
            backup["workspace"][&p]["triage"][&t.id] = json!({"revision":1,"fields":invalid["fields"]});
            assert!(memory().import_json(backup.to_string(), ImportMode::Merge).is_err(), "{key}");
        }
        backup["workspace"][&p]["triage"][&t.id] = json!({"revision":1,"fields":op["fields"]});
        memory().import_json(backup.to_string(), ImportMode::Merge).unwrap();
    }

    #[test]
    fn triage_backup_restores_review_and_accepts_older_workspaces() {
        let db = memory();
        let p = db.create_project("Compliance".into()).unwrap().id;
        let t = db.create_task(db.lanes(p.clone()).unwrap()[0].id.clone(), "Review".into(), false).unwrap();
        let mut original: Value = serde_json::from_str(&db.export_json().unwrap()).unwrap();
        let record = json!({"revision":2,"fields":triage_op(&t.id)["fields"]});
        original["workspace"][&p]["triage"][&t.id] = record.clone();
        let copy = memory();
        copy.import_json(original.to_string(), ImportMode::Merge).unwrap();
        let view = copy.shared_snapshot(&p).unwrap();
        assert!(view.get("triage").is_none());
        assert!(!view.to_string().contains("DOC-5"));
        assert!(copy.workspace(p.clone(), None).unwrap().get("triage").is_none());
        copy.shared_apply(&p, &json!({"kind":"person_add","name":"Kris"}), true).unwrap();
        let backup = copy.export_json().unwrap();
        let restored: Value = serde_json::from_str(&backup).unwrap();
        assert_eq!(restored["workspace"][&p]["triage"][&t.id], record);
        let mut legacy: Value = serde_json::from_str(&backup).unwrap();
        legacy["workspace"][&p].as_object_mut().unwrap().remove("triage");
        legacy["version"] = json!(9);
        memory().import_json(legacy.to_string(), ImportMode::Merge).unwrap();
    }

    #[test]
    fn people_project_roster_is_scoped_to_project_host_managed_and_backed_up() {
        let db = memory();
        let p = db.create_project("Operations".into()).unwrap().id;
        let private = db.create_project("Private".into()).unwrap().id;
        let add = |name: &str| json!({"kind":"person_add","name":name});
        let local = |op: Value| with_actor("Ana", || ffi::call(&db,"workspace_people",&json!({"project_id":p,"op":op})));
        let result = local(add("  Jo  Santos "));
        assert_eq!(result["ok"]["people"], json!(["Jo Santos"]), "{result}");
        assert_eq!(result["ok"]["events"][0]["actor"], "Ana");
        for name in ["jo SANTOS", " ", "A\nB", &"x".repeat(65)] {
            assert!(local(add(name))["error"].is_object(), "{name}");
        }
        assert!(db.shared_apply(&p, &add("Ben"), false).is_err());
        let board = db.shared_apply(&p, &add("Ben"), true).unwrap();
        assert_eq!(board["people"], json!(["Ben","Jo Santos"]));
        assert_eq!(db.shared_snapshot(&private).unwrap()["people"], json!([]));
        let copy = memory();
        copy.import_json(db.export_json().unwrap(), ImportMode::Replace).unwrap();
        assert_eq!(copy.shared_snapshot(&p).unwrap()["people"],board["people"]);
        let remove = json!({"kind":"person_remove","name":"Ben"});
        assert!(db.shared_apply(&p,&remove,false).is_err());
        assert_eq!(local(remove)["ok"]["people"],json!(["Jo Santos"]));
    }

    #[test]
    fn v8_backup_is_readable_and_absent_authors_stay_unknown() {
        let dir = scratch();
        let path = dir.join("p-manage.sqlite");
        let open = || ProjectStore::open(path.to_string_lossy().to_string());
        let db = open().unwrap();
        let p = db.create_project("Legacy".into()).unwrap().id;
        let lane = db.lanes(p.clone()).unwrap()[0].clone();
        db.create_task(lane.id, "Legacy task".into(), false).unwrap();
        db.connection().execute_batch("DROP TABLE workspace_note; DROP TABLE workspace_event; DROP TABLE task_creator; PRAGMA user_version=8;").unwrap();
        drop(db);
        let backups = dir.join("backups");
        fs::write(&backups, "not a folder").unwrap();
        assert!(open().is_err());
        fs::remove_file(&backups).unwrap();
        let db = open().unwrap();
        let state = db.shared_snapshot(&p).unwrap();
        assert_eq!(state["tasks"][0]["title"], "Legacy task");
        assert_eq!(state["creators"], json!({}));
        assert_eq!(state["events"], json!([]));
        drop(db);
        drop(open().unwrap());
        let files: Vec<_> = fs::read_dir(&backups).unwrap().map(|file| file.unwrap().path()).collect();
        assert_eq!(files.len(), 1);
        assert!(files[0].file_name().unwrap().to_string_lossy().starts_with("before-workspace-v9-"));
        let prior = Connection::open(&files[0]).unwrap();
        let version: i64 = prior.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        let title: String = prior.query_row("SELECT title FROM task", [], |r| r.get(0)).unwrap();
        assert_eq!(version, 8);
        assert_eq!(title, "Legacy task");
        drop(prior);
        fs::remove_file(&files[0]).unwrap();
        fs::remove_dir(backups).unwrap();
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn notes_share_across_local_and_guest_with_scoped_revisions() {
        let db = memory();
        let p = db.create_project("Shared".into()).unwrap().id;
        let other = db.create_project("Personal".into()).unwrap().id;
        let local =
            |op: Value| with_actor("Ana", || ffi::call(&db, "workspace_note", &json!({"project_id":p,"op":op})));
        let first = local(json!({"kind":"note_add","body":"obsolete note"}));
        let id = &first["ok"]["notes"][0]["id"];
        assert_eq!(first["ok"]["notes"][0]["author"], "Ana");
        assert_eq!(local(json!({"kind":"note_add","body":"second"}))["ok"]["notes"].as_array().unwrap().len(), 2);
        let edit = json!({"kind":"note_edit","body":"revised","id":id,"revision":1});
        assert!(db.shared_apply(&other, &edit, false).is_err());
        for bad in [
            json!({"kind":"note_add","actor":"spoofed","body":"test"}),
            json!({"kind":"note_add","body":"  "}),
            json!({"kind":"note_add","body":"x".repeat(65537)}),
            json!({"kind":"note_delete","revision":0,"id":id}),
        ] {
            assert!(db.shared_apply(&p, &bad, false).is_err());
        }
        let result = with_actor("Ben", || db.shared_apply(&p, &edit, false)).unwrap();
        let note = result["notes"].as_array().unwrap().iter().find(|n| n["id"] == *id).unwrap();
        assert_eq!(note["author"], "Ana");
        assert_eq!(note["updated_by"], "Ben");
        assert_eq!(note["revision"], 2);
        assert!(!result.to_string().contains("obsolete note"));
        assert_eq!(result["events"][0]["actor"], "Ben");
        assert!(local(edit)["error"]["message"].as_str().unwrap().starts_with("This note changed."));
        let del = json!({"kind":"note_delete","id":id,"revision":2});
        let deleted = local(del.clone());
        assert_eq!(deleted["ok"]["events"][0]["action"], "deleted a workspace note");
        assert!(!db.shared_snapshot(&p).unwrap().to_string().contains("revised"));
        assert!(db.shared_apply(&p, &del, false).is_err());
    }

    #[test]
    fn attribution_activity_and_shared_scope() {
        let db = memory();
        let p = db.create_project("Office".into()).unwrap();
        let lanes = db.lanes(p.id.clone()).unwrap();
        let key = format!("{}-1", p.key);
        let first =
            with_actor("Ana", || db.create_task(lanes[0].id.clone(), "secret former title".into(), false)).unwrap();
        let id = first.id.clone();
        let other = with_actor("Ben", || {
            db.shared_apply(&p.id, &json!({"kind":"create","task":{"lane_id":lanes[0].id,"title":"Guest task"}}), false)
        })
        .unwrap();
        let other_id = other["tasks"][1]["id"].as_str().unwrap();
        assert_eq!(other["creators"][other_id], "Ben");
        let label = db.create_label(p.id.clone(), "Red".into(), "red".into()).unwrap();
        with_actor("Ben", || {
            db.update_task(TaskItem { title: "new".into(), ..first }).unwrap();
            db.set_task_labels(id.clone(), vec![label.id]).unwrap();
            db.move_task(id.clone(), lanes[0].id.clone(), 1).unwrap();
            db.move_task(id.clone(), lanes[1].id.clone(), 0).unwrap();
        });
        let current = db.shared_snapshot(&p.id).unwrap();
        assert!(!current.to_string().contains("secret former title"));
        assert_eq!(current["creators"][&id], "Ana");
        assert_eq!(current["events"][0]["actor"], "Ben");
        for (i, action) in [
            format!("moved {key} from Backlog to To Do"),
            format!("reordered {key} in Backlog"),
            format!("updated labels on {key}"),
            format!("edited {key} · title"),
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(current["events"][i]["action"], *action);
        }
        db.archive_task(id.clone()).unwrap();
        let shared = db.shared_snapshot(&p.id).unwrap();
        assert!(shared["creators"].get(&id).is_none());
        assert!(!shared["events"].to_string().contains(&id));
        let local = ffi::call(&db, "workspace", &json!({"project_id":p.id}));
        assert_eq!(local["ok"]["events"][0]["actor"], "");
        assert_eq!(local["ok"]["events"][0]["action"], format!("archived {key}"));
        assert_eq!(ffi::call(&db, "creators", &json!({}))["ok"][&id], "Ana");
        db.restore_task(id.clone()).unwrap();
        assert_eq!(db.shared_snapshot(&p.id).unwrap()["events"][0]["action"], format!("restored {key}"));
    }

    #[test]
    fn confirmed_deletion_requires_fresh_name_and_exclusive_restorable_backup() {
        let dir = scratch();
        let path = dir.join("before.json");
        let db = memory();
        let p = db.create_project("Office".into()).unwrap();
        let q = db.create_project("Private".into()).unwrap();
        let lane = db.lanes(p.id.clone()).unwrap()[0].id.clone();
        with_actor("Ana", || {
            db.create_task(lane, "Card".into(), false).unwrap();
            db.workspace(p.id.clone(), Some(json!({"kind":"note_add","body":"Meeting notes"}))).unwrap();
        });
        let before = db.shared_snapshot(&p.id).unwrap();
        assert!(db.delete_with_backup(&p.id, "stale", &path).is_err());
        assert!(!path.exists());
        fs::write(&path, "existing").unwrap();
        assert!(db.delete_with_backup(&p.id, &p.name, &path).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "existing");
        fs::remove_file(&path).unwrap();
        assert_eq!(db.shared_snapshot(&p.id).unwrap(), before);
        db.delete_with_backup(&p.id, &p.name, &path).unwrap();
        assert!(db.shared_snapshot(&p.id).is_err());
        assert!(db.shared_snapshot(&q.id).is_ok());
        for table in ["workspace_event", "workspace_note", "task_creator"] {
            let rows: i64 =
                db.connection().query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap();
            assert_eq!(rows, 0);
        }
        let backup = fs::read_to_string(&path).unwrap();
        assert!(!backup.contains("Private"));
        db.import_json(backup, ImportMode::Merge).unwrap();
        assert_eq!(db.shared_snapshot(&p.id).unwrap(), before);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn shadow_merge_preserves_authors_limits_feed_and_retains_full_history() {
        let db = memory();
        let p = db.create_project("Test".into()).unwrap().id;
        let lane = db.lanes(p.clone()).unwrap()[0].id.clone();
        let old = with_actor("Blake", || db.create_task(lane.clone(), "Original".into(), false)).unwrap();
        for _ in 0..101 {
            log(&db.connection(), &p, None, "added a workspace note").unwrap();
        }
        with_actor("Ana", || db.workspace(p.clone(), Some(json!({"kind":"note_add","body":"Original note"})))).unwrap();
        let before = db.export_project_json(p.clone()).unwrap();
        let shadow = memory();
        shadow.import_json(before.clone(), ImportMode::Replace).unwrap();
        let new = with_actor("Ben", || shadow.create_task(lane, "Reviewed".into(), false)).unwrap();
        let prepared = shadow.export_project_json(p.clone()).unwrap();
        db.merge_project_if_unchanged(&p, &before, &prepared).unwrap();
        let applied = db.shared_snapshot(&p).unwrap();
        assert_eq!(applied["notes"][0]["body"], "Original note");
        assert_eq!(applied["creators"][&old.id], "Blake");
        assert_eq!(applied["creators"][&new.id], "Ben");
        assert_eq!(applied["events"].as_array().unwrap().len(), 100);
        assert_eq!(applied["events"][0]["actor"], "Ben");
        let mut file: Value = serde_json::from_str(&db.export_json().unwrap()).unwrap();
        assert_eq!(file["workspace"][&p]["events"].as_array().unwrap().len(), 104);
        file["workspace"][&p]["events"][0]["task_id"] = json!("foreign");
        assert!(db.import_json(file.to_string(), ImportMode::Replace).is_err());
        assert_eq!(applied, db.shared_snapshot(&p).unwrap());
        file.as_object_mut().unwrap().remove("workspace");
        file["version"] = json!(8);
        db.import_json(file.to_string(), ImportMode::Replace).unwrap();
        assert_eq!(db.creators().unwrap(), json!({}));
    }
}
