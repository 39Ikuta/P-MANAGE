//! A host's persistent conversation is keyed by the selected project and the
//! authenticated peer identity. Content and filenames are protected, including
//! inside SQLite's journal. File chunks are independent for bounded-size reads.
use super::{
    Result,
    identity::{protect, unprotect},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OpenFlags, params};
pub(super) const CHUNK: usize = 196_608;
use serde_json::{Value, json};
use std::path::Path;

const STORAGE: &str = "Could not access saved chat on the host.";
const UNAVAILABLE: &str = "Message or attachment unavailable.";

pub(super) struct History {
    pub(super) conn: Connection,
    project: String,
    peer: String,
    // Earlier rows were saved before this admission. They may have been
    // authored under a different display name, but not by a different peer.
    cutoff: i64,
}

impl History {
    pub(super) fn open(directory: &Path, project: &str, peer: &str) -> Result<Self> {
        if project.is_empty() || peer.is_empty() {
            return Err(STORAGE.into());
        }
        let conn = Connection::open_with_flags(
            directory.join("p-manage.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )
        .map_err(|_| STORAGE)?;
        Self::bind(conn, project, peer)
    }

    pub(super) fn schema(conn: &Connection) -> Result<()> {
        conn.execute_batch(
            "
          PRAGMA foreign_keys=ON;
          PRAGMA busy_timeout=5000;
          CREATE TABLE IF NOT EXISTS together_archive(
            project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
            peer TEXT NOT NULL, id TEXT NOT NULL UNIQUE, context BLOB,
            PRIMARY KEY(project_id,peer)
          ) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS together_chat(
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
            peer TEXT NOT NULL, message_id TEXT NOT NULL,
            payload BLOB NOT NULL,
            UNIQUE(project_id,peer,message_id)
          );
          CREATE INDEX IF NOT EXISTS together_chat_page ON together_chat(project_id,peer,seq);
          CREATE TABLE IF NOT EXISTS together_chat_chunk(
            message_seq INTEGER NOT NULL REFERENCES together_chat(seq) ON DELETE CASCADE,
            position INTEGER NOT NULL, payload BLOB NOT NULL,
            PRIMARY KEY(message_seq,position)
          ) WITHOUT ROWID;",
        )
        .map_err(|_| STORAGE)?;
        Ok(())
    }

    pub(super) fn bind(conn: Connection, project: &str, peer: &str) -> Result<Self> {
        Self::schema(&conn)?;
        let cutoff=conn.query_row(
          "SELECT COALESCE((SELECT MAX(seq) FROM together_chat WHERE project_id=?1 AND peer=?2),0)
             FROM project WHERE id=?1",
          params![project,peer],|r|r.get(0)).map_err(|_|STORAGE)?;
        Ok(Self {
            conn,
            project: project.into(),
            peer: peer.into(),
            cutoff,
        })
    }

    pub(super) fn contains(&self, id: &str) -> Result<bool> {
        self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM together_chat WHERE project_id=?1 AND peer=?2 AND message_id=?3)",
            params![self.project,self.peer,id],|r|r.get(0)).map_err(|_|STORAGE.into())
    }

    pub(super) fn append(
        &mut self,
        view: &Value,
        file: Option<&[u8]>,
        chunk_size: usize,
    ) -> Result<()> {
        // Include the binding in the protected data as well as the index.
        let packet = json!({"project":self.project,"peer":self.peer,"message":view});
        let payload =
            protect(&serde_json::to_vec(&packet).map_err(|_| STORAGE)?).map_err(|_| STORAGE)?;
        let tx = self.conn.transaction().map_err(|_| STORAGE)?;
        tx.execute(
            "INSERT INTO together_chat(project_id,peer,message_id,payload) VALUES(?,?,?,?)",
            params![
                self.project,
                self.peer,
                view["id"].as_str().ok_or(STORAGE)?,
                payload
            ],
        )
        .map_err(|_| STORAGE)?;
        if let Some(file) = file {
            let seq = tx.last_insert_rowid();
            let mut insert = tx
                .prepare_cached(
                    "INSERT INTO together_chat_chunk(message_seq,position,payload) VALUES(?,?,?)",
                )
                .map_err(|_| STORAGE)?;
            for (index, chunk) in file.chunks(chunk_size).enumerate() {
                // Bind the chunk to this metadata row and position. Swapping
                // ciphertexts between two valid conversations must fail closed.
                let mut block = Vec::with_capacity(16 + chunk.len());
                block.extend_from_slice(&seq.to_le_bytes());
                block.extend_from_slice(&((index * chunk_size) as u64).to_le_bytes());
                block.extend_from_slice(chunk);
                let bytes = protect(&block).map_err(|_| STORAGE)?;
                insert
                    .execute(params![seq, (index * chunk_size) as i64, bytes])
                    .map_err(|_| STORAGE)?;
            }
        }
        tx.commit().map_err(|_| STORAGE.into())
    }

