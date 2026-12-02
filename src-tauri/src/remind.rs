/* 轻记 · 到点提醒引擎
 *
 * 为什么放在 Rust 侧：提醒判定原先只跑在主界面的 JS 定时器里。窗口被隐藏到托盘后
 * WebView2/Chromium 会把该页面的定时器节流（最差约 1 次/分钟）甚至挂起，
 * 而「到点」的判定窗口只有 90 秒 —— 于是系统弹框和界面提醒在后台都可能整次错过，
 * 用户只能事后看到「已逾期」。这里把判定与触发交给独立线程，不受渲染进程调度影响。
 *
 * 时间语义与 ui/widget.js 保持一致：
 *   - freq ∈ {daily, workday, custom, monthly} 视为重复；none/once 为单次
 *   - 提醒时刻 = ftime（分钟 [0,1440)）；未设置则退回创建时刻的时分
 *   - 重复任务的「已完成」按自然日边界（重复日 0 点）自动失效
 *   - 错过 12 小时内视为「补发」，超过则不再打扰
 */
use serde_json::Value;
use std::collections::HashSet;

/// 一条到点提醒
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    pub id: String,
    pub title: String,
    pub text: String,
    /// msg=消息提示 toast=系统弹框 popup=界面提醒
    pub style: String,
    /// 本次提醒的发生时刻（epoch ms）
    pub at: i64,
    /// 是否为补发（错过发生时刻）
    pub late: bool,
}

const DAY_MS: i64 = 86_400_000;
/// 正常触发窗口：发生时刻之后 90 秒内
pub const ONTIME_WINDOW_MS: i64 = 90_000;
/// 补发窗口：错过 12 小时以内仍补一次
pub const CATCHUP_WINDOW_MS: i64 = 12 * 3_600_000;

fn is_repeating(freq: &str) -> bool {
    !freq.is_empty() && freq != "none" && freq != "once"
}

fn str_field(n: &Value, key: &str) -> String {
    n.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

/// 提醒时刻（分钟）。ftime 未设置时退回创建时刻的时分（与 JS timeOf 一致）。
fn remind_minutes(n: &Value, tz_min: i64) -> i64 {
    match n.get("ftime").and_then(|v| v.as_i64()) {
        Some(m) if (0..1440).contains(&m) => m,
        _ => {
            let created = n.get("created").and_then(|v| v.as_i64()).unwrap_or(0);
            let local = created + tz_min * 60_000;
            local.div_euclid(60_000).rem_euclid(1440)
        }
    }
}

fn weekday_of_day(day: i64) -> i64 {
    // 1970-01-01（day=0）是星期四
    (day + 4).rem_euclid(7)
}

fn match_day(n: &Value, day: i64) -> bool {
    let f = str_field(n, "freq");
    let w = weekday_of_day(day);
    match f.as_str() {
        "daily" => true,
        "workday" => (1..=5).contains(&w),
        "weekend" => w == 0 || w == 6,
        "custom" => n
            .get("fdays")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_i64()).any(|d| d == w))
            .unwrap_or(false),
        "monthly" => {
            let days: Vec<i64> = n
                .get("fmdates")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
                .unwrap_or_default();
            // day 已是「本地日序」，直接换算公历即可
            let (y, m, dom) = civil_from_days(day);
            let dim = days_in_month(y, m);
            let lastday = str_field(n, "monthPolicy") == "lastday";
            days.iter().any(|d| *d == dom || (lastday && *d > dim && dom == dim))
        }
        _ => false,
    }
}

/// 从 day（含）向前找第一个匹配日
fn prev_matching_day(n: &Value, from_day: i64) -> Option<i64> {
    for i in 0..800_i64 {
        let d = from_day - i;
        if match_day(n, d) {
            return Some(d);
        }
    }
    None
}

fn day_index(ms: i64, tz_min: i64) -> i64 {
    (ms + tz_min * 60_000).div_euclid(DAY_MS)
}

fn stamp(day: i64, minute: i64, tz_min: i64) -> i64 {
    day * DAY_MS + minute * 60_000 - tz_min * 60_000
}

/// to（含）之前最近一次发生时刻
fn last_occurrence(n: &Value, mins: i64, to: i64, tz_min: i64) -> Option<i64> {
    let d0 = day_index(to, tz_min);
    let day = prev_matching_day(n, d0)?;
    let cand = stamp(day, mins, tz_min);
    if cand <= to {
        Some(cand)
    } else {
        let prev = prev_matching_day(n, day - 1)?;
        Some(stamp(prev, mins, tz_min))
    }
}

/// from（不含）之后下一次发生时刻
fn next_occurrence(n: &Value, mins: i64, from: i64, tz_min: i64) -> Option<i64> {
    let d0 = day_index(from, tz_min);
    let mut day = d0;
    for _ in 0..800_i64 {
        let cand = stamp(day, mins, tz_min);
        if cand > from && match_day(n, day) {
            return Some(cand);
        }
        day += 1;
    }
    None
}

