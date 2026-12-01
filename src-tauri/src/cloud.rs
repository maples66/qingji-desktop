/* 轻记 · 云存储核心
 *
 * 存储载体：QQ 邮箱的一个专用文件夹（默认「轻记云存储」）。
 * 每次同步写一封邮件，正文是 JSON 封包；读取时取「更新时间最新」的那封。
 *
 * 同步规则（按需求）：
 *   - 第一次云存储 → 把本地上传
 *   - 本地无数据，或本地数据更新时间早于云端 → 把云端同步到本地
 *   - 否则 → 把本地上传
 */
use crate::imap::{self, utf7, ImapConn};
use serde_json::{json, Value};
use std::io::{Read, Write};

/// QQ 邮箱 IMAP 服务器
pub const IMAP_HOST: &str = "imap.qq.com";
pub const IMAP_PORT: u16 = 993;
/// 云端文件夹名（中文，需 UTF-7 编码后发往服务器）
pub const DEFAULT_FOLDER: &str = "轻记云存储";
/// 邮件主题前缀：用于识别「哪些邮件是轻记的同步封包」
pub const SUBJECT_PREFIX: &str = "[轻记云同步]";

/// 云存储配置（存于用户配置文件中）
#[derive(Clone, Debug, Default)]
pub struct CloudConfig {
    pub enabled: bool,
    /// QQ 邮箱地址（完整，如 123456@qq.com）
    pub email: String,
    /// 授权码（DPAPI 加密后的密文，base64）
    pub secret_enc: String,
    /// 云端文件夹名
    pub folder: String,
    /// 自动同步间隔（分钟）；0 表示不自动同步
    pub interval_min: u32,
    /// 上次同步时间戳（毫秒）
    pub last_sync: i64,
    /// 上次同步结果摘要（给界面显示）
    pub last_status: String,
}

impl CloudConfig {
    pub fn folder_name(&self) -> &str {
        if self.folder.trim().is_empty() {
            DEFAULT_FOLDER
        } else {
            self.folder.trim()
        }
    }
}

/// 同步结果
#[derive(Debug, Clone)]
pub struct SyncOutcome {
    /// uploaded | downloaded | uptodate
    pub action: String,
    pub message: String,
    /// 云端封包的更新时间（毫秒）
    pub cloud_updated: i64,
    /// 本地数据的更新时间（毫秒）
    pub local_updated: i64,
    pub note_count: usize,
}

impl SyncOutcome {
    pub fn to_json(&self) -> Value {
        json!({
            "action": self.action,
            "message": self.message,
            "cloudUpdated": self.cloud_updated,
            "localUpdated": self.local_updated,
            "noteCount": self.note_count,
        })
    }
}

/// 一个同步封包：云端与本地之间传递的数据
#[derive(Debug, Clone)]
pub struct Envelope {
    /// 数据更新时间（毫秒）——冲突判定的唯一依据
    pub updated: i64,
    /// 封包格式版本
    pub version: u32,
    /// 笔记数据（notes + cats）
    pub notes: Value,
}

/// 取出本地数据的「更新时间」：取所有笔记 updated 的最大值。
/// 没有笔记时返回 0（视为无数据）。
pub fn local_updated(notes: &Value) -> i64 {
    let arr = match notes.get("notes").and_then(|v| v.as_array()) {
        Some(a) => a,
        None => return 0,
    };
    arr.iter()
        .filter_map(|n| n.get("updated").and_then(|v| v.as_i64()))
        .max()
        .unwrap_or(0)
}

/// 打包为 JSON 文本
pub fn encode_envelope(env: &Envelope) -> String {
    json!({
        "app": "qingji",
        "version": env.version,
        "updated": env.updated,
        "notes": env.notes,
    })
    .to_string()
}

/// 解析 JSON 文本为封包；格式不对时返回 None
pub fn decode_envelope(text: &str) -> Option<Envelope> {
    let v: Value = serde_json::from_str(text.trim()).ok()?;
    if v.get("app").and_then(|a| a.as_str()) != Some("qingji") {
        return None;
    }
    let updated = v.get("updated").and_then(|u| u.as_i64()).unwrap_or(0);
    let version = v.get("version").and_then(|u| u.as_u64()).unwrap_or(1) as u32;
    let notes = v.get("notes").cloned().unwrap_or(json!({"notes":[],"cats":[]}));
    Some(Envelope {
        updated,
        version,
        notes,
    })
}

