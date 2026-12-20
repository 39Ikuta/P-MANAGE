//! Host-owned chat for one admitted pair. Only metadata enters the chat feed.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};

const CHUNK: usize = 196_608;
const MIB: usize = 1024 * 1024;
const INVALID_FILE: &str = "Invalid file transfer.";
const EXPIRED: &str = "This conversation has ended.";

#[derive(Default)]
pub(super) struct Chat {
    epoch: String,
    revision: u64,
    messages: VecDeque<Message>,
    pending: [Option<Upload>; 2],
    history: Option<history::History>,
    more: bool,
    sent_bytes: usize,
}

struct Message {
    view: Value,
    attachment: Option<Upload>,
}

struct Upload {
    host: bool,
    id: String,
    name: String,
    size: usize,
    sha256: String,
    bytes: Vec<u8>,
    task: Option<(String, String)>,
}

fn hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn unsafe_char(c: char) -> bool {
    c.is_control()
        || matches!(c as u32, 0x061c | 0x200b..=0x200f | 0x2028..=0x202e | 0x2060..=0x206f | 0xfeff)
}

fn safe_filename(s: &str) -> bool {
    if s.is_empty()
        || s.len() > 240
        || s.trim() != s
        || s.starts_with('.')
        || s.ends_with('.')
        || s.chars()
            .any(|c| unsafe_char(c) || r#"<>:"/\|?*"#.contains(c))
    {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    let mut parts = lower.split('.');
    let stem = parts.next().unwrap_or_default().trim_end();
    if matches!(
        stem,
        "con" | "prn" | "aux" | "nul" | "clock$" | "conin$" | "conout$"
    ) || ["com", "lpt"].iter().any(|prefix| {
        stem.strip_prefix(*prefix)
            .is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n))
    }) {
        return false;
    }
    // Also reject disguised double extensions such as invoice.exe.pdf.
    !parts.any(|part| {
        matches!(
            part.trim(),
            "exe"
                | "com"
                | "bat"
                | "cmd"
                | "dll"
                | "sys"
                | "scr"
                | "pif"
                | "cpl"
                | "ocx"
                | "msi"
                | "msp"
                | "mst"
                | "msix"
                | "msixbundle"
                | "appx"
                | "appxbundle"
                | "appinstaller"
                | "application"
                | "gadget"
                | "reg"
                | "inf"
                | "ins"
                | "isp"
                | "lnk"
                | "url"
                | "website"
                | "scf"
                | "library-ms"
                | "search-ms"
                | "searchconnector-ms"
                | "ps1"
                | "ps2"
                | "ps1xml"
                | "psm1"
                | "psd1"
                | "psc1"
                | "pssc"
                | "sh"
                | "bash"
                | "js"
                | "jse"
                | "mjs"
                | "cjs"
                | "vbs"
                | "vbe"
                | "vb"
                | "wsf"
                | "wsh"
                | "wsc"
                | "hta"
                | "htm"
                | "html"
                | "sct"
                | "msc"
                | "chm"
                | "hlp"
                | "jar"
                | "jnlp"
                | "py"
                | "pyw"
                | "pl"
                | "rb"
                | "ahk"
                | "iso"
                | "img"
                | "vhd"
                | "vhdx"
                | "docm"
                | "xlsm"
                | "xlam"
                | "pptm"
                | "dotm"
                | "xll"
                | "rdp"
                | "settingcontent-ms"
        )
    })
}

fn number(op: &Value, field: &str) -> Result<usize> {
    op[field]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| INVALID_FILE.into())
}

fn valid_text(body: &str) -> bool {
    !body.trim().is_empty()
        && body.chars().count() <= 2000
        && !body
            .chars()
            .any(|c| unsafe_char(c) && !matches!(c, '\r' | '\n' | '\t'))
}

fn validate_message(message: &Value) -> Result<()> {
    let id = text(message, "id")?;
    let author = text(message, "author")?;
    if name(author)? != author || message["at"].as_i64().is_none() {
        return Err(INVALID.into());
    }
    if let Some(file) = message.get("file") {
        if !hex(id, 32)
            || message.get("text").is_some()
            || !safe_filename(text(file, "name")?)
            || !(1..=10 * MIB).contains(&number(file, "size")?)
            || !hex(text(file, "sha256")?, 64)
        {
            return Err(INVALID_FILE.into());
        }
    } else if !hex(id, 64) || !valid_text(text(message, "text")?) {
        return Err(INVALID.into());
    }
    Ok(())
}

