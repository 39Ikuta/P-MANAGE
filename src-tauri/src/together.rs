//! One host-authoritative project per session. Never dispatch remote method names.
use super::{AppStore, wire};
use wire::Network;
use openboard_core::CoreError;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    net::Ipv4Addr,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant, SystemTime},
};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot},
    time::{sleep, timeout},
};
use zeroize::{Zeroize, Zeroizing};

mod chat;
mod history;
mod offline;
mod identity;
mod client;
mod routes;
use routes::{parse_invite, route_matches, routed};
mod server;
#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, String>;
const GRACE: Duration = Duration::from_secs(60);
const LOST: Duration = Duration::from_secs(15);
const ENDED: &str = "Session ended. Check the board before repeating an unconfirmed save.";
const BUSY: &str = "Finish your current session first.";
const NET: &str = "Check the selected Wi-Fi or Ethernet connection. For different subnets, use a fresh private invite.";
const INVALID: &str = "Invalid or incompatible Together invite.";

fn random() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Secure random source unavailable.")?;
    Ok(bytes.iter().map(|v| format!("{v:02x}")).collect())
}
fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().ok_or_else(|| format!("Missing {key}."))
}
fn name(s: &str) -> Result<String> {
    let n = s.trim();
    if !(1..=32).contains(&n.chars().count()) || n.chars().any(char::is_control) {
        return Err("Choose a name of 1–32 characters.".into());
    }
    Ok(n.to_owned())
}
fn networks() -> Result<Vec<Network>> {
    #[cfg(any(test, feature = "loopback-qa"))]
    {
        let mut net = Network::loopback();
        #[cfg(test)]
        {
            // A second loopback source in the other /25 exercises host-side admission.
            net.mask = Ipv4Addr::new(255, 255, 255, 128);
        }
        net.public = cfg!(feature = "loopback-qa") && std::env::var_os("PMT_QA_PUBLIC").is_some();
        #[cfg(feature = "loopback-qa")]
        if let Ok(role) = std::env::var("PMT_QA_SUBNET") {
            net.mask = Ipv4Addr::new(255, 255, 255, 128);
            if role == "guest" {
                net.addr = Ipv4Addr::new(127, 0, 0, 129);
            }
        }
        return Ok(vec![net]);
    }
    #[cfg(not(any(test, feature = "loopback-qa")))]
    wire::networks()
}
// Trust applies to one selected Windows network and this operation only.
fn selected_networks(req: &Value, mut nets: Vec<Network>) -> Result<Vec<Network>> {
    if nets.is_empty() {
        return Err("No local connection found. Connect to Wi-Fi or Ethernet and retry.".into());
    }
    if let Some(token) = req["network"].as_str() {
        nets.retain(|n| n.token() == token);
        if nets.is_empty() {
            return Err("Connection changed. Refresh the network list and try again.".into());
        }
        if nets[0].public && req["trust"] != true {
            return Err("Confirm you trust this network for this session.".into());
        }
    } else {
        nets.retain(|n| !n.public);
    }
    if nets.is_empty() {
        return Err("Confirm you trust this network for this session.".into());
    }
    Ok(nets)
}
fn on_link((ip, mask): (Ipv4Addr, Ipv4Addr), peer: Ipv4Addr) -> bool {
    let mask = u32::from(mask);
    let addr = u32::from(peer);
    (peer.is_private() || (cfg!(any(test, feature = "loopback-qa")) && peer.is_loopback()))
        && mask != 0
        && (u32::from(ip) & mask) == (addr & mask)
        && addr & !mask != !mask
        && addr & !mask != 0
}

#[derive(Clone, Default)]
pub(super) struct Sessions(Arc<Mutex<Room>>);
#[derive(Default)]
pub(super) struct Room {
    generation: u64,
    session: Option<Session>,
    notice: String,
}
struct Session {
    name: String,
    seq: u64,
    snapshot: Value,
    activity: String,
    editing: Option<(String, Instant)>,
    side: Side,
    stop: Option<oneshot::Sender<()>>,
}
enum Side {
    Host(Box<Host>),
    Client(Client),
}
struct Host {
    db: AppStore,
    project: String,
    alias: String,
    invite: Zeroizing<String>,
    code: String,
    archived: Value,
    seat: Option<Seat>,
    pending: Option<(String, oneshot::Sender<bool>)>,
    closed: bool,
    version: i64,
    notice: String,
}
struct Seat {
    // One challenge per approval. Resuming the same seat preserves its verified chat.
    challenge: String,
    chat: chat::Chat,
    name: String,
    token: String,
    previous: Option<String>,
    connection: u64,
    disconnected: Option<Instant>,
    editing: String,
    receipts: HashMap<String, ([u8; 32], Option<String>)>,
}
struct Client {
    chat: Value,
    mode: &'static str,
    peer: String,
    editing: String,
    tx: mpsc::Sender<Save>,
}
struct Save {
    id: String,
    op: Value,
    done: oneshot::Sender<Result<Value>>,
}

