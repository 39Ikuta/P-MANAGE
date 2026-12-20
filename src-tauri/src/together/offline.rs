//! Local-only browse commands and a guest cache. Replication uses the same protected
//! rows as host history. A file becomes visible only after the complete hash matches.
use super::{
    Result, chat,
    history::{CHUNK, History},
    identity::{protect, unprotect},
    name, random, text,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const CACHE: &str = "together-offline.sqlite";
const STORAGE: &str = "Cannot read or save local chat history.";
const INVALID: &str = "Invalid chat history update.";
const LIMIT: usize = 350 * 1024;

pub(super) struct Replica {
    directory: PathBuf,
    thread: Option<History>,
    project: String,
    archive: String,
    after: String,
    partial: Option<(Value, Vec<u8>)>,
}

impl Replica {
    pub(super) fn new(directory: PathBuf) -> Self {
        Self {
            directory,
            thread: None,
            project: String::new(),
            archive: String::new(),
            after: String::new(),
            partial: None,
        }
    }

    pub(super) fn cursor(&self) -> Value {
        if self.thread.is_none() {
            return Value::Null;
        }
        let offset = self.partial.as_ref().map_or(0, |(_, data)| data.len());
        json!({"archive":self.archive,"after":self.after,"offset":offset})
    }

    fn establish(&mut self, batch: &Value, host_name: &str) -> Result<()> {
        let archive = text(batch, "archive")?;
        let project = text(batch, "projectId")?;
        let title = text(batch, "project")?;
        if archive.len() != 64
            || !archive
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            || project.is_empty()
            || project.len() > 1024
            || title.len() > 4096
            || !batch["cursor"].is_null()
            || !batch["items"].as_array().is_some_and(Vec::is_empty)
            || batch["done"] != false
        {
            return Err(INVALID.into());
        }
        let host = name(host_name)?;
        std::fs::create_dir_all(&self.directory).map_err(|_| STORAGE)?;
        let db = Connection::open(self.directory.join(CACHE)).map_err(|_| STORAGE)?;
        // Guest project keys are scoped to this database. No board data is copied.
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS project(id TEXT PRIMARY KEY,name TEXT NOT NULL DEFAULT '')",
        )
        .map_err(|_| STORAGE)?;
        History::schema(&db)?;
        db.execute("INSERT OR IGNORE INTO project(id) VALUES(?)", [project])
            .map_err(|_| STORAGE)?;
        let context = protect(
            &serde_json::to_vec(
                &json!({"project":title,"peer":host,"projectId":project,"binding":archive}),
            )
            .map_err(|_| STORAGE)?,
        )?;
        db.execute(
            "INSERT INTO together_archive(project_id,peer,id,context) VALUES(?,?,?,?)
            ON CONFLICT(project_id,peer) DO UPDATE SET context=excluded.context",
            params![project, archive, random()?, context],
        )
        .map_err(|_| STORAGE)?;
        let after=db.query_row("SELECT message_id FROM together_chat WHERE project_id=? AND peer=? ORDER BY seq DESC LIMIT 1",
            params![project,archive],|r|r.get::<_,String>(0)).optional().map_err(|_|STORAGE)?.unwrap_or_default();
        self.thread = Some(History::bind(db, project, archive)?);
        self.project = project.into();
        self.archive = archive.into();
        self.after = after;
        Ok(())
    }

    pub(super) fn accept(&mut self, batch: &Value, host_name: &str) -> Result<bool> {
        if batch.to_string().len() >= LIMIT {
            return Err(INVALID.into());
        }
        if self.thread.is_none() {
            self.establish(batch, host_name)?;
            return Ok(false);
        }
        if batch["archive"] != self.archive
            || batch["projectId"] != self.project
            || batch["cursor"] != self.cursor()
        {
            return Err(INVALID.into());
        }
        let done = batch["done"].as_bool().ok_or(INVALID)?;
        let items = batch["items"].as_array().ok_or(INVALID)?;
        if items.len() > 24 || (items.is_empty() && !done) {
            return Err(INVALID.into());
        }
        let thread = self.thread.as_mut().ok_or(STORAGE)?;
        for item in items {
            let view = &item["message"];
            chat::validate_saved(view)?;
            if view.get("taskId").is_some() || view.get("taskKey").is_some() {
                if !view["file"].is_object()
                    || ["taskId", "taskKey"].iter().any(|&k| {
                        view[k].as_str().is_none_or(|s| {
                            s.is_empty() || s.len() > 256 || s.chars().any(char::is_control)
                        })
                    })
                {
                    return Err(INVALID.into());
                }
            }
            if view["restored"] != true || view.to_string().len() > 12 * 1024 {
                return Err(INVALID.into());
            }
            let id = text(view, "id")?;
            if let Some(file) = view.get("file") {
                if items.len() != 1 {
                    return Err(INVALID.into());
                }
                let size = file["size"].as_u64().ok_or(INVALID)? as usize;
                let (meta, bytes) = self
                    .partial
                    .get_or_insert_with(|| (view.clone(), Vec::new()));
                if *meta != *view
                    || item["offset"].as_u64() != Some(bytes.len() as u64)
                    || bytes.len() >= size
                {
                    return Err(INVALID.into());
                }
                let chunk = STANDARD.decode(text(item, "data")?).map_err(|_| INVALID)?;
                if chunk.len() != CHUNK.min(size - bytes.len()) {
                    return Err(INVALID.into());
                }
                bytes.extend_from_slice(&chunk);
                if bytes.len() != size {
                    if done {
                        return Err(INVALID.into());
                    }
                    return Ok(false);
                }
                let (_, complete) = self.partial.take().ok_or(INVALID)?;
                let sha: String = Sha256::digest(&complete)
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect();
                if file["sha256"] != sha {
                    return Err("File integrity check failed. Reconnect to retry.".into());
                }
                thread.append(view, Some(&complete), CHUNK)?;
            } else {
                if self.partial.is_some() || item.get("data").is_some() {
                    return Err(INVALID.into());
                }
                thread.append(view, None, CHUNK)?;
            }
            self.after = id.into();
        }
        if done && self.partial.is_some() {
            return Err(INVALID.into());
        }
        Ok(done)
    }
}

