use serde_json::Value;
use std::{
    collections::HashSet,
    io::{self, BufRead, BufReader, Read, Write},
    net::TcpStream,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

#[derive(Debug, Clone, PartialEq)]
pub struct DesktopNotice {
    pub title: String,
    pub body: String,
}

#[derive(Default)]
pub struct EventTracker {
    active_runs: HashSet<String>,
    pending_approvals: HashSet<String>,
    notified_approvals: HashSet<String>,
    notified_runs: HashSet<String>,
}

fn id(item: &Value) -> Option<&str> {
    item["id"].as_str().filter(|s| !s.is_empty())
}

fn active(run: &Value) -> bool {
    run["finishedAt"].is_null()
        && matches!(
            run["status"].as_str(),
            Some("queued" | "running" | "awaiting_approval")
        )
}

fn brief(value: &Value, fallback: &str) -> String {
    let text = value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback);
    let mut chars = text.chars();
    let mut body: String = chars.by_ref().take(79).collect();
    if chars.next().is_some() {
        body.push('…');
    }
    body
}

impl EventTracker {
    pub fn sync_snapshot(
        &mut self,
        active_run_ids: impl IntoIterator<Item = String>,
        pending_approval_ids: impl IntoIterator<Item = String>,
    ) {
        self.active_runs = active_run_ids.into_iter().collect();
        self.pending_approvals = pending_approval_ids.into_iter().collect();
        self.notified_runs
            .retain(|id| !self.active_runs.contains(id));
    }

    fn sync_responses(&mut self, runs: &Value, notifications: &Value) {
        // Preserve the last good count if just one of the snapshot requests failed.
        let active_ids = runs
            .as_array()
            .map(|rows| {
                rows.iter()
                    .filter(|r| {
                        active(r) || (r.get("status").is_none() && r["finishedAt"].is_null())
                    })
                    .filter_map(id)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_else(|| std::mem::take(&mut self.active_runs));
        let pending_ids = notifications["items"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter(|i| i["kind"] == "approval" && i["approval"]["status"] == "pending")
                    .filter_map(|i| id(&i["approval"]))
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_else(|| std::mem::take(&mut self.pending_approvals));
        self.sync_snapshot(active_ids, pending_ids);
    }

    pub fn tooltip(&self) -> String {
        let runs = self.active_runs.len();
        let approvals = self.pending_approvals.len();
        let mut tip = "Atline".to_owned();
        if runs > 0 {
            tip.push_str(&format!(" · {runs} 个任务运行中"));
        }
        if approvals > 0 {
            tip.push_str(&format!(" · {approvals} 条待审批"));
        }
        tip
    }

    pub fn handle_sse_event(&mut self, event_name: &str, data_json: &str) -> Option<DesktopNotice> {
        let frame: Value = serde_json::from_str(data_json).ok()?;
        // SseHub sends the entire { type, data } object, including the event name.
        let value = frame.get("data").unwrap_or(&frame);
        let id = id(value)?;
        match event_name {
            "approval.created" => {
                if !self.notified_approvals.insert(id.to_owned()) {
                    return None;
                }
                self.pending_approvals.insert(id.to_owned());
                Some(DesktopNotice {
                    title: "Atline · 需要审批".into(),
                    body: brief(&value["title"], "点击查看审批详情"),
                })
            }
            "approval.updated" => {
                if value["status"].as_str()? != "pending" {
                    self.pending_approvals.remove(id);
                }
                None
            }
            "run.status" => {
                let status = value["status"].as_str()?;
                if active(value) {
                    self.notified_runs.remove(id);
                    self.active_runs.insert(id.to_owned());
                    return None;
                }
                self.active_runs.remove(id);
                let (title, body) = match status {
                    "failed" => (
                        "Atline · 任务失败",
                        brief(&value["errorMessage"], "点击查看运行详情"),
                    ),
                    "succeeded"
                        if matches!(
                            value["triggerType"].as_str(),
                            Some(
                                "human_post_mention"
                                    | "comment"
                                    | "direct_message"
                                    | "approval_followup"
                            )
                        ) =>
                    {
                        ("Atline · 任务已完成", "点击查看运行详情".into())
                    }
                    _ => return None,
                };
                if !self.notified_runs.insert(id.to_owned()) {
                    return None;
                }
                Some(DesktopNotice {
                    title: title.into(),
                    body,
                })
            }
            _ => None,
        }
    }
}

#[derive(Default)]
pub struct SseParser {
    partial: Vec<u8>,
    event: String,
    data: String,
}

impl SseParser {
    pub fn push(&mut self, bytes: impl AsRef<[u8]>) -> Vec<(String, String)> {
        let mut events = Vec::new();
        for fragment in bytes.as_ref().split_inclusive(|&b| b == b'\n') {
            self.partial.extend_from_slice(fragment);
            if !self.partial.ends_with(b"\n") {
                break;
            }
            // Decode only complete lines. TCP and HTTP chunk boundaries can split UTF-8.
            let line = String::from_utf8_lossy(&self.partial);
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                if self.data.pop().is_some() {
                    events.push((
                        std::mem::take(&mut self.event),
                        std::mem::take(&mut self.data),
                    ));
                }
                self.event.clear();
            } else if let Some((key, value)) = line.split_once(':') {
                let value = value.strip_prefix(' ').unwrap_or(value);
                match key {
                    "event" => self.event = value.to_owned(),
                    "data" => {
                        self.data.push_str(value);
                        self.data.push('\n');
                    }
                    _ => {}
                }
            }
            self.partial.clear();
        }
        events
    }
}

// Retry below BufReader so a timeout cannot discard part of a size line or a frame.
struct PollReader<'a, R> {
    stream: R,
    stop: &'a AtomicBool,
}

impl<R: Read> Read for PollReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        while !self.stop.load(Ordering::Relaxed) {
            match self.stream.read(buf) {
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::TimedOut
                            | io::ErrorKind::WouldBlock
                            | io::ErrorKind::Interrupted
                    ) =>
                {
                    continue
                }
                result => return result,
            }
        }
        Ok(0)
    }
}

