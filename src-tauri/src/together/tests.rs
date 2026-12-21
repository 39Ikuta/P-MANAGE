use super::*;
use openboard_core::ProjectStore;

const PASS: &str = "Only a fixture 123";
fn db() -> AppStore {
    let directory = std::env::temp_dir().join(format!("pmt-{}", random().unwrap()));
    std::fs::create_dir_all(&directory).unwrap();
    let store = ProjectStore::open(directory.join("p-manage.sqlite").display().to_string()).unwrap();
    AppStore {
        store,
        directory,
        operations: Arc::default(),
    }
}
async fn wait(s: &Sessions, mut ready: impl FnMut(&Value) -> bool) -> Value {
    let start = Instant::now();
    loop {
        let state = s.status(None).unwrap();
        if ready(&state) {
            return state;
        }
        assert!(
            start.elapsed() < Duration::from_secs(25),
            "unexpected state: {} {}",
            state["mode"],
            state["notice"]
        );
        sleep(Duration::from_millis(40)).await
    }
}
fn join(invite: &Value) -> Value {
    json!({"action":"join","invite":invite,"name":"Guest","password":PASS})
}
async fn host(s: &Sessions, db: &AppStore) -> Value {
    let p = db.store.create_project("Team".into()).unwrap();
    db.store.create_project("PRIVATE-MARKER".into()).unwrap();
    s.request(db.clone(),json!({"action":"host","address":"127.0.0.1","name":"Host","password":PASS,"project_id":p.id})).await.unwrap()
}
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn authorized_guest_decisions_are_scoped_and_do_not_publish_secrets() {
    let (a,b)=(db(),db());
    let (h,c)=(Sessions::default(),Sessions::default());
    let p = a.store.create_project("Close".into()).unwrap().id;
    let first = a.store.lanes(p.clone()).unwrap()[0].id.clone();
    let id = a.store.create_task(first,"Filing".into(),false).unwrap().id;
    let member = openboard_core::ffi::call(&a.store,"workspace_people",
        &json!({"project_id":p,"op":{"kind":"person_add","name":"Guest"}}));
    assert!(member.get("ok").is_some());
    let secret="Reviewer fixture #39";
    a.store.enroll_reviewer(&p,"Guest",secret,"").unwrap();
    let state=h.request(a.clone(),json!({"action":"host","address":"127.0.0.1","name":"Host",
        "password":PASS,"project_id":p})).await.unwrap();
    c.request(b.clone(),join(&state["invite"])).await.unwrap();
    wait(&h,|v|v["pending"]=="Guest").await;
    h.request(a.clone(),json!({"action":"approve","pending":"Guest"})).await.unwrap();
    wait(&c,|v|v["mode"]=="guest").await;
    let request=json!({"action":"save","op":{"kind":"workflow","revision":0,"id":id,
        "assignee":"","blockers":[],"reviewer":"Guest"}});
    let requested=h.request(a.clone(),request).await.unwrap();
    assert_eq!(requested["snapshot"]["workflows"][&id]["state"],"pending");
    wait(&c,|v|v["snapshot"]["workflows"][&id]["state"]=="pending").await;
    let decide=|password:&str|json!({"action":"save","op":{"kind":"decision","id":id,
        "revision":1,"password":password,"approve":true,"reason":"Figures checked"}});
    assert!(h.request(a.clone(),decide(secret)).await.is_err());
    assert!(c.request(b.clone(),decide("invalid")).await.is_err());
    let confirmed=c.request(b.clone(),decide(secret)).await.unwrap();
    assert_eq!(confirmed["snapshot"]["workflows"][&id]["state"],"approved");
    assert!(!confirmed.to_string().contains(secret));
    assert!(!confirmed.to_string().contains("$argon2"));
    assert!(c.request(b.clone(),decide(secret)).await.is_err());
    assert_eq!(h.status(None).unwrap()["snapshot"]["workflows"][&id]["state"],"approved");
    assert!(a.store.task_history(id).unwrap().iter().any(|e|e.actor=="Guest"));
    h.request(a,json!({"action":"end"})).await.unwrap();
}
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn routed_guest_needs_private_proof_password_and_approval() {
    let a = db();
    let h = Sessions::default();
    let state = host(&h, &a).await;
    let invite = parse_invite(state["invite"].as_str().unwrap()).unwrap();
    let source = Ipv4Addr::new(127, 0, 0, 129);
    assert_eq!(routed(networks().unwrap()[0], source), Some(true));
    let proof = invite.proof.as_ref().unwrap().as_str();
    for (key, password, message) in [
        (None, PASS, "Private invite"),
        (Some("forged"), PASS, "Private invite"),
        (Some(proof), "invalid password", "Incorrect session password"),
    ] {
        let mut ws = wire::connect(source, invite.addr.into(), &invite.pin).await.unwrap();
        let mut login = json!({"action":"join","name":"Guest","password":password});
        if let Some(key) = key {
            login["proof"] = json!(key);
        }
        ws.send(&login).await.unwrap();
        let error = timeout(LOST, ws.recv()).await.unwrap().unwrap();
        assert!(error["error"].as_str().is_some_and(|e| e.contains(message)));
        assert!(error.get("snapshot").is_none());
        assert!(h.status(None).unwrap().get("pending").is_none());
    }
    let mut ws = wire::connect(source, invite.addr.into(), &invite.pin).await.unwrap();
    ws.send(&json!({"action":"join","name":"Guest","password":PASS,"proof":proof})).await.unwrap();
    wait(&h, |s| s["pending"] == "Guest").await;
    h.request(a.clone(), json!({"action":"decline","pending":"Guest"})).await.unwrap();
    let reply = timeout(LOST, ws.recv()).await.unwrap().unwrap();
    assert!(reply["error"].as_str().unwrap().contains("declined"));
    assert!(reply.get("snapshot").is_none());
    h.request(a, json!({"action":"end"})).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn chat_belongs_to_one_approved_pair() {
    let a = db();
    let (h,c) = (Sessions::default(), Sessions::default());
    let initial = host(&h, &a).await;
    let status = json!({"action":"status"});
    let invite = &initial["invite"];
    let mut prior = Value::Null;
    // Two separate guest profiles use the same display name.
    for b in [db(), db()] {
        c.request(b.clone(), join(invite)).await.unwrap();
        wait(&h, |v| v["pending"] == "Guest").await;
        assert!(c.request(b.clone(), status.clone()).await.unwrap().get("chat").is_none());
        h.request(a.clone(), json!({"action":"approve","pending":"Guest"})).await.unwrap();
        wait(&c, |v| v["mode"] == "guest").await;
        let active = c.request(b.clone(), status.clone()).await.unwrap();
        let epoch = &active["chat"]["epoch"];
        assert!(epoch.is_string() && *epoch != prior);
        assert_eq!(active["chat"]["saved"], true);
        assert_eq!(active["chat"]["messages"], json!([]));
        let post = |key:&Value| json!({"action":"chat","op":{"epoch":key,"kind":"chat","text":"Just for you","author":"Impostor"}});
        assert!(c.request(b.clone(), post(&prior)).await.is_err());
        c.request(b.clone(), post(epoch)).await.unwrap();
        let result = h.request(a.clone(), status.clone()).await.unwrap();
        assert_eq!(result["chat"]["messages"][0]["author"], "Guest");
        assert_eq!(result["seq"], initial["seq"]);
        assert_eq!(result["snapshot"], initial["snapshot"]);
        let poll = json!({"action":"status","seq":result["seq"],"chat":{"epoch":epoch,"revision":1}});
        let same = h.request(a.clone(),poll).await.unwrap();
        assert!(same.get("chat").is_none() && same.get("snapshot").is_none());
        prior=epoch.clone();
        c.request(b.clone(), json!({"action":"end"})).await.unwrap();
        wait(&h, |v| v.get("peer").is_none()).await;
        assert!(h.request(a.clone(), status.clone()).await.unwrap().get("chat").is_none());
    }
    h.request(a, json!({"action":"end"})).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn returning_guest_requires_new_proof_and_legacy_chat_stays_separate() {
    let (a, b) = (db(), db());
    let h = Sessions::default();
    let state = host(&h, &a).await;
    let invite = parse_invite(state["invite"].as_str().unwrap()).unwrap();
    let mut first_proof = Value::Null;
    for attempt in ["first", "legacy", "returning", "replay"] {
        let mut ws = wire::connect(Ipv4Addr::LOCALHOST, invite.addr.into(), &invite.pin).await.unwrap();
        ws.send(&json!({"action":"join","name":"Guest","password":PASS})).await.unwrap();
        wait(&h, |v| v["pending"] == "Guest").await;
        h.request(a.clone(), json!({"action":"approve","pending":"Guest"})).await.unwrap();
        let welcome = ws.recv().await.unwrap();
        assert!(welcome.get("chat").is_some_and(|v| v == true));
        let challenge = &welcome["history"];
        let mut poll = json!({"seq":0,"editing":"","chat_rev":u64::MAX});
        if attempt == "replay" {
            poll["history"] = first_proof.clone();
        } else if attempt != "legacy" {
            poll["history"] = identity::prove(
                &b.directory, text(challenge, "project").unwrap(),
                text(challenge, "challenge").unwrap(), &invite.pin,
            ).unwrap();
            if attempt == "first" {
                first_proof = poll["history"].clone();
            }
        }
        ws.send(&poll).await.unwrap();
        let update = ws.recv().await.unwrap();
        if attempt == "replay" {
            assert!(update.get("error").is_some() && update.get("chat").is_none());
            break;
        }
        let feed = &update["chat"];
        assert_eq!(feed["saved"], attempt != "legacy");
        if attempt == "returning" {
            assert_eq!(feed["messages"].as_array().unwrap().len(), 1);
            assert_eq!(feed["messages"][0]["text"], "first");
            assert_eq!(feed["messages"][0]["restored"], true);
        } else {
            assert_eq!(feed["messages"], json!([]));
            h.request(a.clone(), json!({"action":"chat","op":{
                "epoch":feed["epoch"],"kind":"chat","text":attempt
            }})).await.unwrap();
        }
        ws.send(&json!({"seq":0,"editing":"","leave":true})).await.unwrap();
        wait(&h, |v| v.get("peer").is_none()).await;
    }
    h.request(a, json!({"action":"end"})).await.unwrap();
}

#[test]
fn public_consent_is_specific_to_current_connection() {
    let mut network = Network::loopback();
    network.public = true;
    let selection = json!({"network":network.token(),"trust":true});
    assert!(selected_networks(&json!({"trust":true}), vec![network]).is_err());
    assert!(selected_networks(&json!({"network":network.token()}), vec![network]).is_err());
    assert_eq!(selected_networks(&selection, vec![network]).unwrap(), vec![network]);
    network.addr = Ipv4Addr::new(192,168,1,4);
    assert!(selected_networks(&selection, vec![network]).is_err());
    assert!(selected_networks(&selection, vec![]).is_err());
}

#[test]
fn invites_are_literal_and_subnet_scoped() {
    let pin = "f".repeat(64);
    for addr in [
        "example.com:12",
        "10.0.0.1:0",
        "[::1]:33",
        "10.0.0.4:30|",
        "https://10.0.0.1:2",
    ] {
        assert!(parse_invite(&format!("pmt2|{addr}|{pin}")).is_err());
    }
    let net = (Ipv4Addr::new(10, 0, 0, 1), Ipv4Addr::new(255, 255, 255, 0));
    assert!(on_link(net, Ipv4Addr::new(10, 0, 0, 2)));
    for ip in ["10.0.0.0", "10.0.0.255", "10.0.1.2", "8.8.8.8"] {
        assert!(!on_link(net, ip.parse().unwrap()))
    }
}
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn two_clients_scope_conflicts_permissions_revocation_and_persistence() {
    let a = db();
    let b = db();
    let h = Sessions::default();
    let c = Sessions::default();
    let state = host(&h, &a).await;
    let invite = &state["invite"];
    let project = text(&state["snapshot"]["project"], "id")
        .unwrap()
        .to_owned();
    let lane = &state["snapshot"]["lanes"][0]["id"];
    assert!(h.local().is_err());
    assert!(name("   ").is_err());
    assert!(h.store_access("projects", &json!({}), true).is_ok());
    assert!(h.store_access("import_json", &json!({}), false).is_err());
    assert!(h.store_access("create_task", &json!({"lane_id":lane}), false).is_err());
    assert!(h.store_access("update_project", &json!({"project":{"id":project}}), false).is_err());
    let personal = a.store.projects(false).unwrap().into_iter().find(|p|p.id!=project).unwrap();
    assert!(h.store_access("workspace_note", &json!({"project_id":personal.id}), false).is_ok());
    let mut same = join(invite);
    same["name"] = json!(" host ");
    c.request(b.clone(), same).await.unwrap();
    assert!(wait(&c, |v| v["mode"] == "idle").await["notice"]
        .as_str()
        .unwrap()
        .contains("different name"));
    let mut wrong = join(invite);
    wrong["password"] = json!("wrong password");
    c.request(b.clone(), wrong).await.unwrap();
    assert!(
        wait(&c, |v| v["mode"] == "idle").await["notice"]
            .as_str()
            .unwrap()
            .contains("password")
    );
    c.request(b.clone(), join(invite)).await.unwrap();
    wait(&h, |v| v["pending"] == "Guest").await;
    assert!(c.status(None).unwrap().get("snapshot").is_none());
    h.request(a.clone(), json!({"action":"decline","pending":"Guest"}))
        .await
        .unwrap();
    wait(&c, |v| v["mode"] == "idle").await;
    c.request(b.clone(), join(invite)).await.unwrap();
    wait(&h, |v| v["pending"] == "Guest").await;
    h.request(a.clone(), json!({"action":"approve","pending":"Guest"}))
        .await
        .unwrap();
    let guest = wait(&c, |v| v["mode"] == "guest").await;
    assert_eq!(guest["snapshot"], state["snapshot"]);
    assert!(c.local().is_ok());
    assert!(h.local().is_err());
    assert!(!guest.to_string().contains("PRIVATE-MARKER"));
    assert!(guest.get("archived").is_none());
    let other = Sessions::default();
    other.request(b.clone(), join(invite)).await.unwrap();
    assert!(
        wait(&other, |v| v["mode"] == "idle").await["notice"]
            .as_str()
            .unwrap()
            .contains("full")
    );
    let created = c
        .request(
            b.clone(),
            json!({"action":"save","op":{"kind":"create","task":{"title":"Hello","lane_id":lane}}}),
        )
        .await
        .unwrap();
    let base = &created["snapshot"]["tasks"][0];
    assert_eq!(base["title"], "Hello");
    assert_eq!(
        created["snapshot"]["creators"][base["id"].as_str().unwrap()],
        "Guest"
    );
    assert_eq!(created["snapshot"]["events"][0]["actor"], "Guest");
    assert_eq!(h.status(None).unwrap()["snapshot"], created["snapshot"]);
    assert!(
        c.confirm_delete(&b, &project, |_, _| panic!("Guest prompted to delete"))
            .is_err()
    );
    assert!(
        c.request(
            b.clone(),
            json!({"action":"save","op":{"kind":"delete_project","id":project}})
        )
        .await
        .is_err()
    );
    let note = c
        .request(
            b.clone(),
            json!({"action":"save","op":{"kind":"note_add","body":"Share this"}}),
        )
        .await
        .unwrap();
    let note = &note["snapshot"]["notes"][0];
    assert_eq!(note["author"], "Guest");
    let change = json!({"action":"save","op":{"kind":"note_edit","id":note["id"],"revision":1,"body":"Owner edit"}});
    let response = h.request(a.clone(), change.clone()).await.unwrap();
    assert_eq!(response["snapshot"]["notes"][0]["updated_by"], "Host");
    assert!(
        c.request(b.clone(), change)
            .await
            .unwrap_err()
            .contains("note changed")
    );
    assert!(
        c.request(
            b.clone(),
            json!({"action":"save","op":{"kind":"note_add","actor":"Host","body":"Spoof"}})
        )
        .await
        .is_err()
    );
    let add = json!({"action":"save","op":{"kind":"person_add","name":"Pat"}});
    assert!(c.request(b.clone(), add.clone()).await.is_err());
    let members = h.request(a.clone(), add).await.unwrap();
    assert_eq!(members["snapshot"]["people"], json!(["Pat"]));
    wait(&c, |v| v["snapshot"]["people"] == json!(["Pat"])).await;
    assert_eq!(members["snapshot"]["tasks"][0], *base);
    let remove = json!({"action":"save","op":{"kind":"person_remove","name":"Pat"}});
    assert!(c.request(b.clone(), remove.clone()).await.is_err());
    assert_eq!(h.request(a.clone(), remove).await.unwrap()["snapshot"]["people"],json!([]));
    let intake = json!({"action":"save","op":{"kind":"triage","id":base["id"],"revision":0,
        "fields":{"category":"control","risk":"high","owner":"Guest","reviewer":"Host","stage":"review",
        "reference":"R-7","evidence":"E-5","action":"Check register","follow_up":"2027-01-01"}}});
    assert!(c.request(b.clone(), intake.clone()).await.is_err());
    assert!(h.request(a.clone(), intake).await.is_err());
    assert!(h.status(None).unwrap()["snapshot"].get("triage").is_none());
    let archive = json!({"action":"save","op":{"kind":"archive","base":base}});
    assert!(c.request(b.clone(), archive).await.is_err());
    let mut edit = json!({"action":"save","op":{"kind":"edit","task":base,"base":base}});
    edit["op"]["task"]["title"] = json!("New title");
    h.request(a.clone(), edit.clone()).await.unwrap();
    assert!(
        c.request(b.clone(), edit)
            .await
            .unwrap_err()
            .contains("changed")
    );
    wait(&c, |v| v["snapshot"]["tasks"][0]["title"] == "New title").await;
    h.request(a.clone(), json!({"action":"remove"}))
        .await
        .unwrap();
    let ended = wait(&c, |v| v["mode"] == "idle").await;
    assert!(ended.get("snapshot").is_none());
    assert!(b.store.projects(true).unwrap().is_empty());
    h.request(a.clone(), json!({"action":"end"})).await.unwrap();
    assert!(h.local().is_ok());
    let reopened =
        ProjectStore::open(a.directory.join("p-manage.sqlite").display().to_string()).unwrap();
    let saved = reopened.shared_snapshot(&project).unwrap();
    assert_eq!(saved["notes"][0]["body"], "Owner edit");
    assert_eq!(saved["events"][0]["actor"], "Host");
    assert_eq!(saved["creators"][base["id"].as_str().unwrap()], "Guest");
    assert_eq!(reopened.tasks(project).unwrap()[0].title, "New title");
    assert!(a.directory.join("backups").exists());
}
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn only_confirmed_owner_can_delete_and_end_sharing() {
    let db = db();
    let h = Sessions::default();
    let state = host(&h, &db).await;
    let project = state["snapshot"]["project"]["id"].as_str().unwrap();
    let other = db
        .store
        .projects(true)
        .unwrap()
        .into_iter()
        .find(|p| p.id != project)
        .unwrap();
    assert!(
        h.confirm_delete(&db, &other.id, |_, _| panic!("Wrong project"))
            .is_err()
    );
    assert!(
        !h.confirm_delete(&db, project, |name, live| {
            assert_eq!(name, "Team");
            assert!(live);
            false
        })
        .unwrap()
    );
    assert_eq!(h.status(None).unwrap()["mode"], "hosting");
    assert_eq!(db.store.projects(true).unwrap().len(), 2);
    assert!(h.confirm_delete(&db, project, |_, _| true).unwrap());
    assert_eq!(h.status(None).unwrap()["mode"], "idle");
    assert_eq!(db.store.projects(true).unwrap(), vec![other]);
    let backup = std::fs::read_dir(db.directory.join("backups"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let data = std::fs::read_to_string(backup).unwrap();
    assert!(!data.contains("PRIVATE-MARKER"));
    db.store
        .import_json(data, openboard_core::ImportMode::Merge)
        .unwrap();
    assert_eq!(db.store.projects(true).unwrap().len(), 2);
}
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn lost_ack_can_resume_and_replay_once() {
    let a = db();
    let h = Sessions::default();
    let state = host(&h, &a).await;
    let parsed = parse_invite(state["invite"].as_str().unwrap()).unwrap();
    let (addr, pin) = (parsed.addr.into(), parsed.pin);
    let mut ws = wire::connect(Ipv4Addr::LOCALHOST, addr, &pin)
        .await
        .unwrap();
    ws.send(&json!({"action":"join","name":"Guest","password":PASS}))
        .await
        .unwrap();
    wait(&h, |v| v["pending"] == "Guest").await;
    h.request(a.clone(), json!({"action":"approve","pending":"Guest"}))
        .await
        .unwrap();
    let token = ws.recv().await.unwrap()["token"].clone();
    let mut poll = json!({"seq":0,"editing":"","save":{"id":random().unwrap(),"op":{"kind":"create","task":{"title":"Only once","lane_id":state["snapshot"]["lanes"][0]["id"]}}}});
    ws.send(&poll).await.unwrap();
    wait(&h, |v| v["snapshot"]["tasks"][0]["title"] == "Only once").await;
    wait(&h, |v| v["peerOnline"] == true).await;
    drop(ws);
    wait(&h, |v| v["peer"] == "Guest" && v["peerOnline"] == false).await;
    let mut re = wire::connect(Ipv4Addr::LOCALHOST, addr, &pin)
        .await
        .unwrap();
    re.send(&json!({"action":"resume","token":token}))
        .await
        .unwrap();
    let new_token = re.recv().await.unwrap()["token"].clone();
    assert_ne!(token, new_token);
    wait(&h, |v| v["peerOnline"] == true).await;
    re.send(&poll).await.unwrap();
    let ack = re.recv().await.unwrap();
    assert_eq!(ack["snapshot"]["tasks"].as_array().unwrap().len(), 1);
    assert!(ack["rejected"].is_null());
    let mut stolen = wire::connect(Ipv4Addr::LOCALHOST, addr, &pin)
        .await
        .unwrap();
    stolen
        .send(&json!({"action":"resume","token":token}))
        .await
        .unwrap();
    assert!(stolen.recv().await.unwrap().get("error").is_some());
    poll["save"]["op"]["task"]["title"] = json!("Duplicate with different payload");
    re.send(&poll).await.unwrap();
    assert!(re.recv().await.unwrap().get("error").is_some());
    h.request(a.clone(), json!({"action":"end"})).await.unwrap();
    sleep(Duration::from_millis(250)).await;
    assert!(tokio::net::TcpStream::connect(addr).await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn pending_cancel_then_real_disconnect_resume_and_clean_exit() {
    let (a, b) = (db(), db());
    let (h, c) = (Sessions::default(), Sessions::default());
    let state = host(&h, &a).await;
    let invite = &state["invite"];
    c.request(b.clone(), join(invite)).await.unwrap();
    wait(&h, |v| v["pending"] == "Guest").await;
    c.request(b.clone(), json!({"action":"end"})).await.unwrap();
    wait(&h, |v| v.get("pending").is_none()).await;
    // Interrupt one loopback connection while keeping the same host certificate.
    let parsed = parse_invite(invite.as_str().unwrap()).unwrap();
    let (addr, pin) = (std::net::SocketAddr::V4(parsed.addr), parsed.pin);
    let relay = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let link = json!(format!("pmt2|{}|{pin}", relay.local_addr().unwrap()));
    let (drop_first, disconnect) = oneshot::channel::<()>();
    let bridge = tokio::spawn(async move {
        let connect = || async {
            let (mut client, _) = relay.accept().await.unwrap();
            let mut server = tokio::net::TcpStream::connect(addr).await.unwrap();
            let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
        };
        tokio::select! {_ = disconnect=>{},_=connect()=>panic!("Premature close")}
        connect().await;
    });
    c.request(b.clone(), join(&link)).await.unwrap();
    wait(&h, |v| v["pending"] == "Guest").await;
    h.request(a.clone(), json!({"action":"approve","pending":"Guest"}))
        .await
        .unwrap();
    wait(&c, |v| v["mode"] == "guest").await;
    drop_first.send(()).unwrap();
    wait(&c, |v| v["mode"] == "reconnecting").await;
    let edit = json!({"action":"save","op":{"kind":"create","task":{"title":"While away","lane_id":state["snapshot"]["lanes"][0]["id"]}}});
    assert!(c.request(b.clone(), edit.clone()).await.is_err());
    h.request(a.clone(), edit).await.unwrap();
    wait(&c, |v| {
        v["mode"] == "guest" && v["snapshot"]["tasks"][0]["title"] == "While away"
    })
    .await;
    h.request(a.clone(), json!({"action":"end"})).await.unwrap();
    wait(&c, |v| v["mode"] == "idle").await;
    bridge.await.unwrap();
    assert!(b.store.projects(true).unwrap().is_empty());
}
