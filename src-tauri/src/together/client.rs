use super::*;

struct Remote {
    net: Network,
    addr: std::net::SocketAddrV4,
    pin: String,
    token: String,
}
impl Remote {
    async fn connect(&self) -> Result<wire::Socket> {
        if !networks()?.contains(&self.net) || !route_matches(self.net, *self.addr.ip()) {
            return Err(NET.into());
        }
        wire::connect(self.net.addr, self.addr.into(), &self.pin).await
    }
    // Rotate the resume secret only after the reply has arrived.
    async fn resume(&mut self) -> Result<wire::Socket> {
        let mut sock = self.connect().await?;
        sock.send(&json!({"action":"resume","token":self.token}))
            .await?;
        let welcome = sock.recv().await?;
        if welcome.get("error").is_some() {
            return Err(ENDED.into());
        }
        self.token = text(&welcome, "token")?.into();
        Ok(sock)
    }
}
impl Sessions {
    pub(super) async fn join(
        &self,
        net: Network,
        invite: routes::Invite,
        user: String,
        pw: Zeroizing<String>,
        directory: std::path::PathBuf,
    ) -> Result<()> {
        drop(self.local()?);
        let mut remote = Remote {
            net,
            addr: invite.addr,
            pin: invite.pin,
            token: String::new(),
        };
        let mut socket = remote.connect().await?;
        let mut login = json!({"action":"join","name":user,"password":*pw});
        drop(pw);
        if let Some(proof) = invite.proof {
            login["proof"] = json!(proof.as_str());
        }
        let sent = timeout(LOST, socket.send(&login)).await;
        if let Value::String(password) = &mut login["password"] {
            password.zeroize()
        }
        if let Some(Value::String(proof)) = login.get_mut("proof") {
            proof.zeroize()
        }
        sent.map_err(|_| NET)??;
        let (tx, rx) = mpsc::channel(1);
        let client = Client {
            chat: Value::Null,
            mode: "joining",
            peer: String::new(),
            editing: String::new(),
            tx,
        };
        let (g, mut stop) = self
            .lock()?
            .start(user, Side::Client(client), Value::Null)?;
        let this = self.clone();
        tokio::spawn(async move {
            let result = tokio::select! {
                biased;
                _ = &mut stop => None,
                result = this.follow(g,&mut remote,&mut socket,rx,directory) => Some(result),
            };
            // Closing the save channel can finish follow on the same tick as Leave.
            // In either case notify the host, and let it read the frame before closing.
            let left = result.is_none() || this.lock().is_ok_and(|r| {
                r.generation != g || r.session.is_none()
            });
            if left {
                let _ = timeout(Duration::from_secs(2), async {
                    socket.send(&json!({"seq":0,"editing":"","leave":true})).await?;
                    while socket.recv().await.is_ok() {}
                    Ok::<(), String>(())
                }).await;
            } else if let Some(result) = result {
                this.finish(g, &result.err().unwrap_or_default());
            }
        });
        Ok(())
    }
    async fn follow(
        &self,
        g: u64,
        remote: &mut Remote,
        socket: &mut wire::Socket,
        mut rx: mpsc::Receiver<Save>,
        directory: std::path::PathBuf,
    ) -> Result<()> {
        let welcome = timeout(Duration::from_secs(45), socket.recv())
            .await
            .map_err(|_| "Host did not respond.")??;
        if let Some(error) = welcome["error"].as_str() {
            return Err(error.to_owned());
        }
        remote.token = text(&welcome, "token")?.into();
        let chat_enabled = welcome["chat"] == true;
        let mut replica = (welcome["offline"] == true && welcome["history"].is_object())
            .then(|| offline::Replica::new(directory.clone()));
        let mut fetch = replica.is_some();
        let mut sync_error = false;
        let mut history = if let Some(challenge) = welcome.get("history") {
            let project = text(challenge, "project")?.to_owned();
            let nonce = text(challenge, "challenge")?.to_owned();
            let pin = remote.pin.clone();
            Some(tokio::task::spawn_blocking(move || {
                identity::prove(&directory, &project, &nonce, &pin)
            }).await.map_err(|_| ENDED)??)
        } else {
            None
        };
        let mut chat_revision = u64::MAX;
        let mut pending: Option<Save> = None;
        let mut seq = 0;
        let mut last_check = SystemTime::now();
        loop {
            let mut reachable = true;
            if last_check.elapsed().unwrap_or(Duration::MAX) > Duration::from_secs(2) {
                reachable = networks().unwrap_or_default().contains(&remote.net)
                    && route_matches(remote.net, *remote.addr.ip());
                last_check = SystemTime::now();
            }
            let mut poll = {
                let mut room = self.lock()?;
                let s = room.active(g)?;
                json!({"seq":seq,"editing":s.editing()})
            };
            if chat_enabled {
                poll["chat_rev"] = json!(chat_revision);
                if let Some(copy) = &replica {
                    if !sync_error {
                        poll["cache"] = json!({"cursor":copy.cursor(),"fetch":fetch});
                    }
                }
                if let Some(proof) = &history {
                    poll["history"] = proof.clone();
                }
            }
            if let Some(save) = &pending {
                poll["save"] = json!({"id":save.id,"op":save.op})
            }
            let response = timeout(LOST, async {
                if !reachable {
                    return Err(NET.to_string());
                }
                socket.send(&poll).await?;
                socket.recv().await
            })
            .await;
            let Ok(Ok(update)) = response else {
                {
                    let mut room = self.lock()?;
                    if let Side::Client(c) = &mut room.active(g)?.side {
                        c.mode = "reconnecting";
                        c.editing.clear()
                    }
                }
                *socket = timeout(GRACE, async {
                    loop {
                        sleep(Duration::from_millis(700)).await;
                        match remote.resume().await {
                            Ok(s) => return Ok(s),
                            Err(e) if e == ENDED => return Err(e),
                            Err(_) => {}
                        }
                    }
                })
                .await
                .map_err(|_| ENDED)??;
                seq = 0;
                continue;
            };
            if let Some(error) = update["error"].as_str() {
                return Err(error.to_owned());
            }
            // Retry the proof only when the first response was lost.
            history = None;
            let version = update["seq"].as_u64().ok_or(INVALID)?;
            if let Some(peer) = replica.take() {
                if let Some(batch) = update.get("cache") {
                    if batch["projectId"] == welcome["history"]["project"] {
                        let batch = batch.clone();
                        let host = name(text(&update,"peer")?)?;
                        let (copy, result) = tokio::task::spawn_blocking(move || {
                            let mut copy = peer;
                            let result = copy.accept(&batch, &host);
                            (copy, result)
                        }).await.map_err(|_| ENDED)?;
                        replica = Some(copy);
                        sync_error = result.is_err();
                        fetch = matches!(result, Ok(false));
                    } else {
                        replica = Some(peer);
                        sync_error = true;
                        fetch = false;
                    }
                } else {
                    replica = Some(peer);
                }
            }
            {
                let mut room = self.lock()?;
                let s = room.active(g)?;
                if version != seq {
                    let snap = &update["snapshot"];
                    if !snap["project"]["id"].is_string()
                        || ["tasks", "lanes", "labels", "modules", "cycles"]
                            .iter()
                            .any(|k| !snap[k].is_array())
                    {
                        return Err(INVALID.into());
                    }
                    s.publish(snap.clone(), text(&update, "activity")?.into());
                    seq = version;
                }
                if let Side::Client(c) = &mut s.side {
                    if let Some(feed) = update.get("chat") {
                        chat_revision = chat::validate_feed(feed, &s.name, text(&update, "peer")?)?;
                        c.chat = feed.clone();
                    }
                    if replica.is_some() && c.chat.is_object() {
                        c.chat["sync"] = json!(if sync_error {"error"} else if fetch {"syncing"} else {"saved"});
                    }
                    if pending.as_ref().is_some_and(|p| p.op["kind"] == "chat_before" || p.op["kind"] == "task_files")
                        && update["rejected"].is_null()
                    {
                        chat::validate_page(&update["result"], &s.name, text(&update, "peer")?)?;
                    }
                    c.mode = "guest";
                    c.peer = name(text(&update, "peer")?)?;
                    c.editing = text(&update, "editing")?.into();
                }
            }
            if let Some(save) = pending.take() {
                let result = update["rejected"]
                    .as_str()
                    .map_or_else(|| Ok(update["result"].clone()), |err| Err(err.to_owned()));
                let _ = save.done.send(result);
            }
            tokio::select! {
              save=rx.recv()=>{if save.is_none(){return Err(ENDED.into())}pending=save},
              _=sleep(Duration::from_millis(if fetch {5} else {180}))=>{}
            }
        }
    }
}