pub(super) fn validate_saved(message: &Value) -> Result<()> {
    if !message["fromHost"].is_boolean() || !message["restored"].is_boolean() {
        return Err(INVALID.into());
    }
    validate_message(message)
}

fn validate_messages(page: &Value, me: &str, peer: &str, saved: bool) -> Result<()> {
    let messages = page["messages"].as_array().ok_or(INVALID)?;
    if messages.len() > 100 || page.to_string().len() > MIB {
        return Err(INVALID.into());
    }
    for message in messages {
        if saved {
            validate_saved(message)?;
            // For a guest reading a host feed, fromHost identifies the peer.
            let expected = if message["fromHost"] == true {
                peer
            } else {
                me
            };
            if message["restored"] != true && message["author"] != expected {
                return Err(INVALID.into());
            }
        } else {
            validate_message(message)?;
            if (message["author"] != me && message["author"] != peer) || message["restored"] == true
            {
                return Err(INVALID.into());
            }
        }
    }
    Ok(())
}

pub(super) fn validate_page(page: &Value, me: &str, peer: &str) -> Result<()> {
    if !page["more"].is_boolean() {
        return Err(INVALID.into());
    }
    validate_messages(page, me, peer, true)
}

// A host is a remote input too. Check the feed before passing it to the webview.
pub(super) fn validate_feed(feed: &Value, me: &str, peer: &str) -> Result<u64> {
    let revision = feed["revision"].as_u64().ok_or(INVALID)?;
    if !hex(text(feed, "epoch")?, 64) {
        return Err(INVALID.into());
    }
    if feed["saved"] == true {
        validate_page(feed, me, peer)?;
    } else {
        validate_messages(feed, me, peer, false)?;
    }
    Ok(revision)
}
impl Chat {
    pub fn open(&mut self, epoch: String) {
        *self = Self {
            epoch,
            ..Self::default()
        };
    }