fn http_line(reader: &mut impl BufRead) -> io::Result<String> {
    let mut line = String::new();
    reader.take(8192).read_line(&mut line)?;
    if !line.ends_with("\r\n") {
        return Err(io::ErrorKind::InvalidData.into());
    }
    line.truncate(line.len() - 2);
    Ok(line)
}

fn read_headers(reader: &mut impl BufRead) -> io::Result<bool> {
    let mut input = reader.take(64 * 1024);
    let status = http_line(&mut input)?;
    if status.split_ascii_whitespace().nth(1) != Some("200") {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut chunked = false;
    let mut sse = false;
    loop {
        let line = http_line(&mut input)?;
        if line.is_empty() {
            return if sse {
                Ok(chunked)
            } else {
                Err(io::ErrorKind::InvalidData.into())
            };
        }
        let (key, value) = line.split_once(':').ok_or(io::ErrorKind::InvalidData)?;
        if key.eq_ignore_ascii_case("transfer-encoding") {
            chunked = value.trim().eq_ignore_ascii_case("chunked");
        } else if key.eq_ignore_ascii_case("content-type") {
            sse = value
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .eq_ignore_ascii_case("text/event-stream");
        }
    }
}

fn read_events(
    reader: &mut impl BufRead,
    chunked: bool,
    mut emit: impl FnMut(&str, &str),
) -> io::Result<()> {
    let mut parser = SseParser::default();
    let mut buf = [0; 8192];
    let mut remaining = 0;
    loop {
        if chunked && remaining == 0 {
            let line = http_line(reader)?;
            let size = line.split(';').next().unwrap_or_default().trim();
            remaining = usize::from_str_radix(size, 16).map_err(|_| io::ErrorKind::InvalidData)?;
            if remaining == 0 {
                return Ok(());
            }
        }
        let limit = if chunked {
            remaining.min(buf.len())
        } else {
            buf.len()
        };
        let n = reader.read(&mut buf[..limit])?;
        if n == 0 {
            return if chunked {
                Err(io::ErrorKind::UnexpectedEof.into())
            } else {
                Ok(())
            };
        }
        for (name, data) in parser.push(&buf[..n]) {
            emit(&name, &data);
        }
        if parser.partial.len() + parser.data.len() > 8 * 1024 * 1024 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if chunked {
            remaining -= n;
            if remaining == 0 && !http_line(reader)?.is_empty() {
                return Err(io::ErrorKind::InvalidData.into());
            }
        }
    }
}

fn connect(
    port: u16,
    stop: &AtomicBool,
) -> io::Result<(BufReader<PollReader<'_, TcpStream>>, bool)> {
    let timeout = Duration::from_secs(1);
    let mut stream = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    write!(stream, "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: text/event-stream\r\nConnection: close\r\n\r\n")?;
    let mut reader = BufReader::new(PollReader { stream, stop });
    let chunked = read_headers(&mut reader)?;
    Ok((reader, chunked))
}

fn refresh(tracker: &mut EventTracker, port: u16) {
    use crate::backend::http_get_json;
    let runs = http_get_json(port, "/api/runs/active").unwrap_or_default();
    let notifications = http_get_json(port, "/api/notifications?tab=approvals").unwrap_or_default();
    tracker.sync_responses(&runs, &notifications);
}

fn update_desktop(
    app: &tauri::AppHandle,
    stop: &Arc<AtomicBool>,
    tooltip: String,
    notice: Option<DesktopNotice>,
) {
    use tauri::Manager;
    use tauri_plugin_notification::NotificationExt;

    let handle = app.clone();
    let stop = stop.clone();
    let _ = app.run_on_main_thread(move || {
        if stop.load(Ordering::Relaxed) {
            return;
        }
        if let Some(tray) = handle.tray_by_id("main") {
            let _ = tray.set_tooltip(Some(tooltip));
        }
        if let Some(notice) = notice {
            let Some(window) = handle.get_webview_window("main") else {
                return;
            };
            if !window.is_visible().unwrap_or(true) || !window.is_focused().unwrap_or(true) {
                let _ = handle
                    .notification()
                    .builder()
                    .title(notice.title)
                    .body(notice.body)
                    .show();
            }
        }
    });
}

pub fn spawn_event_listener(app: tauri::AppHandle, port: u16, stop: Arc<AtomicBool>) {
    let _ = thread::Builder::new()
        .name("atline-events".into())
        .spawn(move || {
            let mut tracker = EventTracker::default();
            let mut retry = 0;
            while !stop.load(Ordering::Relaxed) {
                if let Ok((mut reader, chunked)) = connect(port, &stop) {
                    // Subscribe first, so changes during the snapshot are queued on the socket.
                    refresh(&mut tracker, port);
                    update_desktop(&app, &stop, tracker.tooltip(), None);
                    let _ = read_events(&mut reader, chunked, |name, data| {
                        if stop.load(Ordering::Relaxed) {
                            return;
                        }
                        retry = 0;
                        let notice = match name {
                            "agent.deleted" => {
                                refresh(&mut tracker, port);
                                None
                            }
                            "run.status" | "approval.created" | "approval.updated" => {
                                tracker.handle_sse_event(name, data)
                            }
                            _ => return,
                        };
                        update_desktop(&app, &stop, tracker.tooltip(), notice);
                    });
                } else if retry == 0 && !stop.load(Ordering::Relaxed) {
                    refresh(&mut tracker, port);
                    update_desktop(&app, &stop, tracker.tooltip(), None);
                }
                for _ in 0..[10, 20, 50][retry] {
                    if stop.load(Ordering::Relaxed) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                retry = (retry + 1).min(2);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn snapshot_replaces_counts_and_skips_finished_runs_and_resolved_approvals() {
        let mut t = EventTracker::default();
        assert_eq!(t.tooltip(), "Atline");
        t.sync_snapshot(["old".into()], []);
        assert_eq!(t.tooltip(), "Atline · 1 个任务运行中");
        t.sync_responses(
            &json!([{"id":"r","status":"queued"}, {"id":"r2","status":"running"},
                {"id":"r3","status":"awaiting_approval","finishedAt":"2026-12-30"}]),
            &json!({"items":[{"kind":"approval","approval":{"id":"a","status":"pending"}},
                {"kind":"approval","approval":{"id":"b","status":"approved"}},{"kind":"post"}]}),
        );
        assert_eq!(t.tooltip(), "Atline · 2 个任务运行中 · 1 条待审批");
        t.sync_responses(&json!([]), &Value::Null);
        assert_eq!(t.tooltip(), "Atline · 1 条待审批");
    }

    #[test]
    fn approval_counts_and_notifies_once_even_after_resync() {
        let mut t = EventTracker::default();
        let frame = json!({"type":"approval.created","data":{
            "id":"a", "status":"pending", "title":"部署".repeat(100)
        }})
        .to_string();
        let notice = t.handle_sse_event("approval.created", &frame).unwrap();
        assert_eq!(notice.title, "Atline · 需要审批");
        assert!(notice.body.starts_with("部署") && notice.body.chars().count() <= 80);
        t.sync_snapshot([], ["a".into()]);
        assert!(t.handle_sse_event("approval.created", &frame).is_none());
        assert_eq!(t.tooltip(), "Atline · 1 条待审批");
        t.handle_sse_event("approval.updated", r#"{"id":"a","status":"rejected"}"#);
        assert_eq!(t.tooltip(), "Atline");
    }

    #[test]
    fn run_lifecycle_counts_distinct_unfinished_runs_and_reports_failure_once() {
        let mut t = EventTracker::default();
        for status in ["queued", "running", "awaiting_approval"] {
            let data = json!({"id":"r","status":status,"finishedAt":null});
            assert!(t
                .handle_sse_event("run.status", &data.to_string())
                .is_none());
            assert_eq!(t.tooltip(), "Atline · 1 个任务运行中");
        }
        t.handle_sse_event(
            "run.status",
            r#"{"id":"r","status":"awaiting_approval","finishedAt":"2026-12-30"}"#,
        );
        assert_eq!(t.tooltip(), "Atline");
        let failed =
            r#"{"id":"r","status":"failed","agentId":"a","postId":"p","errorMessage":"无权限"}"#;
        let notice = t.handle_sse_event("run.status", failed).unwrap();
        assert_eq!(
            notice,
            DesktopNotice {
                title: "Atline · 任务失败".into(),
                body: "无权限".into(),
            }
        );
        assert!(t.handle_sse_event("run.status", failed).is_none());
        let failed = r#"{"id":"r2","status":"failed","agentId":"a","errorMessage":null}"#;
        assert_eq!(
            t.handle_sse_event("run.status", failed).unwrap().body,
            "点击查看运行详情"
        );
    }

    #[test]
    fn only_user_initiated_successes_notify() {
        let mut t = EventTracker::default();
        for trigger in [
            "human_post_mention",
            "comment",
            "direct_message",
            "approval_followup",
            "cron",
            "cron_catch_up",
            "autonomous",
            "progress_report",
        ] {
            let run =
                json!({"id":trigger,"agentId":"a","triggerType":trigger,"status":"succeeded"})
                    .to_string();
            let notice = t.handle_sse_event("run.status", &run);
            if matches!(
                trigger,
                "cron" | "cron_catch_up" | "autonomous" | "progress_report"
            ) {
                assert_eq!(notice, None);
            } else {
                let notice = notice.unwrap();
                assert_eq!(notice.title, "Atline · 任务已完成");
                assert!(t.handle_sse_event("run.status", &run).is_none());
            }
        }
    }

    #[test]
    fn malformed_or_unrelated_events_are_ignored() {
        let mut t = EventTracker::default();
        for (event, data) in [
            ("run.status", "{"),
            ("approval.created", "{}"),
            ("post.created", r#"{"id":"a"}"#),
        ] {
            assert!(t.handle_sse_event(event, data).is_none());
        }
        assert_eq!(t.tooltip(), "Atline");
    }

    #[test]
    fn fragmented_sse_preserves_utf8_crlf_and_multiline_data() {
        let mut p = SseParser::default();
        let wire = ": ping\r\n\r\nevent: approval.created\r\ndata: 第一行\r\ndata:第二行\r\n\r\nevent: run.status\ndata: {}\n\n";
        let events: Vec<_> = wire
            .as_bytes()
            .chunks(1)
            .flat_map(|byte| p.push(byte))
            .collect();
        assert_eq!(
            events,
            [
                ("approval.created".into(), "第一行\n第二行".into()),
                ("run.status".into(), "{}".into())
            ]
        );
    }

    #[test]
    fn chunked_body_handles_fragmented_sizes_and_multibyte_characters() {
        let wire = "event: run.status\ndata: 中文\n\n".as_bytes();
        let mut raw = Vec::new();
        for chunk in wire.chunks(25) {
            write!(raw, "{:x};ext=1\r\n", chunk.len()).unwrap();
            raw.extend_from_slice(chunk);
            raw.extend_from_slice(b"\r\n");
        }
        raw.extend_from_slice(b"0\r\n\r\n");
        let mut events = Vec::new();
        read_events(
            &mut BufReader::with_capacity(1, raw.as_slice()),
            true,
            |name, data| events.push((name.to_owned(), data.to_owned())),
        )
        .unwrap();
        assert_eq!(events, [("run.status".into(), "中文".into())]);
        assert!(read_events(&mut &b"ZZ\r\n"[..], true, |_, _| {}).is_err());
    }

    #[test]
    fn headers_select_body_decoder_and_reject_other_responses() {
        let mut response = &b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\ntRANSFER-encoding: Chunked\r\n\r\n9\r\n"[..];
        assert!(read_headers(&mut response).unwrap());
        assert_eq!(response, b"9\r\n");
        assert!(!read_headers(
            &mut &b"HTTP/1.0 200 OK\r\nContent-Type: text/event-stream\r\n\r\n"[..]
        )
        .unwrap());
        assert!(read_headers(&mut &b"HTTP/1.1 401 Unauthorized\r\n\r\n"[..]).is_err());
    }

    #[test]
    fn read_timeout_keeps_partial_chunk_and_stop_ends_polling() {
        struct Intermittent<'a>(&'a [u8], bool);
        impl Read for Intermittent<'_> {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.1 = !self.1;
                if self.1 {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                self.0.read(&mut buf[..1])
            }
        }
        let stop = AtomicBool::new(false);
        let wire = b"13\r\nevent: x\ndata: hi\n\n\r\n0\r\n\r\n";
        let mut reader = BufReader::new(PollReader {
            stream: Intermittent(wire, false),
            stop: &stop,
        });
        let mut events = Vec::new();
        read_events(&mut reader, true, |name, data| {
            events.push(format!("{name} {data}"))
        })
        .unwrap();
        assert_eq!(events, ["x hi"]);
        stop.store(true, Ordering::Relaxed);
        let mut reader = PollReader {
            stream: &wire[..],
            stop: &stop,
        };
        assert_eq!(reader.read(&mut [0; 1]).unwrap(), 0);
    }

    #[test]
    fn active_snapshot_ids_or_live_restarts_allow_another_terminal_notice() {
        let mut t = EventTracker::default();
        let run = r#"{"id":"r","triggerType":"comment","status":"succeeded","agentId":"a"}"#;
        assert!(t.handle_sse_event("run.status", run).is_some());
        assert!(t.handle_sse_event("run.status", run).is_none());
        t.sync_responses(&json!([{"id":"r"}]), &Value::Null);
        assert_eq!(t.tooltip(), "Atline · 1 个任务运行中");
        assert!(t.handle_sse_event("run.status", run).is_some());
        t.handle_sse_event("run.status", r#"{"id":"r","status":"running"}"#);
        assert!(t.handle_sse_event("run.status", run).is_some());
        assert_eq!(t.tooltip(), "Atline");
    }
}
