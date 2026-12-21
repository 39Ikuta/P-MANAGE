//! Local reviewer enrollment. Password hashes never enter a board snapshot or JSON transfer.
use crate::{CoreError, ProjectStore, db, workspace};
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

pub(crate) fn migrate(c: &Connection) -> Result<(), CoreError> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS reviewer_key (
        project_id TEXT NOT NULL, name_key TEXT NOT NULL, verifier TEXT NOT NULL,
        PRIMARY KEY(project_id,name_key),
        FOREIGN KEY(project_id,name_key) REFERENCES project_person(project_id,name_key) ON DELETE CASCADE
    );",
    )?;
    Ok(())
}

pub(crate) fn enrolled(c: &Connection, p: &str) -> Result<Vec<String>, CoreError> {
    let mut stmt = c.prepare_cached(
        "SELECT name FROM project_person JOIN reviewer_key USING(project_id,name_key)
        WHERE project_id=? ORDER BY name_key",
    )?;
    Ok(stmt.query_map([p], |r| r.get(0))?.collect::<Result<_, _>>()?)
}

// Process-local limits also survive a rejected transaction and session reconnection.
type Attempts = HashMap<(String, String), (u8, Instant)>;
static ATTEMPTS: LazyLock<Mutex<Attempts>> = LazyLock::new(Mutex::default);
pub(crate) fn verify(c: &Connection, p: &str, name: &str, password: &str) -> Result<(), CoreError> {
    let fail = || CoreError::invalid("Reviewer password did not match.");
    if password.len() > 512 {
        return Err(fail());
    }
    let encoded: String = c
        .query_row(
            "SELECT verifier FROM reviewer_key JOIN project_person USING(project_id,name_key)
        WHERE project_id=? AND name=?",
            params![p, name],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(fail)?;
    let key = (p.to_owned(), name.to_owned());
    let mut attempts = ATTEMPTS.lock().map_err(|_| fail())?;
    attempts.retain(|_, v| v.1.elapsed() < Duration::from_secs(60));
    if attempts.get(&key).is_some_and(|v| v.0 >= 5) {
        return Err(CoreError::invalid("Too many attempts. Try again in one minute."));
    }
    let parsed = PasswordHash::new(&encoded).map_err(|_| fail())?;
    if Argon2::default().verify_password(password.as_bytes(), &parsed).is_err() {
        attempts.entry(key).or_insert((0, Instant::now())).0 += 1;
        return Err(fail());
    }
    attempts.remove(&key);
    Ok(())
}

impl ProjectStore {
    /// Local host only. A roster name or session display name is insufficient to rotate a secret.
    pub fn enroll_reviewer(&self, p: &str, name: &str, password: &str, previous: &str) -> Result<(), CoreError> {
        if !(12..=128).contains(&password.chars().count()) || password.trim().chars().count() < 12 {
            return Err(CoreError::invalid("Choose a reviewer password of 12 to 128 characters."));
        }
        if name.chars().count() > 32 {
            return Err(CoreError::invalid("Reviewer names must fit the 32-character profile name."));
        }
        let mut c = self.connection();
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if db::project(&tx, p)?.archived {
            return Err(CoreError::invalid("This project is archived."));
        }
        let key: String = tx
            .query_row("SELECT name_key FROM project_person WHERE project_id=? AND name=?", params![p, name], |r| {
                r.get(0)
            })
            .optional()?
            .ok_or_else(|| CoreError::invalid("Choose an existing project member."))?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM reviewer_key WHERE project_id=? AND name_key=?)",
            params![p, key],
            |r| r.get(0),
        )?;
        if exists {
            verify(&tx, p, name, previous)?;
        }
        let fail = || CoreError::invalid("Could not set reviewer password.");
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| fail())?;
        let salt = SaltString::encode_b64(&bytes).map_err(|_| fail())?;
        let encoded = Argon2::default().hash_password(password.as_bytes(), &salt).map_err(|_| fail())?.to_string();
        tx.execute(
            "INSERT INTO reviewer_key(project_id,name_key,verifier) VALUES (?,?,?)
            ON CONFLICT(project_id,name_key) DO UPDATE SET verifier=excluded.verifier",
            params![p, key, encoded],
        )?;
        let verb = if exists { "changed reviewer credentials for" } else { "enrolled reviewer" };
        workspace::log(&tx, p, None, &format!("{verb} {name}"))?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ffi;
    use serde_json::json;

    #[test]
    fn project_reviewer_requires_current_secret_and_exports_no_credentials() {
        let db = ProjectStore::open(":memory:".into()).unwrap();
        let p = db.create_project("Audit".into()).unwrap().id;
        let key = "reviewer test credential";
        let rotate = "reviewer test replacement";
        let enroll = |new: &str, previous: &str| db.enroll_reviewer(&p, "Alex", new, previous);
        assert!(enroll(key, "").is_err());
        let member = json!({"project_id":p,"op":{"kind":"person_add","name":"Alex"}});
        assert!(ffi::call(&db, "workspace_people", &member).get("ok").is_some());
        assert!(enroll("short", "").is_err());
        enroll(key, "").unwrap();
        assert!(enroll(rotate, "").is_err());
        assert!(enroll(rotate, "wrong credential").is_err());
        enroll(rotate, key).unwrap();
        {
            let c = db.connection();
            assert!(verify(&c, &p, "Alex", key).is_err());
            assert!(verify(&c, &p, "Alex", rotate).is_ok());
            assert!(verify(&c, "other", "Alex", rotate).is_err());
        }
        let exported = db.export_json().unwrap();
        assert!(!exported.contains("reviewer test") && !exported.contains("$argon2"));
        let copy = ProjectStore::open(":memory:".into()).unwrap();
        copy.import_json(exported, crate::ImportMode::Replace).unwrap();
        assert!(enrolled(&copy.connection(), &p).unwrap().is_empty());
        let remove = json!({"project_id":p,"op":{"kind":"person_remove","name":"Alex"}});
        assert!(ffi::call(&db, "workspace_people", &remove).get("ok").is_some());
        assert!(enrolled(&db.connection(), &p).unwrap().is_empty());
    }
}