/// 从一封邮件的原始文本里取出封包 JSON。
/// 邮件结构：头部若干行，空行，然后正文。正文末尾可能有签名等噪声，
/// 这里取从第一个 '{' 到最后一个 '}' 的部分。
pub fn extract_envelope_from_mail(raw: &str) -> Option<Envelope> {
    let start = raw.find('{')?;
    let end = raw.rfind('}')?;
    if end < start {
        return None;
    }
    decode_envelope(&raw[start..=end])
}

/// 构造一封同步封包邮件
pub fn build_mail(env: &Envelope) -> String {
    let body = encode_envelope(env);
    format!(
        "Date: {}\r\nSubject: {} {}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n{}\r\n",
        rfc2822_date(),
        SUBJECT_PREFIX,
        env.updated,
        body
    )
}

/// 生成 RFC2822 日期（不需要时区精度，够用）
fn rfc2822_date() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let days = now.div_euclid(86400);
    let secs = now.rem_euclid(86400);
    let (h, m, s) = (secs / 3600, (secs % 3600) / 60, secs % 60);
    // 2000-01-01 是第 10957 天
    let (y, mo, d) = civil_from_days(days + 10957);
    format!(
        "{}, {:02} {} {} {:02}:{:02}:{:02} +0000",
        WEEKDAYS[days.rem_euclid(7) as usize],
        d,
        MONTHS[(mo - 1) as usize],
        y,
        h,
        m,
        s
    )
}
const WEEKDAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// 由「自 1970-01-01 起的天数」求公历年月日（Howard Hinnant 算法）
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as i64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 邮箱连接（TLS）
pub struct CloudClient {
    conn: ImapConn<native_tls::TlsStream<std::net::TcpStream>>,
}

impl CloudClient {
    /// 建立连接并登录。email 与 secret 为 QQ 邮箱地址与授权码。
    pub fn connect(email: &str, secret: &str, version: &str) -> Result<Self, String> {
        let tls = native_tls::TlsConnector::builder()
            .build()
            .map_err(|e| format!("TLS 初始化失败：{}", e))?;
        let tcp = std::net::TcpStream::connect((IMAP_HOST, IMAP_PORT))
            .map_err(|e| format!("无法连接 {}:{}：{}", IMAP_HOST, IMAP_PORT, e))?;
        tcp.set_read_timeout(Some(std::time::Duration::from_secs(60)))
            .ok();
        tcp.set_write_timeout(Some(std::time::Duration::from_secs(60)))
            .ok();
        let tls_stream = tls
            .connect(IMAP_HOST, tcp)
            .map_err(|e| format!("TLS 握手失败：{}", e))?;
        let mut conn = ImapConn::new(tls_stream);
        conn.read_greeting().map_err(|e| e.to_string())?;
        // QQ 邮箱要求登录前先发 ID 命令，否则拒绝登录
        conn.send_id("QingJi", version).map_err(|e| e.to_string())?;
        conn.login(email, secret).map_err(|e| e.to_string())?;
        Ok(CloudClient { conn })
    }

    /// 列出邮箱里的文件夹（显示名）
    pub fn folders(&mut self) -> Result<Vec<String>, String> {
        self.conn
            .list()
            .map(|v| v.into_iter().map(|(d, _)| d).collect())
            .map_err(|e| e.to_string())
    }

    /// 读取云端最新的封包（没有则返回 None）
    pub fn fetch_latest(&mut self, folder: &str) -> Result<Option<Envelope>, String> {
        fetch_latest_on(&mut self.conn, folder)
    }

    /// 把封包写入云端，并清理掉除最新一封以外的旧封包邮件
    pub fn push(&mut self, folder: &str, env: &Envelope) -> Result<(), String> {
        push_on(&mut self.conn, folder, env)
    }
}