/// 重复任务在当前周期内是否仍算「已完成」（刷新线为重复日 0 点，与 JS resetMinsOf=0 一致）
fn effective_done(n: &Value, now: i64, tz_min: i64) -> bool {
    if !n.get("done").and_then(|v| v.as_bool()).unwrap_or(false) {
        return false;
    }
    let freq = str_field(n, "freq");
    if !is_repeating(&freq) {
        return true;
    }
    let base = n.get("doneAt").and_then(|v| v.as_i64()).unwrap_or(now);
    let cur_day = match prev_matching_day(n, day_index(base, tz_min)) {
        Some(d) => d,
        None => return true,
    };
    let cur = stamp(cur_day, 0, tz_min);
    let nxt = match next_occurrence(n, 0, cur, tz_min) {
        Some(t) => t,
        None => return true,
    };
    now < nxt
}

fn deadline_ms(n: &Value, tz_min: i64) -> Option<i64> {
    match n.get("deadline") {
        Some(Value::Number(v)) => v.as_i64(),
        Some(Value::String(s)) => {
            // datetime-local 形式：YYYY-MM-DDTHH:MM[:SS]，按本地时间解释
            parse_local_date(s, tz_min)
        }
        _ => None,
    }
}

/// 解析 "YYYY-MM-DDTHH:MM" / "YYYY-MM-DDTHH:MM:SS" 为本地时刻对应的 epoch ms
fn parse_local_date(s: &str, tz_min: i64) -> Option<i64> {
    let s = s.trim();
    let mut parts = s.split('T');
    let date = parts.next()?;
    let time = parts.next().unwrap_or("00:00");
    let dv: Vec<i64> = date
        .split('-')
        .take(3)
        .filter_map(|p| p.trim().parse::<i64>().ok())
        .collect();
    if dv.len() < 3 {
        return None;
    }
    let (y, m, d) = (dv[0], dv[1], dv[2]);
    let tv: Vec<i64> = time
        .split(':')
        .take(3)
        .map(|p| p.trim().parse::<i64>().unwrap_or(0))
        .collect();
    let hh = tv.first().copied().unwrap_or(0);
    let mm = tv.get(1).copied().unwrap_or(0);
    let ss = tv.get(2).copied().unwrap_or(0);
    let day = days_from_civil(y, m, d);
    Some(day * DAY_MS + (hh * 3600 + mm * 60 + ss) * 1000 - tz_min * 60_000)
}

/// 公历 → 距 1970-01-01 的天数（Howard Hinnant 算法，与 cloud.rs 的 civil_from_days 互逆）
fn days_from_civil(y0: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y0 - 1 } else { y0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// 距 1970-01-01 的天数 → 公历（年月日）
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_in_month(y: i64, m: i64) -> i64 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
            if leap {
                29
            } else {
                28
            }
        }
        _ => 30,
    }
}

/// 计算到点提醒列表。`fired` 为已触发过的「id@发生时刻」集合，命中即跳过。
pub fn due_reminders(notes: &Value, now: i64, tz_min: i64, fired: &HashSet<String>) -> Vec<Due> {
    let arr = match notes.get("notes").and_then(|v| v.as_array()) {
        Some(a) => a,
        None => return vec![],
    };
    let mut out = vec![];
    for n in arr {
        if n.get("deleted").and_then(|v| v.as_bool()).unwrap_or(false) {
            continue;
        }
        if n.get("remind").and_then(|v| v.as_bool()) == Some(false) {
            continue;
        }
        let freq = str_field(n, "freq");
        let (at, late) = if is_repeating(&freq) {
            let mins = remind_minutes(n, tz_min);
            match last_occurrence(n, mins, now, tz_min) {
                Some(t) if now - t <= CATCHUP_WINDOW_MS => (t, now - t > ONTIME_WINDOW_MS),
                _ => continue,
            }
        } else {
            match deadline_ms(n, tz_min) {
                Some(dl) if now >= dl && now - dl <= CATCHUP_WINDOW_MS => {
                    (dl, now - dl > ONTIME_WINDOW_MS)
                }
                _ => continue,
            }
        };
        if effective_done(n, now, tz_min) {
            continue;
        }
        let id = str_field(n, "id");
        if id.is_empty() {
            continue;
        }
        let key = format!("{}@{}", id, at);
        if fired.contains(&key) {
            continue;
        }
        out.push(Due {
            title: str_field(n, "title"),
            text: str_field(n, "text"),
            style: {
                let s = str_field(n, "notify");
                if s.is_empty() {
                    "msg".into()
                } else {
                    s
                }
            },
            id,
            at,
            late,
        });
    }
    out
}