impl Session {
    fn host(&mut self) -> Result<&mut Host> {
        match &mut self.side {
            Side::Host(h) => Ok(h),
            _ => Err("Host only.".into()),
        }
    }
    fn editing(&self) -> &str {
        self.editing
            .as_ref()
            .filter(|(_, t)| t.elapsed() < Duration::from_secs(12))
            .map_or("", |(s, _)| s)
    }
    fn status(&self, seq: Option<u64>) -> Value {
        let mut s = json!({"name":self.name,"seq":self.seq,"activity":self.activity});
        let changed = seq != Some(self.seq);
        if changed && !self.snapshot.is_null() {
            s["snapshot"] = self.snapshot.clone()
        }
        match &self.side {
            Side::Host(h) => {
                s["mode"] = json!("hosting");
                s["alias"] = json!(h.alias);
                s["invite"] = json!(h.invite.as_str());
                s["code"] = json!(h.code);
                s["closed"] = json!(h.closed);
                if changed {
                    s["archived"] = h.archived.clone()
                }
                if let Some((n, _)) = &h.pending {
                    s["pending"] = json!(n)
                }
                if let Some(seat) = &h.seat {
                    s["peer"] = json!(seat.name);
                    s["peerOnline"] = json!(seat.disconnected.is_none());
                    s["editing"] = json!(seat.editing);
                    if seat.disconnected.is_some() {
                        s["notice"] = json!("Guest disconnected · seat reserved for 60 seconds.")
                    }
                }
                if s.get("notice").is_none() && !h.notice.is_empty() {
                    s["notice"] = json!(h.notice)
                }
            }
            Side::Client(c) => {
                s["mode"] = json!(c.mode);
                s["peer"] = json!(c.peer);
                s["peerOnline"] = json!(c.mode == "guest");
                s["editing"] = json!(c.editing);
            }
        }
        s
    }
    fn publish(&mut self, snapshot: Value, activity: String) {
        self.seq += 1;
        self.snapshot = snapshot;
        self.activity = activity;
    }
    fn add_chat(&self, out: &mut Value, known: &Value) {
        let unchanged = |epoch:&str, revision:u64| {
            known["epoch"].as_str() == Some(epoch) && known["revision"].as_u64() == Some(revision)
        };
        match &self.side {
            Side::Host(h) => {
                if let Some(seat) = &h.seat {
                    let chat = &seat.chat;
                    if !chat.epoch().is_empty() && !unchanged(chat.epoch(), chat.revision()) {
                        out["chat"] = chat.feed();
                    }
                }
            }
            Side::Client(c) => {
                if let (Some(epoch), Some(rev)) = (c.chat["epoch"].as_str(), c.chat["revision"].as_u64()) {
                    if !unchanged(epoch,rev) || known["sync"] != c.chat["sync"] {
                        out["chat"] = c.chat.clone();
                    }
                }
            }
        }
    }

    fn exchange(&mut self, op:&Value, local:bool) -> Result<Value> {
        match text(op, "kind")? {
            "chat" | "file_begin" | "file_chunk" | "file_cancel" | "file_read" | "chat_before" | "task_files" => {
                let mut linked;
                let op = if op["kind"] == "file_begin" && op.get("taskId").is_some() {
                    let id = text(op, "taskId")?;
                    let task = self.snapshot["tasks"].as_array().and_then(|list| list.iter().find(|t|t["id"]==id))
                        .ok_or("Choose an active item in this project.")?;
                    let project = text(&self.snapshot["project"], "key")?;
                    let number = task["number"].as_i64().ok_or(INVALID)?;
                    linked = op.clone();
                    linked["taskKey"] = json!(format!("{project}-{number}"));
                    &linked
                } else { op };
                let host_name = self.name.clone();
                let seat = self.host()?.seat.as_mut().filter(|s| s.disconnected.is_none())
                    .ok_or("Wait for the other person to connect.")?;
                if op["kind"] == "file_read" || op["kind"] == "chat_before" || op["kind"] == "task_files" {
                    return seat.chat.read(op, local);
                }
                let author = if local { &host_name } else { &seat.name };
                seat.chat.apply(op, author, local)?;
            }
            _ => self.apply(op,local)?,
        }
        Ok(Value::Null)
    }

