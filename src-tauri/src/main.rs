#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::{path::PathBuf, sync::{Arc, Mutex}};
use openboard_core::ProjectStore;
use serde_json::{json, Value};
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use p_manage_ai::{AiService, Provider};

mod together;
mod wire;

#[derive(Clone)]
struct AppStore { store: Arc<ProjectStore>, directory: PathBuf, operations: Arc<Mutex<()>> }

fn backup(store: &Arc<ProjectStore>, directory: &std::path::Path, prefix: &str) -> Result<(), String> {
    let folder = directory.join("backups");
    std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    let name = if prefix == "daily" { chrono::Local::now().format("%Y-%m-%d").to_string() }
               else { chrono::Local::now().format("%Y-%m-%d-%H%M%S-%f").to_string() };
    let path = folder.join(format!("{prefix}-{name}.json"));
    if path.exists() { return Ok(()); }
    let data = store.export_json().map_err(|e| e.to_string())?;
    let temp = path.with_extension("tmp");
    std::fs::write(&temp, data).map_err(|e| e.to_string())?;
    std::fs::rename(temp, path).map_err(|e| e.to_string())
}

// Enrollment is deliberately outside the network operation dispatcher.
#[tauri::command]
async fn reviewer_enroll(
    project_id: String, name: String, password: String, previous: String, actor: Option<String>,
    sessions: tauri::State<'_, together::Sessions>, state: tauri::State<'_, AppStore>,
) -> Result<(), String> {
    let sessions = sessions.inner().clone();
    let state = state.inner().clone();
    let password = zeroize::Zeroizing::new(password);
    let previous = zeroize::Zeroizing::new(previous);
    tauri::async_runtime::spawn_blocking(move || {
        let _access = sessions.store_access("reviewer_enroll", &json!({"project_id":project_id}), false)?;
        let _guard = state.operations.lock().map_err(|_| "Workspace is busy.")?;
        backup(&state.store, &state.directory, "daily")?;
        let actor = actor.as_deref().map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= 32 && !s.chars().any(char::is_control))
            .unwrap_or("Local user");
        openboard_core::with_actor(actor, || state.store.enroll_reviewer(&project_id, &name, &password, &previous))
            .map_err(|e| e.to_string())
    }).await.map_err(|_| "Reviewer enrollment was interrupted.".to_string())?
}

#[tauri::command]
async fn store_call(method: String, args: Value, actor: Option<String>, sessions: tauri::State<'_, together::Sessions>, state: tauri::State<'_, AppStore>) -> Result<Value, String> {
    let sessions = sessions.inner().clone();
    if method == "delete_project" {
        return Err("Delete this project from Project settings and confirm in the native dialog.".into());
    }
    let store = state.store.clone();
    let directory = state.directory.clone();
    let operations = state.operations.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Read methods never touch the backup; mutations preserve the start-of-day state.
        let reads = ["workspace", "creators", "projects", "tasks", "lanes", "labels", "modules", "cycles", "pins", "task_history", "archived_tasks", "search", "search_tasks", "data_version", "export_json", "export_project_json", "suggest_project_key"];
        let read = reads.contains(&method.as_str());
        let _access = sessions.store_access(&method, &args, read)?;
        let _guard = operations.lock().map_err(|_| "Workspace is busy.")?;
        if !read {
            backup(&store, &directory, if method == "import_json" { "before-import" } else { "daily" })?;
        }
        let name = actor.as_deref().unwrap_or("Local user").trim();
        let name = if name.is_empty() || name.chars().count() > 32 || name.chars().any(char::is_control) {
            "Local user"
        } else { name };
        let result = openboard_core::with_actor(name, || openboard_core::ffi::call(&store, &method, &args));
        if let Some(error) = result.get("error") { Err(error["message"].as_str().unwrap_or("Store operation failed").to_string()) }
        else { Ok(result["ok"].clone()) }
    }).await.map_err(|e| e.to_string())?
}

// Only a local owner can reach this confirmation. No dialog response is accepted from JS.
#[tauri::command]
async fn delete_project(
    project_id: String,
    window: tauri::WebviewWindow,
    sessions: tauri::State<'_, together::Sessions>,
    state: tauri::State<'_, AppStore>,
) -> Result<bool, String> {
    let sessions = sessions.inner().clone();
    let db = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        sessions.confirm_delete(&db, &project_id, |name, hosting| {
            let sharing = if hosting { " This will also end the live session." } else { "" };
            window.dialog()
                .message(format!("Delete “{name}” and all its work items, workspace notes, activity, saved chats and shared files?{sharing}\n\nThis cannot be undone in the app. The project backup excludes saved chats and shared files."))
                .parent(&window)
                .title("Delete project space")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom("Delete project".into(), "Cancel".into()))
                .blocking_show()
        })
    }).await.map_err(|_| "Could not confirm project deletion.".to_string())?
}

