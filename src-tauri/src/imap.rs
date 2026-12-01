/* 轻记 · 云存储：最小 IMAP 客户端（自研）
 *
 * 为什么不用 imap crate：
 *  1. QQ 邮箱 IMAP 登录前强制要求客户端发送 ID 命令（否则返回 Unsafe Login），
 *     而 imap crate 的未登录 Client 不暴露原始命令接口；
 *  2. QQ 邮箱的文件夹名是中文，IMAP 协议里用 modified UTF-7 编码，该 crate 不支持。
 *
 * 本模块只实现轻记需要的最小子集：
 *   ID / LOGIN / LIST / SELECT / SEARCH / FETCH / APPEND / STORE / EXPUNGE / LOGOUT
 *
 * IO 泛型化（泛型参数 S: Read + Write）便于用本地 mock 服务器做端到端测试。
 */
use std::io::{Read, Write};

/// modified UTF-7 编解码（IMAP 邮箱文件夹名用，RFC 3501 §5.1.3）
pub mod utf7 {
    /// 编码：ASCII 字符原样保留（'&' 写作 "&-"），非 ASCII 用 &<base64>- 表示
    pub fn encode(s: &str) -> String {
        let mut out = String::new();
        let mut units: Vec<u16> = Vec::new();
        let flush = |units: &mut Vec<u16>, out: &mut String| {
            if units.is_empty() {
                return;
            }
            let bytes: Vec<u8> = units
                .iter()
                .flat_map(|u| u.to_be_bytes())
                .collect();
            out.push('&');
            out.push_str(&b64_encode(&bytes).replace('/', ",").trim_end_matches('='));
            out.push('-');
            units.clear();
        };
        for ch in s.chars() {
            if ch == '&' {
                flush(&mut units, &mut out);
                out.push_str("&-");
            } else if ('\u{20}'..='\u{7e}').contains(&ch) {
                flush(&mut units, &mut out);
                out.push(ch);
            } else {
                let mut buf = [0u16; 2];
                units.extend_from_slice(ch.encode_utf16(&mut buf));
            }
        }
        flush(&mut units, &mut out);
        out
    }

    /// 解码：把 &<base64>- 还原为 UTF-16 码元
    pub fn decode(s: &str) -> String {
        let b = s.as_bytes();
        let mut out = String::new();
        let mut i = 0;
        while i < b.len() {
            if b[i] == b'&' {
                // 找到对应的 '-'
                let mut j = i + 1;
                while j < b.len() && b[j] != b'-' {
                    j += 1;
                }
                if j >= b.len() {
                    break;
                }
                let seg = &s[i + 1..j];
                if seg.is_empty() {
                    out.push('&'); // "&-" 表示字面量 '&'
                } else {
                    let raw = b64_decode(&seg.replace(',', "/"));
                    let mut u16s = Vec::with_capacity(raw.len() / 2);
                    let mut k = 0;
                    while k + 1 < raw.len() {
                        u16s.push(u16::from_be_bytes([raw[k], raw[k + 1]]));
                        k += 2;
                    }
                    out.push_str(&String::from_utf16_lossy(&u16s));
                }
                i = j + 1;
            } else {
                // 逐字符拷贝（ASCII 直接取，兼容 UTF-8 输入）
                let ch_len = utf8_len(b[i]);
                out.push_str(&s[i..i + ch_len]);
                i += ch_len;
            }
        }
        out
    }

    fn utf8_len(b: u8) -> usize {
        if b < 0x80 {
            1
        } else if b >> 5 == 0b110 {
            2
        } else if b >> 4 == 0b1110 {
            3
        } else if b >> 3 == 0b11110 {
            4
        } else {
            1
        }
    }

