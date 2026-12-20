use super::*;
use sha2::{Digest, Sha256};
use tokio::task::{JoinSet, spawn_blocking};

struct Authority {
    identity: wire::Identity,
    salt: String,
    proof: Zeroizing<String>,
    hash: Zeroizing<[u8; 32]>,
    attempts: Mutex<VecDeque<(Instant, Ipv4Addr)>>,
}
fn verifier(password: Zeroizing<String>, salt: &str) -> Result<Zeroizing<[u8; 32]>> {
    let mut hash = Zeroizing::new([0; 32]);
    argon2::Argon2::default()
        .hash_password_into(password.as_bytes(), salt.as_bytes(), &mut *hash)
        .map_err(|_| "Password verification failed.")?;
    Ok(hash)
}
impl Authority {
    fn allow(&self, ip: Ipv4Addr) -> bool {
        let Ok(mut attempts) = self.attempts.lock() else {
            return false;
        };
        attempts.retain(|(t, _)| t.elapsed() < GRACE);
        if attempts.len() >= 20 || attempts.iter().filter(|(_, p)| ip == *p).count() >= 5 {
            return false;
        }
        attempts.push_back((Instant::now(), ip));
        true
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Hello {
    Join { name: String, password: String, proof: Option<String> },
    Resume { token: String },
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Poll {
    chat_rev: Option<u64>,
    history: Option<Value>,
    cache: Option<Value>,
    seq: u64,
    editing: String,
    save: Option<Edit>,
    #[serde(default)]
    leave: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    id: String,
    op: Value,
}

impl Sessions {
    pub(super) async fn host(
        &self,
        db: AppStore,
        net: Network,
        user: String,
        password: Zeroizing<String>,
        project: String,
    ) -> Result<()> {
        drop(self.local()?);
        let auth = spawn_blocking(move || -> Result<_> {
            let salt = random()?;
            let hash = verifier(password, &salt)?;
            Ok(Arc::new(Authority {
                identity: wire::Identity::new()?,
                proof: Zeroizing::new(random()?),
                salt,
                hash,
                attempts: Mutex::default(),
            }))
        })
        .await
        .map_err(|_| NET)??;
        if !networks()?.contains(&net) {
            return Err("Connection changed. Refresh and try again.".into());
        }
        let listener = TcpListener::bind((net.addr, 0)).await.map_err(|_| NET)?;
        let addr = listener.local_addr().map_err(|_| NET)?;
        let alias = format!("Cedar {}", random()?[..4].to_ascii_uppercase());
        let code = auth.identity.pin[..16].to_owned();
        // The multicast advertisement must never carry the private admission proof.
        #[cfg(not(test))]
        let nearby = format!("pmt2|{addr}|{}", auth.identity.pin);
        let invite = Zeroizing::new(format!("pmt3|{addr}|{}|{}", auth.identity.pin, auth.proof.as_str()));
        let this = self.clone();
        let (g, mut stop) = spawn_blocking(move || -> Result<_> {
            let mut room = this.local()?;
            let version = db.store.data_version().map_err(|e| e.to_string())?;
            let snapshot = db
                .store
                .shared_snapshot(&project)
                .map_err(|e| e.to_string())?;
            let archived = json!(
                db.store
                    .archived_tasks(project.clone())
                    .map_err(|e| e.to_string())?
            );
            let host = Host {
                db,
                project,
                alias,
                invite,
                code,
                archived,
                seat: None,
                pending: None,
                closed: false,
                version,
                notice: String::new(),
            };
            room.start(user, Side::Host(Box::new(host)), snapshot)
        })
        .await
        .map_err(|_| NET)??;
        let this = self.clone();
        tokio::spawn(async move {
            #[cfg(not(test))]
            let _ad = {
                let Ok(mut room) = this.lock() else { return };
                let Ok(h) = room.active(g).and_then(Session::host) else {
                    return;
                };
                wire::advertise(addr, &h.alias, &nearby)
                    .map_err(|_| h.notice = "Nearby discovery unavailable. Use Copy invite.".into())
                    .ok()
            };
            let mut jobs = JoinSet::new();
            let mut connection = 0;
            let mut last = SystemTime::now();
            let mut watch = tokio::time::interval(Duration::from_secs(2));
            loop {
                tokio::select! {
                  biased;
                  _=&mut stop=>{
                     drop(listener);
                     // Allow the next client heartbeat to observe revocation before aborting idle sockets.
                     let _=timeout(Duration::from_millis(700),async {while jobs.join_next().await.is_some(){}}).await;
                     break
                   },
                  _=watch.tick()=>{
                   if last.elapsed().unwrap_or(Duration::MAX)>LOST || !networks().unwrap_or_default().contains(&net){
                     this.finish(g,"Network changed or PC suspended. Start a new session."); break;
                   }
                   last=SystemTime::now();
                   if this.refresh(g).is_err(){this.finish(g,"The project is no longer available for sharing.");break}
                  },
                  Some(_)=jobs.join_next()=>{},
                  socket=listener.accept()=>{
                   let Ok((tcp,peer))=socket else{this.finish(g,NET);break};
                   let std::net::IpAddr::V4(ip)=peer.ip() else{continue};
                   let Some(remote) = routed(net,ip) else {continue};
                   if jobs.len()>=6 || (remote && !route_matches(net,ip)){continue}
                   connection+=1;let id=connection;
                   let hub=this.clone();let auth=auth.clone();
                   jobs.spawn(async move {
                    if let Ok(Ok(mut socket))=timeout(Duration::from_secs(6),wire::accept(tcp,&auth.identity)).await{
                      if let Err(reason)=hub.serve(g,id,ip,remote,auth,&mut socket).await{
                        let _=timeout(Duration::from_secs(1),socket.send(&json!({"error":reason}))).await;
                      }
                      if let Ok(mut room)=hub.lock(){
                       if let Ok(h)=room.active(g).and_then(Session::host){
                        if let Some(seat)=h.seat.as_mut().filter(|s|s.connection==id){
                          seat.disconnected=Some(Instant::now());seat.editing.clear();
                        }
                       }
                      }
                    }
                   });
                  }
                }
            }
        });
        Ok(())
    }
    fn refresh(&self, g: u64) -> Result<()> {
        let mut room = self.lock()?;
        let s = room.active(g)?;
        let h = s.host()?;
        if h.seat
            .as_ref()
            .and_then(|x| x.disconnected)
            .is_some_and(|t| t.elapsed() >= GRACE)
        {
            h.seat = None
        }
        let version = h.db.store.data_version().map_err(|_| ENDED)?;
        if version != h.version {
            h.version = version;
            let board = h.db.store.shared_snapshot(&h.project).map_err(|_| ENDED)?;
            let archived = json!(
                h.db.store
                    .archived_tasks(h.project.clone())
                    .map_err(|_| ENDED)?
            );
            // A chat commit on its own connection changes SQLite data_version too.
            let changed = h.archived != archived;
            h.archived = archived;
            if changed || s.snapshot != board {
                s.publish(board, "Board refreshed after a local change.".into());
            }
        }
        Ok(())
    }
    async fn serve(
        &self,
        g: u64,
        id: u64,
        ip: Ipv4Addr,
        remote: bool,
        auth: Arc<Authority>,
        socket: &mut wire::Socket,
    ) -> Result<()> {
        let hello = timeout(Duration::from_secs(6), socket.recv())
            .await
            .map_err(|_| ENDED)?
            .map_err(|_| ENDED)?;
        let token = random()?;
        let mut welcome = json!({"token":token,"chat":true,"offline":true});
        match serde_json::from_value(hello).map_err(|_| INVALID)? {
            Hello::Resume { token: old } => {
                let mut r = self.lock()?;
                let seat = r.active(g)?.host()?.seat.as_mut().ok_or(ENDED)?;
                if seat.disconnected.is_some_and(|t| t.elapsed() >= GRACE)
                    || old.len() != 64
                    || !(bool::from(old.as_bytes().ct_eq(seat.token.as_bytes()))
                        || seat
                            .previous
                            .as_ref()
                            .is_some_and(|p| bool::from(old.as_bytes().ct_eq(p.as_bytes()))))
                {
                    return Err(ENDED.into());
                }
                seat.previous = Some(old);
                seat.token = token.clone();
                seat.connection = id;
                seat.disconnected = None;
            }
            Hello::Join {
                name: user,
                password,
                proof,
            } => {
                let user = name(&user)?;
                let pw = Zeroizing::new(password);
                let proof = proof.map(Zeroizing::new);
                if proof.as_ref().map_or(remote, |value| {
                    !bool::from(value.as_bytes().ct_eq(auth.proof.as_bytes()))
                }) {
                    return Err("Private invite invalid or expired. Ask the host to copy a fresh invite.".into());
                }
                if pw.len() > 512 || !auth.allow(ip) {
                    return Err("Too many attempts. Wait one minute.".into());
                }
                let salt = auth.salt.clone();
                let check = spawn_blocking(move || verifier(pw, &salt))
                    .await
                    .map_err(|_| ENDED)??;
                if !bool::from(check.ct_eq(&*auth.hash)) {
                    return Err("Incorrect session password.".into());
                }
                let (tx, rx) = oneshot::channel();
                {
                    let mut r = self.lock()?;
                    let session = r.active(g)?;
                    if session.name.to_lowercase() == user.to_lowercase() {
                        return Err("Choose a different name from the host.".into());
                    }
                    let h = session.host()?;
                    if h.closed || h.pending.is_some() || h.seat.is_some() {
                        return Err("Session full or closed.".into());
                    }
                    h.pending = Some((user.clone(), tx));
                }
                // A guest who cancels before approval must not strand a pending seat.
                let answer = tokio::select! {
                    result = timeout(Duration::from_secs(30), rx) => matches!(result, Ok(Ok(true))),
                    _ = socket.recv() => false,
                };
                let mut r = self.lock()?;
                let h = r.active(g)?.host()?;
                if h.pending.as_ref().is_some_and(|p| p.1.is_closed()) {
                    h.pending = None
                }
                if !answer || h.closed || h.seat.is_some() {
                    return Err("Host declined or request expired.".into());
                }
                let challenge = random()?;
                welcome["history"] = json!({"project":h.project,"challenge":challenge});
                h.seat = Some(Seat {
                    challenge,
                    chat: chat::Chat::default(),
                    name: user,
                    token: token.clone(),
                    previous: None,
                    connection: id,
                    disconnected: None,
                    editing: String::new(),
                    receipts: HashMap::new(),
                });
            }
        }
        timeout(LOST, socket.send(&welcome))
            .await
            .map_err(|_| ENDED)?
            .map_err(|_| ENDED)?;
        loop {
            let input = timeout(LOST, socket.recv())
                .await
                .map_err(|_| ENDED)?
                .map_err(|_| ENDED)?;
            let poll: Poll = serde_json::from_value(input).map_err(|_| INVALID)?;
            if poll.leave {
                let mut r = self.lock()?;
                let h = r.active(g)?.host()?;
                if h.seat.as_ref().is_some_and(|x| x.connection == id) {
                    h.seat = None
                }
                return Ok(());
            }
            let hub = self.clone();
            let auth = auth.clone();
            let out = spawn_blocking(move || hub.sync(g, id, poll, &auth.identity.pin))
                .await
                .map_err(|_| ENDED)??;
            timeout(LOST, socket.send(&out))
                .await
                .map_err(|_| ENDED)?
                .map_err(|_| ENDED)?;
            sleep(Duration::from_millis(40)).await;
        }
    }
    fn sync(&self, g: u64, id: u64, poll: Poll, pin: &str) -> Result<Value> {
        let mut r = self.lock()?;
        let s = r.active(g)?;
        let h = s.host()?;
        let seat = h.seat
            .as_mut()
            .filter(|seat| seat.connection == id)
            .ok_or(ENDED)?;
        if poll.chat_rev.is_some() && seat.chat.epoch().is_empty() {
            if let Some(proof) = poll.history {
                let peer = identity::verify(&proof, &h.project, &seat.challenge, pin)?;
                if let Err(err) = seat.chat.restore(random()?, &h.db.directory, &h.project, &peer) {
                    h.notice = err;
                    h.seat = None;
                    return Err("The host could not open saved chat. Check the host workspace.".into());
                }
            } else {
                // A 0.4.5 guest has no profile key. Never expose stored history.
                seat.chat.open(random()?);
            }
        }
        seat.previous = None;
        if poll.editing.len() > 128 {
            return Err(INVALID.into());
        }
        seat.editing = poll.editing;
        let mut rejected = None;
        let mut result = Value::Null;
        if let Some(edit) = poll.save {
            if edit.id.len() != 64 {
                return Err(INVALID.into());
            }
            let digest: [u8; 32] = Sha256::digest(edit.op.to_string().as_bytes()).into();
            if edit.op["kind"] == "file_read" || edit.op["kind"] == "chat_before" || edit.op["kind"] == "task_files" {
                // Reads are idempotent. Never cache file chunks in the receipt table.
                match seat.chat.read(&edit.op, false) {
                    Ok(part) => result = part,
                    Err(err) => rejected = Some(err),
                }
            } else if let Some((hash, err)) = seat.receipts.get(&edit.id) {
                if *hash != digest {
                    return Err(INVALID.into());
                }
                rejected = err.clone();
            } else if seat.receipts.len() >= 10000 {
                rejected = Some("Start a new session to continue saving.".to_string());
            } else {
                rejected = s.exchange(&edit.op, false).err();
                s.host()?
                    .seat
                    .as_mut()
                    .unwrap()
                    .receipts
                    .insert(edit.id, (digest, rejected.clone()));
            }
        }
        let mut reply = json!({"seq":s.seq,"peer":s.name,"activity":s.activity,"editing":s.editing(),"rejected":rejected});
        if !result.is_null() {
            reply["result"] = result;
        }
        if let Some(known) = poll.chat_rev {
            let chat = &s.host()?.seat.as_ref().ok_or(ENDED)?.chat;
            if chat.revision() != known {
                reply["chat"] = chat.feed();
            }
        }
        if let Some(cache) = poll.cache {
            if cache["fetch"] == true || reply.get("chat").is_some() {
                let title = text(&s.snapshot["project"], "name")?.to_owned();
                let seat = s.host()?.seat.as_ref().ok_or(ENDED)?;
                // Only the admitted seat can access its own archive. An offline
                // cache error must not break a successful board save.
                reply["cache"] = seat.chat.sync(&cache["cursor"], &title, &seat.name)
                    .unwrap_or(Value::Null);
            }
        }
        if poll.seq != s.seq {
            reply["snapshot"] = s.snapshot.clone()
        }
        Ok(reply)
    }
}