#[tauri::command]
fn app_info(state: tauri::State<'_, AppStore>) -> Value {
    json!({ "name": "p-manage", "version": env!("CARGO_PKG_VERSION"), "developer": "Developed by: PNSLAI Dev Team", "data_directory": state.directory })
}

#[tauri::command]
async fn ai_status(state: tauri::State<'_, Arc<AiService>>) -> Result<serde_json::Value, String> {
    serde_json::to_value(state.status()?).map_err(|_| "Cannot read AI connection status.".into())
}
#[tauri::command]
async fn ai_save_connection(provider: Provider, key: Option<String>, model: String, state: tauri::State<'_, Arc<AiService>>) -> Result<serde_json::Value, String> {
    serde_json::to_value(state.save(provider,key,model)?).map_err(|_| "Cannot read AI connection status.".into())
}
#[tauri::command]
async fn ai_remove_connection(provider: Provider, state: tauri::State<'_, Arc<AiService>>) -> Result<serde_json::Value, String> {
    serde_json::to_value(state.remove(provider)?).map_err(|_| "Cannot read AI connection status.".into())
}
#[tauri::command]
async fn ai_models(provider: Provider, state: tauri::State<'_, Arc<AiService>>) -> Result<Vec<String>, String> { state.models(provider).await }
#[tauri::command]
async fn ai_test_connection(provider: Provider, state: tauri::State<'_, Arc<AiService>>) -> Result<Value, String> { state.test(provider).await }
#[tauri::command]
async fn ai_propose(provider: Provider, project_id: String, request: String, state: tauri::State<'_, Arc<AiService>>) -> Result<serde_json::Value, String> {
    serde_json::to_value(state.propose(provider,project_id,request).await?).map_err(|_| "Cannot return the AI proposal.".into())
}
#[tauri::command]
async fn ai_apply(plan_id: String, sessions: tauri::State<'_, together::Sessions>, state: tauri::State<'_, Arc<AiService>>) -> Result<Value, String> {
    let sessions = sessions.inner().clone();
    let service=state.inner().clone();tauri::async_runtime::spawn_blocking(move|| {
        let _local = sessions.local()?;
        openboard_core::with_actor("AI assistant", || service.apply(plan_id))
    }).await.map_err(|_| "AI action was interrupted.".to_string())?
}
#[tauri::command]
async fn ai_discard(plan_id: String, state: tauri::State<'_, Arc<AiService>>) -> Result<(), String> { state.discard(plan_id) }

#[tauri::command]
async fn together(request: Value, sessions: tauri::State<'_, together::Sessions>, state: tauri::State<'_, AppStore>) -> Result<Value,String> {
    sessions.request(state.inner().clone(), request).await
}

fn main() {
    let builder = tauri::Builder::default().manage(together::Sessions::default());
    #[cfg(not(feature = "loopback-qa"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") { let _ = window.unminimize(); let _ = window.set_focus(); }
        }));
    builder.plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            // An explicit process environment override isolates QA and portable workspaces.
            let directory = match std::env::var_os("P_MANAGE_DATA_DIR") {
                Some(path) => PathBuf::from(path),
                None => app.path().app_data_dir()?,
            };
            std::fs::create_dir_all(&directory)?;
            let store = ProjectStore::open(directory.join("p-manage.sqlite").to_string_lossy().to_string())?;
            backup(&store, &directory, "daily").map_err(std::io::Error::other)?;
            let operations=Arc::new(Mutex::new(()));
            let ai=AiService::new(store.clone(),directory.clone(),operations.clone()).map_err(std::io::Error::other)?;
            app.manage(Arc::new(ai));
            app.manage(AppStore { store, directory, operations });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![together, delete_project, store_call, reviewer_enroll, app_info, ai_status, ai_save_connection, ai_remove_connection, ai_models, ai_test_connection, ai_propose, ai_apply, ai_discard])
        .run(tauri::generate_context!())
        .expect("Unable to start p-manage");
}
