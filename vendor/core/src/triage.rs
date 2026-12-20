use crate::{CoreError, db, workspace};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub(crate) fn migrate(c: &Connection) -> Result<(), CoreError> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS task_triage (
            task_id TEXT PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL CHECK (revision > 0), fields TEXT NOT NULL
        );",
    )?;
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Fields {
    category: String,
    risk: String,
    stage: String,
    owner: String,
    reviewer: String,
    reference: String,
    evidence: String,
    action: String,
    follow_up: String,
}

impl Fields {
    fn validate(&self) -> Result<(), CoreError> {
        if !matches!(
            self.category.as_str(),
            "plan" | "kpi" | "board" | "filing" | "control" | "finding" | "reconciliation" | "liquidity" | "credit"
        ) || !matches!(self.risk.as_str(), "low" | "medium" | "high" | "critical")
            || !matches!(self.stage.as_str(), "assigned" | "review" | "escalated" | "reviewed")
        {
            return Err(CoreError::invalid("Choose a valid work type, risk and review stage."));
        }
        for (value, limit) in
            [(&self.owner, 64), (&self.reviewer, 64), (&self.reference, 80), (&self.evidence, 80), (&self.action, 240)]
        {
            if value.chars().count() > limit || value.chars().any(char::is_control) {
                return Err(CoreError::invalid("Use short single-line triage fields."));
            }
        }
        if !self.follow_up.is_empty() {
            if self.follow_up.len() != 10 {
                return Err(CoreError::invalid("Enter a follow-up date."));
            }
            crate::model::validate_date(&self.follow_up)?;
        }
        if self.owner.trim().is_empty() {
            return Err(CoreError::invalid("Enter a work owner."));
        }
        if self.owner.trim().to_lowercase() == self.reviewer.trim().to_lowercase() {
            return Err(CoreError::invalid("Choose a reviewer different from the owner."));
        }
        if matches!(self.stage.as_str(), "review" | "reviewed") && self.reviewer.trim().is_empty() {
            return Err(CoreError::invalid("Name the independent reviewer."));
        }
        if self.stage == "reviewed" && self.evidence.trim().is_empty() {
            return Err(CoreError::invalid("Record an evidence reference before marking reviewed."));
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Record {
    revision: i64,
    fields: Fields,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Change {
    Triage { id: String, revision: i64, fields: Fields },
}

impl Record {
    pub(crate) fn restore(&self, c: &Connection, id: &str) -> Result<(), CoreError> {
        self.fields.validate()?;
        if !(1..9_007_199_254_740_991).contains(&self.revision) {
            return Err(CoreError::import("Invalid triage revision."));
        }
        let body = serde_json::to_string(&self.fields).map_err(|_| CoreError::import("Invalid triage fields."))?;
        c.execute(
            "INSERT INTO task_triage VALUES (?,?,?) ON CONFLICT(task_id)
                   DO UPDATE SET revision=MAX(task_triage.revision+1,excluded.revision),fields=excluded.fields",
            params![id, self.revision, body],
        )?;
        Ok(())
    }
}

pub(crate) fn apply(c: &Connection, p: &str, op: &Value) -> Result<(), CoreError> {
    let Change::Triage { id, revision, fields } =
        Change::deserialize(op).map_err(|_| CoreError::invalid("Invalid triage record."))?;
    let t = db::task(c, &id)?;
    if t.project_id != p || t.archived_at.is_some() {
        return Err(CoreError::invalid("Select an active work item in this project."));
    }
    fields.validate()?;
    let body = serde_json::to_string(&fields).map_err(|_| CoreError::invalid("Invalid triage fields."))?;
    let rows = if revision == 0 {
        c.execute("INSERT OR IGNORE INTO task_triage VALUES (?,1,?)", params![id, body])?
    } else {
        c.execute(
            "UPDATE task_triage SET fields=?, revision=revision+1 WHERE task_id=? AND revision=?",
            params![body, id, revision],
        )?
    };
    if rows != 1 {
        return Err(CoreError::invalid("Triage changed. Reopen the item to review the latest record."));
    }
    let key = db::project(c, p)?.key;
    workspace::log(
        c,
        p,
        Some(&id),
        &format!("updated triage for {key}-{} · {} · {} risk", t.number, fields.stage, fields.risk),
    )
}

pub(crate) fn read(c: &Connection, p: &str, shared: bool) -> Result<BTreeMap<String, Record>, CoreError> {
    let mut query = c.prepare_cached(
        "SELECT task_id,revision,fields FROM task_triage JOIN task ON task.id=task_id
         WHERE task.project_id=? AND (NOT ? OR task.archived_at IS NULL)",
    )?;
    let mut rows = query.query(params![p, shared])?;
    let mut result = BTreeMap::new();
    while let Some(row) = rows.next()? {
        let fields = serde_json::from_str(&row.get::<_, String>(2)?)
            .map_err(|_| CoreError::invalid("Could not read triage fields."))?;
        result.insert(row.get(0)?, Record { revision: row.get(1)?, fields });
    }
    Ok(result)
}