/// 本次提醒的去重键（与前端 settings.fired 保持同一格式，便于迁移）
pub fn fire_key(d: &Due) -> String {
    format!("{}@{}", d.id, d.at)
}

/* ───────────────────────── 测试 ───────────────────────── */
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TZ: i64 = 480; // UTC+8，与用户机器一致
    fn ts(day: i64, h: i64, mi: i64) -> i64 {
        stamp(day, h * 60 + mi, TZ)
    }
    /// 以「今天」为基准的本地时刻
    fn today_local(now: i64) -> i64 {
        day_index(now, TZ)
    }

    fn empty() -> HashSet<String> {
        HashSet::new()
    }

    #[test]
    fn 每天任务到点触发一次并去重() {
        let now = ts(20000, 10, 5);
        let n = json!({"notes":[{"id":"a","title":"打卡","text":"","freq":"daily","ftime":605,"created":now}]});
        let got = due_reminders(&n, now, TZ, &empty());
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].style, "msg");
        assert!(!got[0].late);
        // 同一发生时刻再算一次不应重复触发
        let mut fired = empty();
        fired.insert(fire_key(&got[0]));
        assert!(due_reminders(&n, now + 1000, TZ, &fired).is_empty());
    }

    #[test]
    fn 还没到点不触发() {
        let now = ts(20000, 9, 0);
        let n = json!({"notes":[{"id":"a","freq":"daily","ftime":605,"created":now}]});
        // 最近一次发生时刻是昨天 10:05，已超过 12 小时 → 不应打扰
        assert!(due_reminders(&n, now, TZ, &empty()).is_empty());
    }

    #[test]
    fn 错过十二小时内按补发() {
        let now = ts(20000, 20, 0);
        let n = json!({"notes":[{"id":"a","freq":"daily","ftime":605,"created":now}]});
        let got = due_reminders(&n, now, TZ, &empty());
        assert_eq!(got.len(), 1);
        assert!(got[0].late, "应为补发");
    }

    #[test]
    fn 已完成的本周期不再提醒() {
        let now = ts(20000, 10, 5);
        let n = json!({"notes":[{"id":"a","freq":"daily","ftime":605,"done":true,"doneAt":now,"created":now}]});
        assert!(due_reminders(&n, now, TZ, &empty()).is_empty());
    }

    #[test]
    fn 昨天完成的每天任务今天恢复提醒() {
        let now = ts(20000, 10, 5);
        let n = json!({"notes":[{"id":"a","freq":"daily","ftime":605,"done":true,"doneAt":ts(19999,17,5),"created":ts(19990,9,0)}]});
        let got = due_reminders(&n, now, TZ, &empty());
        assert_eq!(got.len(), 1, "跨天应恢复未完成并正常提醒");
    }

    #[test]
    fn 单次截止到期触发() {
        let now = ts(20000, 12, 0);
        let dl = ts(20000, 11, 59);
        let n = json!({"notes":[{"id":"b","freq":"once","deadline":dl,"notify":"toast","created":now}]});
        let got = due_reminders(&n, now, TZ, &empty());
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].style, "toast");
        assert!(!got[0].late, "错过 60 秒在 90 秒窗口内，应视为准点");
    }

    #[test]
    fn 单次截止超过90秒按补发() {
        let now = ts(20000, 12, 30);
        let dl = ts(20000, 11, 59);
        let n = json!({"notes":[{"id":"b","freq":"once","deadline":dl,"created":now}]});
        let got = due_reminders(&n, now, TZ, &empty());
        assert_eq!(got.len(), 1);
        assert!(got[0].late);
    }

    #[test]
    fn 单次截止的字符串形式按本地时区解析() {
        // JS 端存的是 "YYYY-MM-DDTHH:MM"（本地语义），Rust 必须换算成同一个瞬间
        let day = 20000;
        let (y, m, d) = civil_from_days(day);
        let s = format!("{:04}-{:02}-{:02}T23:59", y, m, d);
        assert_eq!(parse_local_date(&s, TZ), Some(ts(day, 23, 59)));
        let now = ts(day, 23, 59);
        let n = json!({"notes":[{"id":"s","freq":"once","deadline":s,"created":now}]});
        assert_eq!(due_reminders(&n, now, TZ, &empty()).len(), 1, "字符串截止应能触发");
    }

    #[test]
    fn 未来截止不触发() {
        let now = ts(20000, 10, 0);
        let n = json!({"notes":[{"id":"f","freq":"once","deadline":ts(20000,11,0),"created":now}]});
        assert!(due_reminders(&n, now, TZ, &empty()).is_empty());
    }

    #[test]
    fn 关闭提醒的不通知() {
        let now = ts(20000, 10, 5);
        let n = json!({"notes":[{"id":"c","freq":"daily","ftime":605,"remind":false,"created":now}]});
        assert!(due_reminders(&n, now, TZ, &empty()).is_empty());
    }

    #[test]
    fn 回收站与无标题安全处理() {
        let now = ts(20000, 10, 5);
        let n = json!({"notes":[
            {"id":"d","freq":"daily","ftime":605,"deleted":true,"created":now},
            {"id":"e","freq":"none","deadline":null}
        ]});
        assert!(due_reminders(&n, now, TZ, &empty()).is_empty());
    }

    #[test]
    fn 每月指定日只在当天触发() {
        // 2024-03-15 是 day 19797；构造该天的 09:00
        let day = days_from_civil(2024, 3, 15);
        let now = ts(day, 9, 0);
        let n = |f: &str| json!({"notes":[{"id":"m","freq":"monthly","fmdates":[15],"ftime":540,"monthPolicy":f,"created":now}]});
        assert_eq!(due_reminders(&n("skip"), now, TZ, &empty()).len(), 1);
        // 换成每月 20 日 → 当天不该提醒（上一次发生远在 12 小时之外）
        let n2 = json!({"notes":[{"id":"m","freq":"monthly","fmdates":[20],"ftime":540,"created":now}]});
        assert!(due_reminders(&n2, now, TZ, &empty()).is_empty());
    }

    #[test]
    fn 每月最后一天策略在短月生效() {
        // 2024-02-29 是 2 月最后一天
        let day = days_from_civil(2024, 2, 29);
        let now = ts(day, 9, 0);
        let n = json!({"notes":[{"id":"m","freq":"monthly","fmdates":[31],"ftime":540,"monthPolicy":"lastday","created":now}]});
        assert_eq!(due_reminders(&n, now, TZ, &empty()).len(), 1);
    }

    #[test]
    fn 工作日周末判定正确() {
        // 2024-03-18 是星期一，2024-03-16 是星期六
        let mon = days_from_civil(2024, 3, 18);
        let sat = days_from_civil(2024, 3, 16);
        assert_eq!(weekday_of_day(mon), 1);
        assert_eq!(weekday_of_day(sat), 6);
        let now = ts(mon, 8, 0);
        let wk = json!({"notes":[{"id":"w","freq":"workday","ftime":480,"created":now}]});
        assert_eq!(due_reminders(&wk, now, TZ, &empty()).len(), 1);
        let we = json!({"notes":[{"id":"w","freq":"weekend","ftime":480,"created":now}]});
        assert!(due_reminders(&we, now, TZ, &empty()).is_empty());
    }

    #[test]
    fn 天数与时刻换算自洽() {
        // ts() 与 civil 换算必须互逆，否则所有发生时刻都会偏移
        for d in [0i64, 1, 19797, 20000, 20086] {
            let (y, m, day) = civil_from_days(d);
            assert_eq!(days_from_civil(y, m, day), d, "day {}", d);
            assert_eq!(day_index(ts(d, 9, 30), TZ), d);
        }
    }

    #[test]
    fn 今天0点之后即视为新周期() {
        // 昨天 23:50 完成，今天 00:05 应恢复
        let done_at = ts(19999, 23, 50);
        let now = ts(20000, 0, 5);
        let note = json!({"id":"z","freq":"daily","ftime":5,"done":true,"doneAt":done_at,"created":ts(19990,8,0)});
        assert!(!effective_done(&note, now, TZ));
        let n = json!({"notes":[note]});
        let got = due_reminders(&n, now, TZ, &empty());
        assert_eq!(got.len(), 1);
    }

    #[test]
    fn 今日之内仍算已完成() {
        let done_at = ts(20000, 8, 0);
        let now = ts(20000, 10, 0);
        let note = json!({"id":"z","freq":"daily","ftime":480,"done":true,"doneAt":done_at,"created":done_at});
        assert!(effective_done(&note, now, TZ));
        let n = json!({"notes":[note]});
        assert!(due_reminders(&n, now, TZ, &empty()).is_empty(), "本周期已完成不应再提醒");
    }

    #[test]
    fn 时区偏移影响分钟兜底() {
        // 未设 ftime：按创建时刻的本地时分。UTC+8 与 UTC+0 结果不同
        let created = 1_700_000_000_000i64;
        assert_ne!(remind_minutes(&json!({"created":created}), 480), remind_minutes(&json!({"created":created}), 0));
    }

    #[test]
    fn 天数换算可逆() {
        for d in [0i64, 1, 19700, 20000, 20086] {
            let (y, m, day) = civil_from_days(d);
            assert_eq!(days_from_civil(y, m, day), d, "day {}", d);
        }
    }

    #[test]
    fn 今天基准可用() {
        let now = ts(20000, 10, 0);
        assert_eq!(today_local(now), 20000);
    }
}