    const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn b64_encode(data: &[u8]) -> String {
        let mut out = String::new();
        for chunk in data.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = *chunk.get(1).unwrap_or(&0) as u32;
            let b2 = *chunk.get(2).unwrap_or(&0) as u32;
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(B64[(n >> 18) as usize & 63] as char);
            out.push(B64[(n >> 12) as usize & 63] as char);
            out.push(if chunk.len() > 1 {
                B64[(n >> 6) as usize & 63] as char
            } else {
                '='
            });
            out.push(if chunk.len() > 2 {
                B64[n as usize & 63] as char
            } else {
                '='
            });
        }
        out
    }

    pub fn b64_decode(s: &str) -> Vec<u8> {
        let mut acc: u32 = 0;
        let mut bits = 0;
        let mut out = Vec::new();
        for c in s.bytes() {
            if c == b'=' {
                break;
            }
            let v = match B64.iter().position(|x| *x == c) {
                Some(v) => v as u32,
                None => continue,
            };
            acc = (acc << 6) | v;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push(((acc >> bits) & 0xff) as u8);
            }
        }
        out
    }
}

/// IMAP 协议错误
#[derive(Debug)]
pub enum ImapError {
    Io(std::io::Error),
    Protocol(String),
    Auth(String),
    NotFound(String),
}

impl std::fmt::Display for ImapError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ImapError::Io(e) => write!(f, "网络错误：{}", e),
            ImapError::Protocol(s) => write!(f, "协议错误：{}", s),
            ImapError::Auth(s) => write!(f, "登录失败：{}", s),
            ImapError::NotFound(s) => write!(f, "未找到：{}", s),
        }
    }
}
impl From<std::io::Error> for ImapError {
    fn from(e: std::io::Error) -> Self {
        ImapError::Io(e)
    }
}
pub type Result<T> = std::result::Result<T, ImapError>;

/// 一个 IMAP 连接。泛型参数允许测试时注入 mock 服务器。
pub struct ImapConn<S: Read + Write> {
    stream: S,
    /// 读缓冲：按行切分用
    rbuf: Vec<u8>,
    tag: u32,
    /// 最近一次命令的完整响应（已按行切分）
    last_response: Vec<String>,
    /// FETCH 得到的邮件正文（按出现顺序）
    last_bodies: Vec<String>,
}

impl<S: Read + Write> ImapConn<S> {
    pub fn new(stream: S) -> Self {
        ImapConn {
            stream,
            rbuf: Vec::new(),
            tag: 0,
            last_response: Vec::new(),
            last_bodies: Vec::new(),
        }
    }

