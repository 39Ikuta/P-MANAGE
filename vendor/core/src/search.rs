use std::collections::HashMap;

use rusqlite::Connection;

use crate::db;
use crate::error::CoreError;
use crate::model::{Module, Project, TaskItem, TaskStatus};

#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize, uniffi::Record)]
pub struct SearchResults {
    pub projects: Vec<Project>,
    pub tasks: Vec<TaskItem>,
    pub modules: Vec<Module>,
}

const MAX_OTHER_RESULTS: usize = 8;

#[derive(Default)]
pub(crate) struct SearchIndex {
    version: Option<(u64, i64)>,
    projects: Vec<IndexedProject>,
}

struct IndexedProject {
    project: Project,
    name: String,
    key: String,
    notes: String,
    modules: Vec<(Module, String)>,
    tasks: Vec<IndexedTask>,
}

struct IndexedTask {
    task: TaskItem,
    id: String,
    title: String,
    notes: String,
    labels: Vec<String>,
    module: Option<String>,
}

impl SearchIndex {
    pub(crate) fn search(&mut self, conn: &Connection, query: &str, limit: u32) -> Result<SearchResults, CoreError> {
        let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
        if words.is_empty() {
            return Ok(SearchResults::default());
        }
        let version = (conn.total_changes(), conn.query_row("PRAGMA data_version", [], |row| row.get(0))?);
        if self.version != Some(version) {
            let snapshot = conn.unchecked_transaction()?;
            let projects = db::projects(&snapshot, false)?
                .into_iter()
                .map(|project| IndexedProject::load(&snapshot, project))
                .collect::<Result<Vec<_>, _>>()?;
            snapshot.commit()?;
            self.projects = projects;
            self.version = Some(version);
        }

        let mut results = SearchResults::default();
        let mut scored_tasks = Vec::new();
        for project in &self.projects {
            let in_project = |word: &str| project.name.contains(word) || project.key.contains(word);
            if results.projects.len() < MAX_OTHER_RESULTS
                && words.iter().all(|word| in_project(word) || project.notes.contains(word))
            {
                results.projects.push(project.project.clone());
            }
            for (module, text) in &project.modules {
                if results.modules.len() == MAX_OTHER_RESULTS {
                    break;
                }
                if words.iter().any(|word| text.contains(word))
                    && words.iter().all(|word| text.contains(word) || in_project(word))
                {
                    results.modules.push(module.clone());
                }
            }
            if limit > 0 {
                for task in &project.tasks {
                    if let Some(score) = task.score(&words, in_project) {
                        scored_tasks.push((score, &task.task));
                    }
                }
            }
        }
        scored_tasks.sort_by(|(a_score, a), (b_score, b)| {
            b_score.cmp(a_score).then(b.created_at.cmp(&a.created_at)).then(b.number.cmp(&a.number))
        });
        results.tasks = scored_tasks.into_iter().take(limit as usize).map(|(_, task)| task.clone()).collect();
        Ok(results)
    }
}

impl IndexedProject {
    fn load(conn: &Connection, project: Project) -> Result<Self, CoreError> {
        let name = project.name.to_lowercase();
        let key = project.key.to_lowercase();
        let notes = project.notes.to_lowercase();
        let labels: HashMap<_, _> =
            db::labels(conn, &project.id)?.into_iter().map(|label| (label.id, label.name.to_lowercase())).collect();
        let modules = db::modules(conn, Some(&project.id))?;
        let module_names: HashMap<_, _> =
            modules.iter().map(|module| (module.id.as_str(), module.name.to_lowercase())).collect();
        let tasks = db::tasks_in_project(conn, &project.id)?
            .into_iter()
            .map(|task| IndexedTask {
                id: format!("{key}-{}", task.number),
                title: task.title.to_lowercase(),
                notes: task.notes.to_lowercase(),
                labels: task.label_ids.iter().filter_map(|id| labels.get(id).cloned()).collect(),
                module: task.module_id.as_deref().and_then(|id| module_names.get(id).cloned()),
                task,
            })
            .collect();
        let modules = modules
            .into_iter()
            .map(|module| {
                let text = format!("{} {}", module.name.to_lowercase(), module.description.to_lowercase());
                (module, text)
            })
            .collect();
        Ok(Self { project, name, key, notes, modules, tasks })
    }
}

impl IndexedTask {
    fn score(&self, words: &[String], in_project: impl Fn(&str) -> bool) -> Option<u64> {
        let mut score = 0;
        let mut hits_task = false;
        for word in words {
            let word = word.as_str();
            let hit = if self.id == word {
                100
            } else if self.id.starts_with(word) && word.contains('-') {
                80
            } else if self.title.starts_with(word) {
                40
            } else if self.title.split(|c: char| !c.is_alphanumeric()).any(|part| part.starts_with(word)) {
                30
            } else if self.title.contains(word) {
                20
            } else if self.labels.iter().any(|label| label.contains(word)) {
                12
            } else if self.module.as_ref().is_some_and(|name| name.contains(word)) {
                10
            } else if self.notes.contains(word) {
                6
            } else if in_project(word) {
                1
            } else {
                return None;
            };
            hits_task |= hit > 1;
            score += hit;
        }
        hits_task.then_some(score + if self.task.status != TaskStatus::Done { 5 } else { 0 })
    }
}