/// 从「已登录」的 IMAP 连接读取云端最新封包（泛型以支持 mock 服务器测试）
pub fn fetch_latest_on<S: Read + Write>(
    conn: &mut ImapConn<S>,
    folder: &str,
) -> Result<Option<Envelope>, String> {
    let enc = utf7::encode(folder);
    // 云端文件夹还不存在（QQ 邮箱不会因 APPEND 自动建）→ 视为云端无数据
    let count = match conn.select(&enc) {
        Ok(c) => c,
        Err(crate::imap::ImapError::NotFound(_)) => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    if count == 0 {
        return Ok(None);
    }
    let hits = conn.search("ALL").map_err(|e| e.to_string())?;
    let mut best: Option<Envelope> = None;
    // 从新到旧遍历，找到第一个能解出封包的邮件
    for (seq, _) in hits.iter().rev() {
        let raw = match conn.fetch_body(*seq) {
            Ok(r) => r,
            Err(_) => continue,
        };
        if let Some(env) = extract_envelope_from_mail(&raw) {
            match &best {
                Some(b) if b.updated >= env.updated => {}
                _ => best = Some(env),
            }
        }
    }
    Ok(best)
}

/// 向「已登录」的 IMAP 连接上传封包，并清理旧封包（泛型以支持 mock 服务器测试）
pub fn push_on<S: Read + Write>(
    conn: &mut ImapConn<S>,
    folder: &str,
    env: &Envelope,
) -> Result<(), String> {
    let enc = utf7::encode(folder);
    let mail = build_mail(env);
    // 文件夹不存在时先创建（QQ 邮箱：SELECT/APPEND 到不存在的文件夹会报 NONEXISTENT）
    if let Err(crate::imap::ImapError::NotFound(_)) = conn.select(&enc) {
        conn.create(&enc).map_err(|e| e.to_string())?;
    }
    conn.append(&enc, &mail).map_err(|e| e.to_string())?;
    // 清理旧封包，避免邮箱里堆积
    let _ = conn.select(&enc);
    if let Ok(hits) = conn.search("ALL") {
        let seqs: Vec<u32> = hits.iter().map(|(s, _)| *s).collect();
        if seqs.len() > 1 {
            // 保留最后一封（最新追加的），删除其余
            let old: Vec<u32> = seqs[..seqs.len() - 1].to_vec();
            let _ = conn.delete(&old);
        }
    }
    Ok(())
}

/// 纯函数：依据本地与云端状态决定同步方向。
/// 便于单测覆盖各种组合。两端更新时间相同视为一致（不触发同步）。
pub fn decide_action(local_updated: i64, local_has_notes: bool, cloud: Option<i64>) -> &'static str {
    match cloud {
        // 云端还没有任何封包：第一次云存储 → 上传本地
        None => "upload",
        Some(cu) => {
            if !local_has_notes {
                // 本地无数据 → 从云端恢复
                "download"
            } else if local_updated < cu {
                // 本地更新时间早于云端 → 以云端为准
                "download"
            } else if local_updated == cu {
                // 两端一致 → 不触发同步
                "uptodate"
            } else {
                // 本地更新 → 上传本地
                "upload"
            }
        }
    }
}