    /// 从缓冲区或底层流读取一行（含换行符则去掉），返回 None 表示连接结束
    fn read_line(&mut self) -> Result<Option<String>> {
        loop {
            if let Some(pos) = self.rbuf.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = self.rbuf.drain(..=pos).collect();
                let s = String::from_utf8_lossy(&line)
                    .trim_end_matches(['\r', '\n'])
                    .to_string();
                return Ok(Some(s));
            }
            let mut chunk = [0u8; 4096];
            let n = self.stream.read(&mut chunk)?;
            if n == 0 {
                if self.rbuf.is_empty() {
                    return Ok(None);
                }
                let s = String::from_utf8_lossy(&self.rbuf).to_string();
                self.rbuf.clear();
                return Ok(Some(s));
            }
            self.rbuf.extend_from_slice(&chunk[..n]);
        }
    }

    /// 精确读取 n 个字节（先从缓冲区取，再从底层流取）
    fn read_exact_bytes(&mut self, n: usize) -> Result<Vec<u8>> {
        let mut out = Vec::with_capacity(n);
        if !self.rbuf.is_empty() {
            let take = n.min(self.rbuf.len());
            out.extend_from_slice(&self.rbuf.drain(..take).collect::<Vec<_>>());
        }
        while out.len() < n {
            let mut chunk = vec![0u8; (n - out.len()).min(65536)];
            let got = self.stream.read(&mut chunk)?;
            if got == 0 {
                return Err(ImapError::Protocol("连接在读取正文时被关闭".into()));
            }
            out.extend_from_slice(&chunk[..got]);
        }
        Ok(out)
    }

    /// 读取服务器问候语
    pub fn read_greeting(&mut self) -> Result<()> {
        let line = self
            .read_line()?
            .ok_or_else(|| ImapError::Protocol("服务器未返回问候语".into()))?;
        if !line.starts_with("* OK") {
            return Err(ImapError::Protocol(format!("非预期问候语：{}", line.trim())));
        }
        Ok(())
    }

    fn next_tag(&mut self) -> String {
        self.tag += 1;
        format!("A{:04}", self.tag)
    }

    /// 执行一条命令，读取到以本命令 tag 结尾的响应。
    /// 返回 (状态, 未加标记的响应行)
    fn cmd(&mut self, cmd: &str) -> Result<(String, Vec<String>)> {
        self.cmd_with_literal(cmd, None)
    }

    /// 同 cmd，但可在命令行之后紧跟一段字面量数据（如 APPEND 的邮件正文）。
    /// RFC 3501：客户端必须等服务器返回「+ 」继续请求后才能发字面量；
    /// 若服务器直接给出未标记/结束响应（如 NO 拒绝），把该行放回缓冲区按普通响应处理，
    /// 不再发送字面量。
    fn cmd_with_literal(&mut self, cmd: &str, literal: Option<&[u8]>) -> Result<(String, Vec<String>)> {
        let tag = self.next_tag();
        let line = format!("{} {}\r\n", tag, cmd);
        self.stream.write_all(line.as_bytes())?;
        self.stream.flush()?;

        if let Some(data) = literal {
            let cont = self
                .read_line()?
                .ok_or_else(|| ImapError::Protocol("等待字面量继续请求时连接被关闭".into()))?;
            if cont.trim_start().starts_with('+') {
                self.stream.write_all(data)?;
                self.stream.write_all(b"\r\n")?;
                self.stream.flush()?;
            } else {
                // 服务器没有要字面量（多半是 NO/BAD 拒绝）：把这一行放回读取缓冲，
                // 让下面的循环按普通响应处理掉
                let mut back = cont.into_bytes();
                back.extend_from_slice(b"\r\n");
                self.rbuf.splice(0..0, back);
            }
        }

        let mut untagged: Vec<String> = Vec::new();
        let mut status = String::new();
        let mut body: Option<String> = None;

        loop {
            let trimmed = match self.read_line()? {
                Some(t) => t,
                None => return Err(ImapError::Protocol("连接被服务器关闭".into())),
            };

            if let Some(prefix) = trimmed.strip_prefix(&tag) {
                // 形如 "A0001 OK ..." / "A0001 NO ..."
                let rest = prefix.trim_start();
                let (code, msg) = match rest.split_once(' ') {
                    Some((c, m)) => (c.to_string(), m.to_string()),
                    None => (rest.to_string(), String::new()),
                };
                status = format!("{} {}", code, msg.trim());
                break;
            }

            if trimmed.starts_with('*') {
                untagged.push(trimmed[1..].trim_start().to_string());
                // FETCH 的字面量 {N} 形式需要单独读正文
                if let Some(n) = literal_len(&trimmed) {
                    let raw = self.read_exact_bytes(n)?;
                    body = Some(String::from_utf8_lossy(&raw).to_string());
                }
            }
        }
        self.last_response = untagged.clone();
        self.last_bodies = body.into_iter().collect();
        Ok((status, untagged))
    }

    /// 发送 ID 命令（QQ 邮箱登录前必须，否则拒绝登录）
    pub fn send_id(&mut self, name: &str, version: &str) -> Result<()> {
        let (status, _) = self.cmd(&format!(
            "ID (\"name\" \"{}\" \"version\" \"{}\")",
            name, version
        ))?;
        if !status.starts_with("OK") {
            return Err(ImapError::Protocol(format!("ID 命令被拒绝：{}", status)));
        }
        Ok(())
    }

    /// 登录。user 通常是完整邮箱地址，pass 是 QQ 邮箱的「授权码」而非登录密码。
    pub fn login(&mut self, user: &str, pass: &str) -> Result<()> {
        let (status, resp) = self.cmd(&format!("LOGIN {} {}", quote(user), quote(pass)))?;
        if status.starts_with("OK") {
            return Ok(());
        }
        // 提取服务端给出的可读原因
        let mut reason = status.clone();
        for r in &resp {
            if r.contains("AUTHENTICATIONFAILED")
                || r.contains("LOGIN failed")
                || r.contains("Invalid")
            {
                reason = r.clone();
                break;
            }
        }
        Err(ImapError::Auth(reason))
    }

    /// 列出所有文件夹，返回 (解码后的显示名, 原始协议名)
    pub fn list(&mut self) -> Result<Vec<(String, String)>> {
        let (status, resp) = self.cmd("LIST \"\" \"*\"")?;
        if !status.starts_with("OK") {
            return Err(ImapError::Protocol(format!("LIST 失败：{}", status)));
        }
        let mut out = Vec::new();
        for line in resp {
            if !line.to_ascii_uppercase().starts_with("LIST ") {
                continue;
            }
            // 形如: LIST (\HasNoChildren) "/" "INBOX"
            if let Some(raw) = last_quoted(line.split_whitespace().collect::<Vec<_>>().last().copied().unwrap_or("")) {
                out.push((utf7::decode(&raw), raw));
            }
        }
        Ok(out)
    }

    /// 创建文件夹（已存在时服务器一般返回 NO，调用方需容忍）
    pub fn create(&mut self, mailbox: &str) -> Result<()> {
        let (status, _) = self.cmd(&format!("CREATE {}", quote(mailbox)))?;
        if !status.starts_with("OK") {
            return Err(ImapError::Protocol(format!(
                "无法创建文件夹「{}」：{}",
                utf7::decode(mailbox),
                status
            )));
        }
        Ok(())
    }

    /// 选定文件夹
    pub fn select(&mut self, mailbox: &str) -> Result<u32> {
        let (status, resp) = self.cmd(&format!("SELECT {}", quote(mailbox)))?;
        if !status.starts_with("OK") {
            return Err(ImapError::NotFound(format!(
                "无法打开文件夹「{}」：{}",
                utf7::decode(mailbox),
                status
            )));
        }
        // 从 EXISTS 响应取邮件总数；未标记行形如 "3 EXISTS"（序号在前）
        let mut exists = 0u32;
        for r in &resp {
            let mut it = r.split_whitespace();
            if let (Some(n), Some("EXISTS")) = (it.next(), it.next()) {
                if let Ok(v) = n.parse::<u32>() {
                    exists = v;
                }
            }
        }
        Ok(exists)
    }

    /// 搜索满足条件的邮件序号，返回 (序号, uid)
    pub fn search(&mut self, query: &str) -> Result<Vec<(u32, u32)>> {
        let (status, resp) = self.cmd(&format!("SEARCH {}", query))?;
        if !status.starts_with("OK") {
            return Err(ImapError::Protocol(format!("SEARCH 失败：{}", status)));
        }
        let mut seqs = Vec::new();
        for r in &resp {
            if let Some(list) = r.strip_prefix("SEARCH ") {
                for tok in list.split_whitespace() {
                    if let Ok(n) = tok.parse::<u32>() {
                        seqs.push(n);
                    }
                }
            }
        }
        // 一次取回所有 UID（对应关系按顺序）
        let uids = if seqs.is_empty() {
            Vec::new()
        } else {
            let range = format!("1:*");
            let (_, resp2) = self.cmd(&format!("UID FETCH {} (UID)", range))?;
            let mut v = Vec::new();
            for r in &resp2 {
                if r.to_ascii_uppercase().contains("UID ") {
                    let tail = r.split_whitespace().last().unwrap_or("");
                    if let Ok(u) = tail.trim_end_matches(')').parse::<u32>() {
                        v.push(u);
                    }
                }
            }
            v
        };
        Ok(seqs
            .iter()
            .enumerate()
            .map(|(i, s)| (*s, uids.get(i).copied().unwrap_or(*s)))
            .collect())
    }

    /// 取某封邮件的完整正文（RFC822），返回解码后的文本
    pub fn fetch_body(&mut self, seq: u32) -> Result<String> {
        let (status, _) = self.cmd(&format!("FETCH {} (BODY.PEEK[])", seq))?;
        if !status.starts_with("OK") {
            return Err(ImapError::Protocol(format!("FETCH 失败：{}", status)));
        }
        std::mem::take(&mut self.last_bodies)
            .into_iter()
            .next()
            .ok_or_else(|| ImapError::Protocol("FETCH 未返回正文".into()))
    }

    /// 追加一封邮件到指定文件夹（不标记已读，便于再次同步读取）
    pub fn append(&mut self, mailbox: &str, message: &str) -> Result<()> {
        let bytes = message.as_bytes();
        let (status, _) = self.cmd_with_literal(
            &format!("APPEND {} {{{}}}", quote(mailbox), bytes.len()),
            Some(bytes),
        )?;
        if !status.starts_with("OK") {
            return Err(ImapError::Protocol(format!("APPEND 失败：{}", status)));
        }
        Ok(())
    }

    /// 删除指定序号的邮件（标记 \Deleted 后 EXPUNGE）
    pub fn delete(&mut self, seqs: &[u32]) -> Result<()> {
        if seqs.is_empty() {
            return Ok(());
        }
        let set: Vec<String> = seqs.iter().map(|s| s.to_string()).collect();
        let (status, _) = self.cmd(&format!("STORE {} +FLAGS (\\Deleted)", set.join(",")))?;
        if !status.starts_with("OK") {
            return Err(ImapError::Protocol(format!("STORE 失败：{}", status)));
        }
        let (status, _) = self.cmd("EXPUNGE")?;
        if !status.starts_with("OK") {
            return Err(ImapError::Protocol(format!("EXPUNGE 失败：{}", status)));
        }
        Ok(())
    }

    pub fn logout(&mut self) {
        let _ = self.cmd("LOGOUT");
    }
}