    fn apply(&mut self, op: &Value, local: bool) -> Result<()> {
        let actor = if local {
            self.name.clone()
        } else {
            self.host()?.seat.as_ref().ok_or(ENDED)?.name.clone()
        };
        let kind = text(op, "kind")?;
        let verb = match kind {
            "create" => "created",
            "move" => "moved",
            "edit" => "updated",
            "group" => "updated project groups",
            "workflow" => "updated workflow for",
            "decision" => "reviewed",
            "person_add" if local => "added a project member",
            "person_remove" if local => "removed a project member",
            "note_add" => "added a workspace note",
            "note_edit" => "edited a workspace note",
            "note_delete" => "deleted a workspace note",
            "archive" if local => "archived",
            "restore" if local => "restored",
            _ => return Err("Action unavailable.".into()),
        };
        if op.to_string().len() > 768 * 1024 {
            return Err("This change is too large to share.".into());
        }
        let id = op["base"]["id"].as_str().or_else(|| op["id"].as_str());
        let old = &self.snapshot;
        let Side::Host(h) = &mut self.side else {
            return Err(ENDED.into());
        };
        let db = &h.db;
        let _guard = db.operations.lock().map_err(|_| "Workspace busy.")?;
        super::backup(&db.store, &db.directory, "daily")
            .map_err(|_| "Could not back up the workspace. No change saved.")?;
        let snapshot =
            openboard_core::with_actor(&actor, || db.store.shared_apply(&h.project, op, local))
                .map_err(|e| match e {
                    CoreError::InvalidInput { message } => message,
                    CoreError::NotFound { .. } => "This card changed. Refresh the board.".into(),
                    _ => "Could not save on the host.".into(),
                })?;
        if kind.starts_with("note_") || kind.starts_with("person_") || kind == "group" {
            drop(_guard);
            self.publish(snapshot, format!("{actor} {verb}"));
            return Ok(());
        }
        let tasks = snapshot["tasks"].as_array().unwrap();
        let card = if kind == "create" {
            tasks.iter().max_by_key(|t| t["number"].as_i64())
        } else {
            tasks
                .iter()
                .chain(old["tasks"].as_array().unwrap())
                .find(|t| t["id"].as_str() == id)
        };
        let label = card.map_or("a card".to_string(), |t| {
            format!(
                "{}-{}",
                snapshot["project"]["key"].as_str().unwrap_or(""),
                t["number"]
            )
        });
        if matches!(kind, "archive" | "restore") {
            h.archived = json!(
                db.store
                    .archived_tasks(h.project.clone())
                    .unwrap_or_default()
            )
        }
        drop(_guard);
        self.publish(snapshot, format!("{actor} {verb} {label}"));
        Ok(())
    }
}

fn references_shared(value: &Value, shared: &impl Fn(&str) -> bool) -> bool {
    value.as_object().is_some_and(|fields| fields.iter().any(|(key, v)| {
        if key == "id" || key.ends_with("_id") || key == "move_tasks_to" {
            v.as_str().is_some_and(shared)
        } else if key.ends_with("_ids") {
            v.as_array().is_some_and(|ids| ids.iter().filter_map(Value::as_str).any(shared))
        } else {
            references_shared(v, shared)
        }
    }))
}