fn local_db(directory: &Path, host: bool) -> Result<Option<Connection>> {
    let path = directory.join(if host { "p-manage.sqlite" } else { CACHE });
    if !path.try_exists().map_err(|_| STORAGE)? {
        return Ok(None);
    }
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|_| STORAGE)?;
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='together_chat')",[],|r|r.get::<_,bool>(0)).map_err(|_|STORAGE)?{return Ok(None)}
    History::schema(&db)?;
    if host {
        // Assign stable opaque thread IDs to pre-0.4.7 histories on first local browse.
        let mut stmt=db.prepare("SELECT DISTINCT m.project_id,m.peer FROM together_chat m
                WHERE NOT EXISTS (SELECT 1 FROM together_archive a WHERE a.project_id=m.project_id AND a.peer=m.peer)").map_err(|_|STORAGE)?;
        let missing = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|_| STORAGE)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|_| STORAGE)?;
        for (project, peer) in missing {
            db.execute(
                "INSERT OR IGNORE INTO together_archive(project_id,peer,id) VALUES(?,?,?)",
                params![project, peer, random()?],
            )
            .map_err(|_| STORAGE)?;
        }
    }
    Ok(Some(db))
}

fn list(db: &Connection, host: bool, out: &mut Vec<Value>) -> Result<()> {
    let mut stmt=db.prepare("SELECT a.id,a.project_id,a.peer,a.context,p.name,m.seq,m.message_id,m.payload
      FROM together_archive a JOIN project p ON p.id=a.project_id
      JOIN together_chat m ON m.seq=(SELECT MAX(seq) FROM together_chat WHERE project_id=a.project_id AND peer=a.peer)").map_err(|_|STORAGE)?;
    let mut rows = stmt.query([]).map_err(|_| STORAGE)?;
    while let Some(row) = rows.next().map_err(|_| STORAGE)? {
        let id: String = row.get(0).map_err(|_| STORAGE)?;
        let project: String = row.get(1).map_err(|_| STORAGE)?;
        let binding: String = row.get(2).map_err(|_| STORAGE)?;
        let context: Option<Vec<u8>> = row.get(3).map_err(|_| STORAGE)?;
        let title: String = row.get(4).map_err(|_| STORAGE)?;
        let bytes: Vec<u8> = row.get(7).map_err(|_| STORAGE)?;
        let packet: Value = serde_json::from_slice(&unprotect(&bytes)?).map_err(|_| STORAGE)?;
        let view = &packet["message"];
        if packet["project"] != project
            || packet["peer"] != binding
            || view["id"] != row.get::<_, String>(6).map_err(|_| STORAGE)?
        {
            return Err(STORAGE.into());
        }
        chat::validate_saved(view)?;
        let (project_name, peer) = if let Some(data) = context {
            let labels: Value = serde_json::from_slice(&unprotect(&data)?).map_err(|_| STORAGE)?;
            if labels["projectId"] != project || labels["binding"] != binding {
                return Err(STORAGE.into());
            }
            (
                if host {
                    json!(title)
                } else {
                    labels["project"].clone()
                },
                labels["peer"].clone(),
            )
        } else {
            let peer = if view["fromHost"] == false {
                view["author"].clone()
            } else {
                json!(format!(
                    "Guest · {}",
                    binding.chars().take(8).collect::<String>()
                ))
            };
            (json!(title), peer)
        };
        out.push(json!({"id":id,"project":project_name,"projectId":project,"peer":peer,"host":host,"at":view["at"]}));
    }
    Ok(())
}

pub(super) fn request(directory: &Path, req: &Value) -> Result<Value> {
    let action = text(req, "action")?;
    let mut out = Vec::new();
    for host in [true, false] {
        let Some(db) = local_db(directory, host)? else {
            continue;
        };
        if action == "offline_list" {
            list(&db, host, &mut out)?;
            continue;
        }
        if action != "offline_chat" {
            return Err(INVALID.into());
        }
        let id = text(req, "id")?;
        let pair = db
            .query_row(
                "SELECT project_id,peer FROM together_archive WHERE id=?",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|_| STORAGE)?;
        let Some((project, peer)) = pair else {
            continue;
        };
        let history = History::bind(db, &project, &peer)?;
        let op = &req["op"];
        return match text(op, "kind")? {
            kind @ ("feed" | "chat_before") => {
                let before = if kind == "chat_before" {
                    Some(text(op, "before")?)
                } else {
                    None
                };
                let (messages, more) = history.page(before)?;
                Ok(
                    json!({"id":id,"epoch":id,"messages":messages,"revision":0,"saved":true,"more":more,"restored":true}),
                )
            }
            "file_read" => {
                let offset = op["offset"]
                    .as_u64()
                    .filter(|&n| n < 10 * 1024 * 1024 && n % CHUNK as u64 == 0)
                    .ok_or(INVALID)?;
                let data = history.read_chunk(text(op, "id")?, offset as usize, host, CHUNK)?;
                Ok(json!({"data":STANDARD.encode(data)}))
            }
            "task_files" => history.task_files(text(op, "taskId")?),
            _ => Err(INVALID.into()),
        };
    }
    if action != "offline_list" {
        return Err("Conversation unavailable.".into());
    }
    out.sort_by_key(|r| std::cmp::Reverse(r["at"].as_i64()));
    Ok(Value::Array(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (PathBuf, History) {
        let dir = std::env::temp_dir().join(format!("pmt-archive-{}", random().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Connection::open(dir.join("p-manage.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE project(id TEXT PRIMARY KEY,name TEXT NOT NULL);
          INSERT INTO project VALUES ('project-a','Board A'),('project-b','Board B')",
        )
        .unwrap();
        let h = History::bind(db, "project-a", "peer-a").unwrap();
        (dir, h)
    }

    fn fetch(h: &History, replica: &mut Replica) -> Result<bool> {
        let batch = h.sync(&replica.cursor(), "Board A", "Guest")?;
        assert!(batch.to_string().len() < LIMIT);
        replica.accept(&batch, "Host")
    }

    #[test]
    fn offline_recovers_prior_host_threads_and_syncs_only_the_admitted_pair() {
        let (dir, mut h) = fixture();
        for n in 0..102 {
            h.append(&json!({"id":random().unwrap(),"text":format!("previous {n}"),"author":"Former guest",
                "at":n,"fromHost":false,"restored":false}),None,CHUNK).unwrap();
        }
        h.conn.execute_batch("DROP TABLE together_archive").unwrap();
        let list = json!({"action":"offline_list"});
        let saved = request(&dir, &list).unwrap();
        assert_eq!(saved[0]["peer"], "Former guest");
        assert_eq!(saved[0]["project"], "Board A");
        let archive = saved[0]["id"].clone();
        let mut guest = Replica::new(dir.join("guest"));
        assert!(!fetch(&h, &mut guest).unwrap());
        assert_eq!(guest.cursor()["archive"], archive);
        for (project, peer) in [("project-a", "peer-b"), ("project-b", "peer-a")] {
            let other = History::open(&dir, project, peer).unwrap();
            other.sync(&Value::Null, "Other", "Guest").unwrap();
            assert!(other.sync(&guest.cursor(), "Other", "Guest").is_err());
        }
        for _ in 0..4 {
            assert!(!fetch(&h, &mut guest).unwrap());
        }
        assert!(fetch(&h, &mut guest).unwrap());
        drop(guest);
        let local = dir.join("guest");
        let rows = request(&local, &list).unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["peer"], "Host");
        let thread = rows[0]["id"].clone();
        let feed = request(
            &local,
            &json!({"action":"offline_chat","id":thread,"op":{"kind":"feed"}}),
        )
        .unwrap();
        assert_eq!(feed["messages"][0]["text"], "previous 2");
        let older=request(&local,&json!({"action":"offline_chat","id":thread,"op":{"kind":"chat_before","before":feed["messages"][0]["id"]}})).unwrap();
        assert_eq!(older["messages"][0]["text"], "previous 0");
        assert!(!local.join("p-manage.sqlite").exists());
    }

    #[test]
    fn verify_before_publishing_and_resume_from_completed_messages() {
        let (dir, mut host) = fixture();
        let local = dir.join("guest");
        let bytes = vec![123u8; CHUNK + 7];
        let hash: String = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let id = "a".repeat(32);
        let view = json!({"id":id,"author":"Guest","at":1,"fromHost":false,"restored":false,
            "file":{"name":"photo.bin","size":bytes.len(),"sha256":hash},"taskId":"card","taskKey":"A-1"});
        host.append(&view, Some(&bytes), CHUNK).unwrap();
        assert_eq!(
            host.read_chunk(&id, CHUNK, false, CHUNK).unwrap(),
            &bytes[CHUNK..]
        );
        let mut replica = Replica::new(local.clone());
        assert!(!fetch(&host, &mut replica).unwrap());
        assert!(!fetch(&host, &mut replica).unwrap());
        let mut final_chunk = host.sync(&replica.cursor(), "Board A", "Guest").unwrap();
        final_chunk["items"][0]["data"] = json!(STANDARD.encode([0u8; 7]));
        assert!(replica.accept(&final_chunk, "Host").is_err());
        assert_eq!(
            request(&local, &json!({"action":"offline_list"})).unwrap(),
            json!([])
        );
        drop(replica);
        let mut replica = Replica::new(local.clone());
        assert!(!fetch(&host, &mut replica).unwrap());
        assert!(!fetch(&host, &mut replica).unwrap());
        assert!(fetch(&host, &mut replica).unwrap());
        drop(replica);
        let mut replica = Replica::new(local.clone());
        assert!(!fetch(&host, &mut replica).unwrap());
        assert_eq!(
            host.sync(&replica.cursor(), "Board A", "Guest").unwrap()["items"],
            json!([])
        );
        let list = request(&local, &json!({"action":"offline_list"})).unwrap();
        let read = |op: Value| {
            request(
                &local,
                &json!({"action":"offline_chat","id":list[0]["id"],"op":op}),
            )
            .unwrap()
        };
        assert_eq!(
            read(json!({"kind":"task_files","taskId":"card"}))["messages"][0]["id"],
            id
        );
        assert_eq!(
            read(json!({"kind":"file_read","id":id,"offset":CHUNK}))["data"],
            STANDARD.encode(&bytes[CHUNK..])
        );
    }
}