/// 判断响应行末尾是否带 {N} 字面量长度标记
fn literal_len(line: &str) -> Option<usize> {
    let t = line.trim_end();
    if !t.ends_with('}') {
        return None;
    }
    let open = t.rfind('{')?;
    let inner = &t[open + 1..t.len() - 1];
    inner.trim().parse().ok()
}

/// 取最后一个引号包裹的内容
fn last_quoted(s: &str) -> Option<String> {
    let mut last = None;
    let bytes: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == '"' {
            let start = i + 1;
            let mut j = start;
            while j < bytes.len() && bytes[j] != '"' {
                j += 1;
            }
            if j < bytes.len() {
                last = Some(bytes[start..j].iter().collect::<String>());
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    last
}

/// IMAP 字符串引用（转义反斜杠与双引号）
pub fn quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        if c == '\\' || c == '"' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::utf7;

    #[test]
    fn ascii原样编码() {
        assert_eq!(utf7::encode("INBOX"), "INBOX");
        assert_eq!(utf7::encode("Drafts"), "Drafts");
    }

    #[test]
    fn 中文文件夹名往返() {
        // "轻记" 的 modified UTF-7
        let enc = utf7::encode("轻记");
        assert!(enc.starts_with('&') && enc.ends_with('-'));
        assert_eq!(utf7::decode(&enc), "轻记");
    }

    #[test]
    fn 混合内容往返() {
        for s in ["轻记云存储", "已发送邮件", "a轻b记c", "QingJi", "&test"] {
            assert_eq!(utf7::decode(&utf7::encode(s)), s, "往返失败：{}", s);
        }
    }

    #[test]
    fn base64往返() {
        for s in ["", "a", "ab", "abc", "轻记云存储数据内容"] {
            let e = utf7::b64_encode(s.as_bytes());
            assert_eq!(String::from_utf8(utf7::b64_decode(&e)).unwrap(), s);
        }
    }

    #[test]
    fn 字面量长度解析() {
        assert_eq!(super::literal_len("* 1 FETCH (BODY[] {123}"), Some(123));
        assert_eq!(super::literal_len("* OK ready"), None);
    }
}