    pub(super) fn message(&self, seq: i64, id: &str, payload: &[u8]) -> Result<Value> {
        let packet: Value = serde_json::from_slice(&unprotect(payload).map_err(|_| STORAGE)?)
            .map_err(|_| STORAGE)?;
        if packet["project"] != self.project
            || packet["peer"] != self.peer
            || packet["message"]["id"] != id
        {
            return Err(STORAGE.into());
        }
        let mut view = packet["message"].clone();
        view["restored"] = json!(seq <= self.cutoff);
        super::chat::validate_saved(&view)?;
        Ok(view)
    }

    pub(super) fn page(&self, before: Option<&str>) -> Result<(Vec<Value>, bool)> {
        let end=match before{
            None=>i64::MAX,
            Some(id)=>self.conn.query_row(
                "SELECT seq FROM together_chat WHERE project_id=?1 AND peer=?2 AND message_id=?3",
                params![self.project,self.peer,id],|r|r.get(0)).map_err(|_|UNAVAILABLE)?,
        };
        let mut stmt=self.conn.prepare_cached(
            "SELECT seq,message_id,payload FROM together_chat WHERE project_id=?1 AND peer=?2 AND seq<?3
                ORDER BY seq DESC LIMIT 101").map_err(|_|STORAGE)?;
        let mut rows = stmt
            .query(params![self.project, self.peer, end])
            .map_err(|_| STORAGE)?;
        let mut messages = Vec::with_capacity(100);
        let mut more = false;
        while let Some(r) = rows.next().map_err(|_| STORAGE)? {
            if messages.len() == 100 {
                more = true;
                break;
            }
            let seq = r.get(0).map_err(|_| STORAGE)?;
            let id: String = r.get(1).map_err(|_| STORAGE)?;
            let payload: Vec<u8> = r.get(2).map_err(|_| STORAGE)?;
            messages.push(self.message(seq, &id, &payload)?);
        }
        messages.reverse();
        Ok((messages, more))
    }

    pub(super) fn read_chunk(
        &self,
        id: &str,
        offset: usize,
        host: bool,
        chunk_size: usize,
    ) -> Result<Vec<u8>> {
        let (seq,meta,encoded):(i64,Vec<u8>,Vec<u8>)=self.conn.query_row(
            "SELECT m.seq,m.payload,c.payload FROM together_chat m JOIN together_chat_chunk c ON c.message_seq=m.seq
             WHERE m.project_id=?1 AND m.peer=?2 AND m.message_id=?3 AND c.position=?4",
            params![self.project,self.peer,id,offset as i64],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(|_|UNAVAILABLE)?;
        let view = self.message(seq, id, &meta)?;
        if seq > self.cutoff && view["fromHost"] == host && !view["taskId"].is_string() {
            return Err(UNAVAILABLE.into());
        }

        let mut bytes = unprotect(&encoded).map_err(|_| STORAGE)?;
        if bytes.len() < 16
            || bytes[..8] != seq.to_le_bytes()
            || bytes[8..16] != (offset as u64).to_le_bytes()
        {
            return Err(STORAGE.into());
        }
        bytes.drain(..16);
        let size = view["file"]["size"].as_u64().ok_or(STORAGE)? as usize;
        if offset >= size || bytes.len() != chunk_size.min(size - offset) {
            return Err(STORAGE.into());
        }
        Ok(bytes)
    }

    pub(super) fn task_files(&self, task: &str) -> Result<Value> {
        if task.is_empty() {
            return Err(UNAVAILABLE.into());
        }
        let mut result = Vec::new();
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT seq,message_id,payload FROM together_chat m
             WHERE project_id=?1 AND peer=?2 AND EXISTS (
               SELECT 1 FROM together_chat_chunk c WHERE c.message_seq=m.seq AND c.position=0
             ) ORDER BY seq DESC",
            )
            .map_err(|_| STORAGE)?;
        let mut rows = stmt
            .query(params![self.project, self.peer])
            .map_err(|_| STORAGE)?;
        while let Some(row) = rows.next().map_err(|_| STORAGE)? {
            let id: String = row.get(1).map_err(|_| STORAGE)?;
            let data: Vec<u8> = row.get(2).map_err(|_| STORAGE)?;
            let view = self.message(row.get(0).map_err(|_| STORAGE)?, &id, &data)?;
            if view["taskId"] == task && view["file"].is_object() {
                result.push(view);
                if result.len() == 100 {
                    break;
                }
            }
        }
        Ok(json!({"messages":result,"more":false}))
    }

    // Only the authenticated history binding determines the project and peer.
    // Cursors are opaque message IDs, never global database sequence numbers.
    pub(super) fn sync(
        &self,
        cursor: &Value,
        project_name: &str,
        guest_name: &str,
    ) -> Result<Value> {
        if cursor.is_null() {
            let context = protect(
                &serde_json::to_vec(
                    &json!({"peer":guest_name,"projectId":self.project,"binding":self.peer}),
                )
                .map_err(|_| STORAGE)?,
            )?;
            self.conn
                .execute(
                    "INSERT INTO together_archive(project_id,peer,id,context) VALUES(?,?,?,?)
                 ON CONFLICT(project_id,peer) DO UPDATE SET context=excluded.context",
                    params![self.project, self.peer, super::random()?, context],
                )
                .map_err(|_| STORAGE)?;
        }
        let archive: String = self
            .conn
            .query_row(
                "SELECT id FROM together_archive WHERE project_id=? AND peer=?",
                params![self.project, self.peer],
                |r| r.get(0),
            )
            .map_err(|_| STORAGE)?;
        let mut batch = json!({"archive":archive,"projectId":self.project,"project":project_name,"items":[],"done":false,"cursor":cursor});
        if cursor.is_null() {
            return Ok(batch);
        }
        if cursor["archive"] != archive || cursor.as_object().is_none_or(|c| c.len() != 3) {
            return Err(UNAVAILABLE.into());
        }
        let after = cursor["after"]
            .as_str()
            .filter(|id| id.len() <= 64)
            .ok_or(UNAVAILABLE)?;
        let offset = cursor["offset"]
            .as_u64()
            .filter(|&n| n < 10 * 1024 * 1024 && n % CHUNK as u64 == 0)
            .ok_or(UNAVAILABLE)? as usize;
        let start: i64 = if after.is_empty() {
            0
        } else {
            self.conn
                .query_row(
                    "SELECT seq FROM together_chat WHERE project_id=? AND peer=? AND message_id=?",
                    params![self.project, self.peer, after],
                    |r| r.get(0),
                )
                .map_err(|_| UNAVAILABLE)?
        };
        let mut stmt=self.conn.prepare_cached(
            "SELECT seq,message_id,payload FROM together_chat WHERE project_id=? AND peer=? AND seq>? ORDER BY seq LIMIT 31"
        ).map_err(|_|STORAGE)?;
        let mut rows = stmt
            .query(params![self.project, self.peer, start])
            .map_err(|_| STORAGE)?;
        let mut items = Vec::new();
        let mut done = true;
        while let Some(r) = rows.next().map_err(|_| STORAGE)? {
            if items.len() == 24 {
                done = false;
                break;
            }
            let id: String = r.get(1).map_err(|_| STORAGE)?;
            let data: Vec<u8> = r.get(2).map_err(|_| STORAGE)?;
            let mut view = self.message(r.get(0).map_err(|_| STORAGE)?, &id, &data)?;
            view["restored"] = json!(true);
            if view["file"].is_object() {
                if !items.is_empty() {
                    done = false;
                    break;
                }
                // Replicas include both directions, including the local sender's own file.
                let bytes = self.read_chunk(&id, offset, view["fromHost"] == false, CHUNK)?;
                let last =
                    offset + bytes.len() == view["file"]["size"].as_u64().ok_or(STORAGE)? as usize;
                items.push(json!({"message":view,"offset":offset,"data":STANDARD.encode(bytes)}));
                done = last && rows.next().map_err(|_| STORAGE)?.is_none();
                break;
            }
            if offset != 0 {
                return Err(UNAVAILABLE.into());
            }
            items.push(json!({"message":view}));
        }
        if items.is_empty() && offset != 0 {
            return Err(UNAVAILABLE.into());
        }
        batch["items"] = Value::Array(items);
        batch["done"] = json!(done);
        if batch.to_string().len() >= 350 * 1024 {
            return Err(STORAGE.into());
        }
        Ok(batch)
    }
}
