//! A project roster is for assignment, independent of Together access.
use crate::{CoreError, workspace};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::Value;

pub(crate) fn migrate(c: &Connection) -> Result<(), CoreError> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_person (
            project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
            name_key TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (project_id,name_key)
        );",
    )?;
    Ok(())
}

pub(crate) fn read(c: &Connection, p: &str) -> Result<Vec<String>, CoreError> {
    let mut query = c.prepare_cached("SELECT name FROM project_person WHERE project_id=? ORDER BY name_key")?;
    Ok(query.query_map([p], |row| row.get(0))?.collect::<Result<_, _>>()?)
}

fn clean(name: &str) -> Result<String, CoreError> {
    let result = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if result.is_empty() || result.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err(CoreError::invalid("Enter a name of 1 to 64 characters on one line."));
    }
    Ok(result)
}

pub(crate) fn restore(c: &Connection, p: &str, name: &str) -> Result<bool, CoreError> {
    let name = clean(name)?;
    Ok(c.execute(
        "INSERT OR IGNORE INTO project_person(project_id,name_key,name) VALUES(?,?,?)",
        params![p, name.to_lowercase(), name],
    )? == 1)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Change {
    PersonAdd { name: String },
    PersonRemove { name: String },
}

pub(crate) fn apply(c: &Connection, p: &str, op: &Value) -> Result<(), CoreError> {
    let change = Change::deserialize(op).map_err(|_| CoreError::invalid("Invalid project member change."))?;
    let action = match change {
        Change::PersonAdd { name } => {
            let name = clean(&name)?;
            if !restore(c, p, &name)? {
                return Err(CoreError::invalid("That person already belongs to this project."));
            }
            format!("added {name} to the project")
        }
        Change::PersonRemove { name } => {
            let name = clean(&name)?;
            crate::workflow::check_removal(c,p,&name)?;
            if c.execute("DELETE FROM project_person WHERE project_id=? AND name=?", params![p, name])? != 1 {
                return Err(CoreError::invalid("That person is no longer in the project."));
            }
            format!("removed {name} from the project")
        }
    };
    workspace::log(c, p, None, &action)
}