impl Room {
    fn active(&mut self, generation: u64) -> Result<&mut Session> {
        if generation != self.generation {
            return Err(ENDED.into());
        }
        self.session.as_mut().ok_or_else(|| ENDED.into())
    }
    fn finish(&mut self, msg: &str) {
        if let Some(mut s) = self.session.take() {
            if let Some(stop) = s.stop.take() {
                let _ = stop.send(());
            }
        }
        self.notice = msg.into();
    }
    fn start(
        &mut self,
        name: String,
        side: Side,
        snapshot: Value,
    ) -> Result<(u64, oneshot::Receiver<()>)> {
        if self.session.is_some() {
            return Err(BUSY.into());
        }
        self.generation += 1;
        let (stop, rx) = oneshot::channel();
        self.session = Some(Session {
            name,
            side,
            snapshot,
            seq: self.generation << 32,
            stop: Some(stop),
            editing: None,
            activity: String::new(),
        });
        self.notice.clear();
        Ok((self.generation, rx))
    }
}
impl Sessions {
    fn lock(&self) -> Result<MutexGuard<'_, Room>> {
        self.0.lock().map_err(|_| "Session unavailable.".into())
    }
    pub(super) fn local(&self) -> Result<MutexGuard<'_, Room>> {
        let r = self.lock()?;
        // Only a host shares its SQLite store. A guest's personal database remains independent.
        if matches!(r.session.as_ref().map(|s| &s.side), Some(Side::Host(_))) {
            return Err(BUSY.into());
        }
        Ok(r)
    }
    // Keep the ordinary SQLite path available for the host's other projects.
    // Writes to live entities must go through Session::apply for ordering and attribution.
    pub(super) fn store_access(&self, method: &str, args: &Value, read: bool) -> Result<MutexGuard<'_, Room>> {
        let room = self.lock()?;
        if !read {
            if let Some(Session { side: Side::Host(h), snapshot, .. }) = &room.session {
                if method == "import_json" {
                    return Err("End sharing before importing a workspace.".into());
                }
                let shared = |id: &str| {
                    let has_id = |rows: &Value| rows.as_array().is_some_and(|items|
                        items.iter().any(|item| item["id"] == id));
                    id == h.project || has_id(&h.archived)
                        || ["tasks", "lanes", "modules", "cycles", "labels", "notes"]
                            .iter().any(|key| has_id(&snapshot[*key]))
                };
                if references_shared(args, &shared) {
                    return Err("Open the Shared project to edit it during the session.".into());
                }
            }
        }
        Ok(room)
    }
    pub(super) fn confirm_delete(
        &self,
        db: &AppStore,
        project_id: &str,
        confirm: impl FnOnce(&str, bool) -> bool,
    ) -> Result<bool> {
        // Do not hold a session or database lock while waiting for the owner.
        let access = |room: &Room| match room.session.as_ref().map(|s| &s.side) {
            None => Ok((room.generation, false)),
            Some(Side::Host(h)) if h.project == project_id => Ok((room.generation, true)),
            Some(Side::Client(_))
                if room.session.as_ref().is_some_and(|s| s.snapshot["project"]["id"] != project_id) =>
            {
                Ok((room.generation, false))
            }
            _ => Err("Only the owner may delete this project."),
        };
        let ticket = access(&*self.lock()?)?;
        let project = db
            .store
            .projects(true)
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|p| p.id == project_id)
            .ok_or("Project no longer exists.")?;
        if !confirm(&project.name, ticket.1) {
            return Ok(false);
        }

        let mut room = self.lock()?;
        if access(&room)? != ticket {
            return Err("Session changed. Confirm deletion again.".into());
        }
        let _guard = db.operations.lock().map_err(|_| "Workspace busy.")?;
        let backups = db.directory.join("backups");
        std::fs::create_dir_all(&backups).map_err(|_| "Could not prepare the backup folder.")?;
        let stamp = chrono::Local::now().format("%Y-%m-%d-%H%M%S");
        let path = backups.join(format!("before-delete-{stamp}-{}.json", &random()?[..12]));
        db.store
            .delete_with_backup(project_id, &project.name, &path)
            .map_err(|e| e.to_string())?;
        if ticket.1 {
            room.finish("Project deleted. A backup was saved.");
        }
        Ok(true)
    }
    fn status(&self, seq: Option<u64>) -> Result<Value> {
        let room = self.lock()?;
        Ok(room.session.as_ref().map_or_else(
            || json!({"mode":"idle","notice":room.notice}),
            |s| s.status(seq),
        ))
    }
    fn finish(&self, g: u64, msg: &str) {
        if let Ok(mut r) = self.lock() {
            if r.generation == g && r.session.is_some() {
                r.finish(msg)
            }
        }
    }
    pub(super) async fn request(&self, db: AppStore, mut req: Value) -> Result<Value> {
        let action = text(&req, "action")?.to_owned();
        match action.as_str() {
            "status" => {
                let r = self.lock()?;
                if let Some(s) = &r.session {
                    let mut out = s.status(req["seq"].as_u64());
                    s.add_chat(&mut out, &req["chat"]);
                    return Ok(out);
                }
                return Ok(json!({"mode":"idle","notice":r.notice}));
            }
            // Offline archives are local IPC only, never session operations.
            "offline_list" | "offline_chat" => {
                return tokio::task::spawn_blocking(move || offline::request(&db.directory, &req))
                    .await.map_err(|_| "Could not read offline conversations.")?;
            }
            "networks" => {
                let nets = tokio::task::spawn_blocking(networks)
                    .await
                    .map_err(|_| NET)??;
                let adapters: Vec<_> = nets.iter().map(|n| json!({
                    "address": n.addr, "label": n.label(), "ssid": n.ssid(),
                    "public": n.public, "token": n.token()
                })).collect();
                return Ok(json!({"mode":"idle","adapters":adapters,
                    "networks":nets.iter().filter(|n| !n.public).map(|n|n.addr).collect::<Vec<_>>() }));
            }
            "route" => {
                let invite = parse_invite(text(&req, "invite")?)?;
                let (net, routed) = invite.select(&networks()?)?;
                return Ok(json!({"network":net.token(),"routed":routed}));
            }
            "discover" => {
                let selected = selected_networks(&req, networks()?)?;
                let nets: Vec<_> = selected.iter().map(|n| (n.addr, n.mask)).collect();
                let rooms = wire::discover(&nets)
                    .await?
                    .into_iter()
                    .filter_map(|(alias, invite)| {
                        let parsed = parse_invite(&invite).ok()?;
                        if parsed.proof.is_some() {
                            return None;
                        }
                        let ip = *parsed.addr.ip();
                        if !nets.iter().any(|&net| on_link(net, ip)) {
                            return None;
                        }
                        Some(json!({"alias":name(&alias).ok()?,"invite":invite,"code":&parsed.pin[..16]}))
                    })
                    .collect::<Vec<_>>();
                return Ok(json!({"mode":"idle","rooms":rooms}));
            }
            "host" | "join" => {
                let user = name(text(&req, "name")?)?;
                let Value::String(pw) = req["password"].take() else {
                    return Err("Password required.".into());
                };
                let pw = Zeroizing::new(pw);
                if !(12..=128).contains(&pw.chars().count()) || pw.trim().is_empty() {
                    return Err("Use a password of 12–128 characters.".into());
                }
                let nets = tokio::task::spawn_blocking(networks)
                    .await
                    .map_err(|_| NET)??;
                if action == "host" {
                    let nets = selected_networks(&req, nets)?;
                    let ip: Ipv4Addr = text(&req, "address")?.parse().map_err(|_| NET)?;
                    let network = nets.into_iter().find(|n| n.addr == ip).ok_or(NET)?;
                    self.host(db, network, user, pw, text(&req, "project_id")?.into())
                        .await?;
                } else {
                    let invite = parse_invite(text(&req, "invite")?)?;
                    let network = invite.confirmed(&req, nets)?;
                    self.join(network, invite, user, pw, db.directory).await?;
                }
            }
            "end" => self.lock()?.finish(""),
            "save" | "chat" => {
                let this = self.clone();
                let op = req["op"].take();
                let is_chat = matches!(text(&op, "kind")?, "chat"|"file_begin"|"file_chunk"|"file_cancel"|"file_read"|"chat_before"|"task_files");
                if (action == "chat") != is_chat {
                    return Err(INVALID.into());
                }
                let (result, wait) = tokio::task::spawn_blocking(move || -> Result<_> {
                    let mut room = this.lock()?;
                    let session = room.session.as_mut().ok_or(ENDED)?;
                    match &session.side {
                        Side::Host(_) => {
                            Ok((session.exchange(&op, true)?, None))
                        }
                        Side::Client(c) => {
                            if c.mode != "guest" {
                                return Err("Wait for the host to reconnect.".into());
                            }
                            if op.to_string().len() > 768 * 1024 {
                                return Err("This change is too large to share.".into());
                            }
                            let (done, rx) = oneshot::channel();
                            c.tx.try_send(Save {
                                id: random()?,
                                op,
                                done,
                            })
                            .map_err(|_| "Another save is pending.")?;
                            Ok((Value::Null, Some(rx)))
                        }
                    }
                })
                .await
                .map_err(|_| ENDED)??;
                let result = if let Some(rx) = wait {
                    rx.await.map_err(|_| ENDED)??
                } else { result };
                if is_chat {
                    return Ok(result);
                }
            }
            _ => {
                let mut r = self.lock()?;
                let s = r.session.as_mut().ok_or(ENDED)?;
                match action.as_str() {
                    "approve" | "decline" => {
                        let h = s.host()?;
                        let user = text(&req, "pending")?;
                        if h.pending.as_ref().is_none_or(|v| v.0 != user) {
                            return Err("Request expired.".into());
                        }
                        let (_, tx) = h.pending.take().unwrap();
                        tx.send(action == "approve")
                            .map_err(|_| "Request expired.")?;
                    }
                    "remove" => {
                        let h = s.host()?;
                        h.closed = true;
                        h.seat = None;
                        h.pending = None;
                    }
                    "editing" => {
                        let id = text(&req, "id")?;
                        s.editing = Some((id.to_owned(), Instant::now()));
                    }
                    _ => return Err("Unknown session action.".into()),
                }
            }
        }
        self.status(None)
    }
}