    pub fn restore(
        &mut self,
        epoch: String,
        directory: &std::path::Path,
        project: &str,
        peer: &str,
    ) -> Result<()> {
        *self = Self::default();
        let history = history::History::open(directory, project, peer)?;
        let (views, more) = history.page(None)?;
        self.messages = views
            .into_iter()
            .map(|view| Message {
                view,
                attachment: None,
            })
            .collect();
        self.epoch = epoch;
        self.history = Some(history);
        self.more = more;
        Ok(())
    }
    pub fn epoch(&self) -> &str {
        &self.epoch
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn feed(&self) -> Value {
        let messages: Vec<_> = self.messages.iter().map(|m| &m.view).collect();
        json!({"epoch":self.epoch, "revision":self.revision, "messages":messages,"saved":self.history.is_some(),"more":self.more})
    }

    fn check(&self, op: &Value) -> Result<()> {
        if self.epoch.is_empty() || op["epoch"].as_str() != Some(self.epoch.as_str()) {
            return Err(EXPIRED.into());
        }
        Ok(())
    }

    fn publish(
        &mut self,
        author: &str,
        host: bool,
        mut view: Value,
        mut attachment: Option<Upload>,
    ) -> Result<()> {
        view["at"] = json!(chrono::Utc::now().timestamp_millis());
        view["author"] = json!(author);
        let size = attachment.as_ref().map_or(0, |f| f.size);
        if let Some(history) = &mut self.history {
            view["fromHost"] = json!(host);
            view["restored"] = json!(false);
            validate_saved(&view)?;
            history.append(
                &view,
                attachment.as_ref().map(|file| file.bytes.as_slice()),
                CHUNK,
            )?;
            // Materialize only a requested chunk when downloading.
            attachment = None;
        }
        self.sent_bytes += size;
        if self.messages.len() == 100 {
            self.messages.pop_front();
            self.more = self.history.is_some();
        }
        self.messages.push_back(Message { view, attachment });
        self.revision += 1;
        Ok(())
    }
    pub fn apply(&mut self, op: &Value, author: &str, host: bool) -> Result<()> {
        self.check(op)?;
        let kind = text(op, "kind")?;
        if kind == "chat" {
            let body = text(op, "text")?;
            if !valid_text(body) {
                return Err("Enter a message of up to 2,000 characters.".into());
            }
            return self.publish(author, host, json!({"id":random()?, "text":body}), None);
        }

        let id = text(op, "id")?;
        let role = host as usize;
        if kind == "file_begin" {
            let name = text(op, "name")?;
            let size = number(op, "size")?;
            let sha256 = text(op, "sha256")?;
            if !safe_filename(name) {
                return Err("Choose a safe filename and a supported file type.".into());
            }
            if !(1..=10 * MIB).contains(&size) {
                return Err("Choose a nonempty file no larger than 10 MiB.".into());
            }
            if !hex(id, 32)
                || !hex(sha256, 64)
                || self.messages.iter().any(|m| m.view["id"] == id)
                || self.pending.iter().flatten().any(|p| p.id == id)
            {
                return Err(INVALID_FILE.into());
            }

            if let Some(history) = &self.history
                && history.contains(id)?
            {
                return Err(INVALID_FILE.into());
            }
            // Count completed uploads for the entire admission, even when
            // paged out. Messages from a previous admission do not count.
            let used = self.sent_bytes + self.pending[1 - role].as_ref().map_or(0, |f| f.size);
            if used + size > 32 * MIB {
                return Err("This conversation has reached its 32 MiB file limit.".into());
            }
            self.pending[role] = Some(Upload {
                host,
                id: id.into(),
                name: name.into(),
                size,
                sha256: sha256.into(),
                bytes: Vec::new(),
                task: if op.get("taskId").is_some() {
                    if self.history.is_none() {
                        return Err("Update both apps to attach files to work items.".into());
                    }
                    Some((text(op,"taskId")?.into(), text(op,"taskKey")?.into()))
                } else { None },
            });
            return Ok(());
        }

        let slot = &mut self.pending[role];
        let file = slot.as_mut().filter(|f| f.id == id).ok_or(INVALID_FILE)?;
        if kind == "file_cancel" {
            *slot = None;
            return Ok(());
        }
        if kind != "file_chunk" || number(op, "offset")? != file.bytes.len() {
            return Err(INVALID_FILE.into());
        }
        let data = text(op, "data")?;
        let expected = CHUNK.min(file.size - file.bytes.len());
        if data.len() != expected.div_ceil(3) * 4 {
            return Err(INVALID_FILE.into());
        }
        let chunk = STANDARD.decode(data).map_err(|_| INVALID_FILE)?;
        if chunk.len() != expected {
            return Err(INVALID_FILE.into());
        }
        if file.bytes.is_empty() {
            file.bytes
                .try_reserve_exact(file.size)
                .map_err(|_| "Insufficient memory for this file.")?;
        }
        file.bytes.extend_from_slice(&chunk);
        if file.bytes.len() == file.size {
            let done = slot.take().ok_or(INVALID_FILE)?;
            let digest: String = Sha256::digest(&done.bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            if digest != done.sha256 {
                return Err("File verification failed. Send it again.".into());
            }
            let mut view =
                json!({"id":done.id,"file":{"name":done.name,"size":done.size,"sha256":digest}});
            if let Some((id,key)) = &done.task {
                view["taskId"] = json!(id);
                view["taskKey"] = json!(key);
            }
            self.publish(author, host, view, Some(done))?;
        }
        Ok(())
    }

    pub fn sync(&self, cursor:&Value, project:&str, guest:&str) -> Result<Value> {
        self.history.as_ref().ok_or(EXPIRED)?.sync(cursor, project, guest)
    }

    pub fn read(&self, op: &Value, host: bool) -> Result<Value> {
        self.check(op)?;
        if text(op, "kind")? == "task_files" {
            return self.history.as_ref().ok_or(EXPIRED)?.task_files(text(op,"taskId")?);
        }
        if text(op, "kind")? == "chat_before" {
            let before = text(op, "before")?;
            if !hex(before, 32) && !hex(before, 64) {
                return Err(INVALID.into());
            }
            let (messages, more) = self.history.as_ref().ok_or(EXPIRED)?.page(Some(before))?;
            return Ok(json!({"messages":messages,"more":more}));
        }
        if text(op, "kind")? != "file_read" {
            return Err(INVALID_FILE.into());
        }
        let id = text(op, "id")?;
        let offset = number(op, "offset")?;
        if !hex(id, 32) || offset % CHUNK != 0 || offset >= 10 * MIB {
            return Err(INVALID_FILE.into());
        }
        if let Some(history) = &self.history {
            let bytes = history.read_chunk(id, offset, host, CHUNK)?;
            return Ok(json!({"data":STANDARD.encode(bytes)}));
        }
        let file = self
            .messages
            .iter()
            .filter_map(|m| m.attachment.as_ref())
            .find(|f| f.host != host && f.id == id)
            .ok_or("File unavailable.")?;
        if offset >= file.size {
            return Err(INVALID_FILE.into());
        }
        Ok(json!({"data": STANDARD.encode(&file.bytes[offset..file.size.min(offset + CHUNK)])}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0123456789abcdef0123456789abcdef";
    fn begin(bytes: &[u8]) -> Value {
        let hash: String = Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        json!({"epoch":"A","kind":"file_begin","id":ID,"name":"photo.bin","size":bytes.len(),"sha256":hash})
    }
    fn chunk(bytes: &[u8], offset: usize) -> Value {
        json!({"epoch":"A","kind":"file_chunk","id":ID,"offset":offset,"data":STANDARD.encode(bytes)})
    }

    #[test]
    fn binary_is_recipient_only_and_expires() {
        let bytes: Vec<_> = (0..CHUNK + 17).map(|i| i as u8).collect();
        let mut chat = Chat::default();
        assert!(chat.apply(&begin(&bytes), "Host", true).is_err());
        chat.open("A".into());
        chat.apply(&begin(&bytes), "Host", true).unwrap();
        let read = json!({"epoch":"A","kind":"file_read","id":ID,"offset":0});
        let first = chunk(&bytes[..CHUNK], 0);
        assert!(chat.apply(&first, "Guest", false).is_err());
        assert!(
            chat.apply(
                &json!({"epoch":"A","kind":"file_cancel","id":ID}),
                "Guest",
                false
            )
            .is_err()
        );
        chat.apply(&first, "Host", true).unwrap();
        assert!(chat.apply(&first, "Host", true).is_err());
        assert!(chat.read(&read, false).is_err());
        assert_eq!(chat.revision(), 0);
        chat.apply(&chunk(&bytes[CHUNK..], CHUNK), "Host", true)
            .unwrap();
        assert!(chat.read(&read, true).is_err());
        assert_eq!(chat.feed()["messages"][0]["file"]["size"], bytes.len());
        assert_eq!(chat.revision(), 1);
        let mut output = Vec::new();
        for offset in [0, CHUNK] {
            let mut request = read.clone();
            request["offset"] = json!(offset);
            let result = chat.read(&request, false).unwrap();
            output.extend(STANDARD.decode(result["data"].as_str().unwrap()).unwrap());
        }
        assert_eq!(output, bytes);
        chat.open("B".into());
        assert!(chat.read(&read, false).is_err());
        assert!(chat.apply(&begin(&bytes), "Host", true).is_err());
        assert!(chat.feed()["messages"].as_array().unwrap().is_empty());
    }

    #[test]
    fn failed_hash_never_publishes_and_new_upload_can_replace() {
        let mut chat = Chat::default();
        chat.open("A".into());
        chat.apply(&begin(b"abc"), "Guest", false).unwrap();
        assert!(chat.apply(&chunk(b"def", 0), "Guest", false).is_err());
        assert_eq!(chat.revision(), 0);
        chat.apply(&begin(b"abc"), "Guest", false).unwrap();
        let mut replacement = begin(b"xyz");
        replacement["id"] = json!("b".repeat(32));
        chat.apply(&replacement, "Guest", false).unwrap();
        assert!(chat.apply(&chunk(b"abc", 0), "Guest", false).is_err());
    }

    #[test]
    fn file_and_message_limits() {
        for bad in [
            "../escape",
            r"dir\a.pdf",
            "COM1.jpg",
            "LPT².txt",
            "nul .txt",
            "abc:ads",
            "dot.",
            "file.Ps1",
            "a.LNK.txt",
            "p\u{202e}fdp.exe",
            "a\nb",
        ] {
            assert!(!safe_filename(bad));
        }
        let mut chat = Chat::default();
        chat.open("A".into());
        for size in [0, 10 * MIB + 1] {
            let mut bad = begin(b"a");
            bad["size"] = json!(size);
            assert!(chat.apply(&bad, "Host", true).is_err());
        }
        assert!(
            chat.apply(
                &json!({"kind":"chat","epoch":"A","text":"a".repeat(2001)}),
                "Host",
                true
            )
            .is_err()
        );
        for i in 0..101 {
            chat.apply(
                &json!({"kind":"chat","epoch":"A","text":i.to_string()}),
                "Host",
                true,
            )
            .unwrap();
        }
        let feed = chat.feed();
        assert_eq!(feed["messages"].as_array().unwrap().len(), 100);
        assert_eq!(feed["messages"][0]["text"], "1");
    }

    fn storage() -> (
        std::path::PathBuf,
        Arc<openboard_core::ProjectStore>,
        String,
    ) {
        let directory = std::env::temp_dir().join(format!("pmt-chat-{}", random().unwrap()));
        let db = openboard_core::ProjectStore::open(
            directory.join("p-manage.sqlite").display().to_string(),
        )
        .unwrap();
        let project = db.create_project("Approved".into()).unwrap();
        (directory, db, project.id)
    }

    #[test]
    fn persistent_chat_pages_restore_and_isolate_both_participants() {
        let (dir, db, project) = storage();
        let other = db.create_project("Other".into()).unwrap().id;
        let mut chat = Chat::default();
        chat.restore("A".into(), &dir, &project, "peer-one")
            .unwrap();
        let mut data = vec![0xa5; CHUNK];
        data.extend_from_slice(b"last-chunk-canary");
        chat.apply(&begin(&data), "Host", true).unwrap();
        chat.apply(&chunk(&data[..CHUNK], 0), "Host", true).unwrap();
        assert!(chat.feed()["messages"].as_array().unwrap().is_empty());
        chat.apply(&chunk(&data[CHUNK..], CHUNK), "Host", true)
            .unwrap();
        let read = |epoch: &str| json!({"kind":"file_read","epoch":epoch,"id":ID,"offset":CHUNK});
        assert!(chat.read(&read("A"), true).is_err());
        assert_eq!(
            chat.read(&read("A"), false).unwrap()["data"],
            STANDARD.encode(&data[CHUNK..])
        );
        assert_eq!(chat.sent_bytes, data.len());
        for i in 1..=200 {
            chat.apply(
                &json!({"epoch":"A","kind":"chat","text":format!("message {i}")}),
                "Old guest",
                false,
            )
            .unwrap();
        }
        assert!(chat.read(&read("A"), true).is_err());
        assert!(chat.read(&read("A"), false).is_ok());
        assert!(chat.apply(&begin(&data), "Host", true).is_err());
        let prior = chat.feed();
        assert_eq!(prior["saved"], true);
        assert_eq!(prior["more"], true);
        assert_eq!(prior["messages"][0]["text"], "message 101");
        let before = |epoch: &str, page: &Value| json!({"epoch":epoch,"kind":"chat_before","before":page["messages"][0]["id"]});
        for (p, peer) in [(&project, "peer-two"), (&other, "peer-one")] {
            chat.restore("B".into(), &dir, p, peer).unwrap();
            assert_eq!(chat.feed()["messages"], json!([]));
            assert!(chat.read(&read("B"), false).is_err());
            assert!(chat.read(&before("B", &prior), false).is_err());
        }
        drop(chat);
        drop(db);
        let epoch = random().unwrap();
        let mut chat = Chat::default();
        chat.restore(epoch.clone(), &dir, &project, "peer-one")
            .unwrap();
        let feed = chat.feed();
        assert!(validate_feed(&feed, "Renamed", "New host").is_ok());
        assert_eq!(feed["messages"][99]["text"], "message 200");
        assert_eq!(feed["messages"][99]["restored"], true);
        assert_eq!(feed["messages"][99]["fromHost"], false);
        let middle = chat.read(&before(&epoch, &feed), false).unwrap();
        assert_eq!(middle["messages"][0]["text"], "message 1");
        assert_eq!(middle["more"], true);
        let first = chat.read(&before(&epoch, &middle), true).unwrap();
        assert_eq!(first["more"], false);
        assert_eq!(first["messages"][0]["id"], ID);
        assert_eq!(first["messages"][0]["fromHost"], true);
        assert_eq!(first["messages"][0]["restored"], true);
        assert_eq!(chat.sent_bytes, 0);
        assert!(chat.read(&read("A"), false).is_err());
        for host in [true, false] {
            assert_eq!(
                chat.read(&read(&epoch), host).unwrap()["data"],
                STANDARD.encode(&data[CHUNK..])
            );
        }
        chat.apply(
            &json!({"epoch":epoch,"kind":"chat","text":"New message"}),
            "Renamed",
            false,
        )
        .unwrap();
        assert_eq!(chat.feed()["messages"][99]["restored"], false);
        assert!(validate_feed(&chat.feed(), "Renamed", "New host").is_ok());
        assert!(validate_feed(&chat.feed(), "Different", "New host").is_err());
    }

    #[test]
    fn persistent_chat_is_protected_atomic_and_deleted_with_the_project() {
        let (dir, db, project) = storage();
        let mut chat = Chat::default();
        chat.restore("A".into(), &dir, &project, "peer").unwrap();
        let conn = rusqlite::Connection::open(dir.join("p-manage.sqlite")).unwrap();
        let count = |table: &str| {
            conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        };
        let bytes = b"attachment-private-canary";
        conn.execute_batch("CREATE TRIGGER fail_chunk BEFORE INSERT ON together_chat_chunk BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        chat.apply(&begin(bytes), "Host", true).unwrap();
        assert!(chat.apply(&chunk(bytes, 0), "Host", true).is_err());
        assert_eq!(count("together_chat"), 0);
        assert_eq!(chat.sent_bytes, 0);
        assert_eq!(chat.revision(), 0);
        conn.execute_batch("DROP TRIGGER fail_chunk").unwrap();
        chat.apply(&begin(bytes), "Host", true).unwrap();
        chat.apply(&chunk(bytes, 0), "Host", true).unwrap();
        chat.apply(
            &json!({"epoch":"A","kind":"chat","text":"message-private-canary"}),
            "Guest",
            false,
        )
        .unwrap();
        for table in ["together_chat", "together_chat_chunk"] {
            let n:i64=conn.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE instr(payload,'private-canary') OR instr(payload,'photo.bin')"),[],|r|r.get(0)).unwrap();
            assert_eq!(n, 0);
        }
        assert!(!db.export_json().unwrap().contains("private-canary"));
        assert_eq!(count("together_chat"), 2);
        assert_eq!(count("together_chat_chunk"), 1);
        db.delete_project(project.clone()).unwrap();
        assert_eq!(count("together_chat"), 0);
        assert_eq!(count("together_chat_chunk"), 0);
        assert!(chat.restore("B".into(), &dir, &project, "peer").is_err());
        assert_eq!(chat.epoch(), "");
    }

    #[test]
    fn history_validates_names_authorship_and_text() {
        let mut page = json!({"more":false,"messages":[{"id":"a".repeat(64),"text":"History","at":1,"author":"Former guest","fromHost":false,"restored":true}]});
        assert!(validate_page(&page, "Guest", "Host").is_ok());
        page["messages"][0]["author"] = json!("a".repeat(33));
        assert!(validate_page(&page, "Guest", "Host").is_err());
        page["messages"][0]["author"] = json!("Host");
        page["messages"][0]["restored"] = json!(false);
        assert!(validate_page(&page, "Guest", "Host").is_err());
        page["messages"][0]["fromHost"] = json!(true);
        assert!(validate_page(&page, "Guest", "Host").is_ok());
        page["messages"][0]["text"] = json!("bad\u{202e}control");
        assert!(validate_page(&page, "Guest", "Host").is_err());
    }
}