/// 从配置里解出明文授权码（DPAPI 解密）
pub fn decrypt_secret(cfg: &CloudConfig) -> Result<String, String> {
    if cfg.secret_enc.is_empty() {
        return Err("尚未配置授权码".into());
    }
    let raw = utf7::b64_decode(&cfg.secret_enc);
    crate::crypto::dpapi_unprotect(&raw).map_err(|_| {
        "授权码无法在本机解密（可能重装过系统或清理过用户数据）。请在 设置 → 云存储 重新填写 QQ 邮箱授权码，保存后即可继续同步".to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn 本地更新时间取笔记最大值() {
        let v = json!({"notes":[
            {"id":"a","updated":100},
            {"id":"b","updated":300},
            {"id":"c","updated":200}
        ]});
        assert_eq!(local_updated(&v), 300);
    }

    #[test]
    fn 空数据更新时间为零() {
        assert_eq!(local_updated(&json!({"notes":[]})), 0);
        assert_eq!(local_updated(&json!({})), 0);
    }

    #[test]
    fn 云端无封包时上传() {
        assert_eq!(decide_action(100, true, None), "upload");
        assert_eq!(decide_action(0, false, None), "upload");
    }

    #[test]
    fn 本地无数据时下载() {
        assert_eq!(decide_action(0, false, Some(500)), "download");
    }

    #[test]
    fn 本地早于云端时下载() {
        assert_eq!(decide_action(100, true, Some(500)), "download");
    }

    #[test]
    fn 两端一致不触发同步() {
        assert_eq!(decide_action(500, true, Some(500)), "uptodate");
    }

    #[test]
    fn 本地更新时上传() {
        assert_eq!(decide_action(600, true, Some(500)), "upload");
    }

    #[test]
    fn 封包往返() {
        let env = Envelope {
            updated: 12345,
            version: 1,
            notes: json!({"notes":[{"id":"a","title":"测试"}],"cats":[]}),
        };
        let text = encode_envelope(&env);
        let back = decode_envelope(&text).expect("应能解出");
        assert_eq!(back.updated, 12345);
        assert_eq!(back.notes["notes"][0]["title"], "测试");
    }

    #[test]
    fn 非轻记封包被拒绝() {
        assert!(decode_envelope("{\"app\":\"other\",\"updated\":1}").is_none());
        assert!(decode_envelope("not json").is_none());
    }

    #[test]
    fn 从邮件正文提取封包() {
        let env = Envelope {
            updated: 777,
            version: 1,
            notes: json!({"notes":[],"cats":[]}),
        };
        let mail = build_mail(&env);
        let got = extract_envelope_from_mail(&mail).expect("应能提取");
        assert_eq!(got.updated, 777);
    }

    #[test]
    fn 邮件主题带标记() {
        let env = Envelope {
            updated: 1,
            version: 1,
            notes: json!({"notes":[]}),
        };
        assert!(build_mail(&env).contains(SUBJECT_PREFIX));
    }
}

#[cfg(test)]
mod mock_server_tests {
    use super::*;
    use crate::imap::ImapConn;
    use serde_json::json;
    use std::io::{BufRead as _, Read as _, Write as _};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};

    /// 一个最小但协议正确的 IMAP mock：验证 fetch/push 的完整闭环。
    struct MockMailbox {
        mails: Vec<String>,
        deleted: Vec<u32>,
        /// 云端文件夹是否存在（模拟 QQ 邮箱：不存在时 SELECT/APPEND 返回 NO）
        folder_exists: bool,
    }

    fn send(raw: &mut TcpStream, s: &str) {
        raw.write_all(s.as_bytes()).unwrap();
        raw.flush().unwrap();
    }
    fn send_ok(raw: &mut TcpStream, tag: &str, extra: &str) {
        send(raw, &format!("{} OK {}\r\n", tag, extra));
    }

    fn spawn_mock(listener: TcpListener, mailbox: Arc<Mutex<MockMailbox>>, reject_pass: &'static str) {
        std::thread::spawn(move || {
            let (sock, _) = match listener.accept() {
                Ok(x) => x,
                Err(_) => return,
            };
            let mut raw = sock.try_clone().unwrap();
            let mut reader = std::io::BufReader::new(sock);
            send(&mut raw, "* OK mock ready\r\n");
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    return;
                }
                let t = line.trim_end().to_string();
                let tag = t.split_whitespace().next().unwrap_or("").to_string();
                let upper = t.to_ascii_uppercase();
                if upper.contains(" ID ") {
                    send_ok(&mut raw, &tag, "ID done");
                    continue;
                }
                if upper.contains(" LOGIN ") {
                    let rejected = t.contains(&format!("\"{}\"", reject_pass));
                    if rejected {
                        send(&mut raw, &format!("{} NO [AUTHENTICATIONFAILED] Login failed.\r\n", tag));
                        continue;
                    }
                    send_ok(&mut raw, &tag, "LOGIN done");
                    continue;
                }
                if upper.contains(" LIST ") {
                    send(&mut raw, "* LIST (\\HasNoChildren) \"/\" \"&X9uYhOHmv-\"\r\n");
                    send_ok(&mut raw, &tag, "LIST done");
                    continue;
                }
                if upper.contains(" SELECT ") {
                    let mb = mailbox.lock().unwrap();
                    if !mb.folder_exists {
                        drop(mb);
                        send(&mut raw, &format!("{} NO [NONEXISTENT] Folder not exist!\r\n", tag));
                        continue;
                    }
                    let n = mb.mails.len();
                    drop(mb);
                    send(&mut raw, &format!("* {} EXISTS\r\n", n));
                    send_ok(&mut raw, &tag, "[READ-WRITE] SELECT done");
                    continue;
                }
                if upper.contains(" CREATE ") {
                    let mut mb = mailbox.lock().unwrap();
                    if mb.folder_exists {
                        send(&mut raw, &format!("{} NO Folder already exists\r\n", tag));
                    } else {
                        mb.folder_exists = true;
                        send_ok(&mut raw, &tag, "CREATE done");
                    }
                    continue;
                }
                if upper.contains(" SEARCH ") || upper.ends_with(" SEARCH") {
                    let mb = mailbox.lock().unwrap();
                    let seqs: Vec<String> = (1..=mb.mails.len()).map(|i| i.to_string()).collect();
                    if seqs.is_empty() {
                        send(&mut raw, "* SEARCH\r\n");
                    } else {
                        send(&mut raw, &format!("* SEARCH {}\r\n", seqs.join(" ")));
                    }
                    send_ok(&mut raw, &tag, "SEARCH done");
                    continue;
                }
                if upper.contains(" UID FETCH ") {
                    let mb = mailbox.lock().unwrap();
                    let lines: Vec<String> = mb
                        .mails
                        .iter()
                        .enumerate()
                        .map(|(i, _)| format!("* {} FETCH (UID {})\r\n", i + 1, i + 1))
                        .collect();
                    for l in lines {
                        send(&mut raw, &l);
                    }
                    send_ok(&mut raw, &tag, "UID FETCH done");
                    continue;
                }
                if upper.contains(" FETCH ") && upper.contains("BODY.PEEK") {
                    let seq: usize = t
                        .split_whitespace()
                        .find_map(|tok| tok.parse::<usize>().ok())
                        .unwrap_or(1);
                    let mail = {
                        let mb = mailbox.lock().unwrap();
                        mb.mails.get(seq - 1).cloned()
                    };
                    if let Some(m) = mail {
                        send(&mut raw, &format!("* {} FETCH (BODY[] {{{}}}\r\n", seq, m.len()));
                        raw.write_all(m.as_bytes()).unwrap();
                        raw.flush().unwrap();
                        send(&mut raw, ")\r\n");
                    }
                    send_ok(&mut raw, &tag, "FETCH done");
                    continue;
                }
                if upper.contains(" APPEND ") {
                    // 模拟 QQ 邮箱：文件夹不存在时拒绝 APPEND
                    if !mailbox.lock().unwrap().folder_exists {
                        send(&mut raw, &format!("{} NO [NONEXISTENT] Folder not exist!\r\n", tag));
                        continue;
                    }
                    // RFC 3501：先发继续请求，再按长度精确读取字面量
                    send(&mut raw, "+ Ready for literal data\r\n");
                    let n: usize = t
                        .rfind('{')
                        .map(|i| t[i + 1..t.len() - 1].parse().unwrap_or(0))
                        .unwrap_or(0);
                    let mut buf = vec![0u8; n + 2]; // 字面量 + CRLF
                    reader.read_exact(&mut buf).unwrap();
                    mailbox
                        .lock()
                        .unwrap()
                        .mails
                        .push(String::from_utf8_lossy(&buf[..n]).to_string());
                    send_ok(&mut raw, &tag, "APPEND done");
                    continue;
                }
                if upper.contains(" STORE ") {
                    {
                        let mut mb = mailbox.lock().unwrap();
                        for tok in t.split_whitespace().skip(2) {
                            if let Ok(s) = tok.parse::<u32>() {
                                mb.deleted.push(s);
                            }
                        }
                    }
                    send_ok(&mut raw, &tag, "STORE done");
                    continue;
                }
                if upper.contains(" EXPUNGE") {
                    let mut mb = mailbox.lock().unwrap();
                    let del: Vec<u32> = mb.deleted.drain(..).collect();
                    let mut keep = Vec::new();
                    for (i, m) in mb.mails.drain(..).enumerate() {
                        if !del.contains(&((i + 1) as u32)) {
                            keep.push(m);
                        }
                    }
                    mb.mails = keep;
                    send_ok(&mut raw, &tag, "EXPUNGE done");
                    continue;
                }
                if upper.contains(" LOGOUT ") {
                    send(&mut raw, "* BYE\r\n");
                    send_ok(&mut raw, &tag, "LOGOUT done");
                    return;
                }
                send(&mut raw, &format!("{} BAD unknown command\r\n", tag));
            }
        });
    }

    fn connect(addr: &str) -> ImapConn<TcpStream> {
        let s = TcpStream::connect(addr).unwrap();
        let mut c = ImapConn::new(s);
        c.read_greeting().unwrap();
        c
    }

    #[test]
    fn 登录失败给出原因() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap().to_string();
        spawn_mock(l, Arc::new(Mutex::new(MockMailbox { mails: vec![], deleted: vec![], folder_exists: false })), "badcode");
        let mut c = connect(&addr);
        c.send_id("QingJi", "test").unwrap();
        let err = c.login("u@qq.com", "badcode").unwrap_err();
        assert!(matches!(err, crate::imap::ImapError::Auth(_)), "应为登录错误：{:?}", err);
    }

    #[test]
    fn 云端为空时上传_再下载往返() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap().to_string();
        let mb = Arc::new(Mutex::new(MockMailbox { mails: vec![], deleted: vec![], folder_exists: false }));
        spawn_mock(l, mb.clone(), "never");
        let mut c = connect(&addr);
        c.send_id("QingJi", "test").unwrap();
        c.login("u@qq.com", "goodcode").unwrap();

        // 云端为空
        assert!(fetch_latest_on(&mut c, "轻记云存储").unwrap().is_none());

        // 上传两封（第二封应把第一封清掉）
        let env1 = Envelope { updated: 100, version: 1, notes: json!({"notes":[{"id":"a","title":"一"}],"cats":[]}) };
        push_on(&mut c, "轻记云存储", &env1).unwrap();
        let env2 = Envelope { updated: 200, version: 1, notes: json!({"notes":[{"id":"b","title":"二"}],"cats":[]}) };
        push_on(&mut c, "轻记云存储", &env2).unwrap();

        // 只保留最新一封
        assert_eq!(mb.lock().unwrap().mails.len(), 1, "旧封包应被清理");

        // 下载并还原
        let got = fetch_latest_on(&mut c, "轻记云存储").unwrap().expect("应取到封包");
        assert_eq!(got.updated, 200);
        assert_eq!(got.notes["notes"][0]["title"], "二");
    }

    #[test]
    fn 多封时取更新时间最新() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap().to_string();
        let mb = Arc::new(Mutex::new(MockMailbox { mails: vec![], deleted: vec![], folder_exists: true }));
        spawn_mock(l, mb.clone(), "never");
        let mut c = connect(&addr);
        c.send_id("Q", "1").unwrap();
        c.login("u", "p").unwrap();
        // 直接塞三封（绕过 push 的清理），验证取最新而非最后一封
        for up in [300i64, 900, 600] {
            let env = Envelope { updated: up, version: 1, notes: json!({"notes":[]}) };
            mb.lock().unwrap().mails.push(build_mail(&env));
        }
        let got = fetch_latest_on(&mut c, "轻记云存储").unwrap().unwrap();
        assert_eq!(got.updated, 900, "应按 updated 取最新");
    }

    #[test]
    fn 文件夹不存在时自动创建后上传() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap().to_string();
        let mb = Arc::new(Mutex::new(MockMailbox { mails: vec![], deleted: vec![], folder_exists: false }));
        spawn_mock(l, mb.clone(), "never");
        let mut c = connect(&addr);
        c.send_id("Q", "1").unwrap();
        c.login("u", "p").unwrap();

        // 文件夹不存在：fetch 视为云端无数据（而非报错）
        assert!(fetch_latest_on(&mut c, "轻记云存储").unwrap().is_none());

        // push 会先 CREATE 再 APPEND
        let env = Envelope { updated: 50, version: 1, notes: json!({"notes":[{"id":"a","title":"首条"}],"cats":[]}) };
        push_on(&mut c, "轻记云存储", &env).unwrap();

        assert!(mb.lock().unwrap().folder_exists, "文件夹应被自动创建");
        assert_eq!(mb.lock().unwrap().mails.len(), 1, "封包应已写入");
        let got = fetch_latest_on(&mut c, "轻记云存储").unwrap().unwrap();
        assert_eq!(got.updated, 50);
        assert_eq!(got.notes["notes"][0]["title"], "首条");
    }
}
