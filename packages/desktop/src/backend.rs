use serde_json::Value;
use std::{
    env,
    io::{self, BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

const SERVER: &str = "packages/server/dist/index.js";
const WEB: &str = "packages/web/dist/index.html";
const NODE_BIN: &str = if cfg!(windows) { "node.exe" } else { "node" };
const HTTP_TIMEOUT: Duration = Duration::from_millis(400);
const MAX_RESPONSE: u64 = 64 * 1024;
const MAX_SNAPSHOT: u64 = 16 * 1024 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(150);

static EXITING: AtomicBool = AtomicBool::new(false);

pub fn cancel_startup() {
    EXITING.store(true, Ordering::Relaxed);
}

fn check_startup() -> Result<(), String> {
    if EXITING.load(Ordering::Relaxed) {
        return Err("Atline 启动已取消。".into());
    }
    Ok(())
}

pub struct BackendHandle {
    pub port: u16,
    child: Option<Child>,
}

impl BackendHandle {
    pub fn is_owned(&self) -> bool {
        self.child.is_some()
    }

    pub fn restart_if_owned(&mut self, resource_dir: Option<&Path>) -> Result<(), String> {
        if self.is_owned() {
            self.shutdown();
        } else if probe_atline(self.port) {
            return Ok(());
        }
        *self = ensure_backend(resource_dir)?;
        Ok(())
    }

    pub fn shutdown(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for BackendHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn has_build(path: &Path) -> bool {
    path.join(SERVER).is_file() && path.join(WEB).is_file()
}

fn root_from(start: &Path) -> Option<PathBuf> {
    start
        .ancestors()
        .find(|path| has_build(path))
        .map(Path::to_path_buf)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeLayout {
    pub node_bin: PathBuf,
    pub server_entry: PathBuf,
    pub web_dist: Option<PathBuf>,
    pub data_dir: Option<PathBuf>,
    pub working_dir: PathBuf,
}

fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn default_bundled_data_dir_with(get: impl Fn(&str) -> Option<PathBuf>) -> Option<PathBuf> {
    #[cfg(windows)]
    let base = get("LOCALAPPDATA")?.join("Atline");
    #[cfg(target_os = "macos")]
    let base = get("HOME")?.join("Library/Application Support/Atline");
    #[cfg(not(any(windows, target_os = "macos")))]
    let base = get("XDG_DATA_HOME")
        .or_else(|| get("HOME").map(|home| home.join(".local/share")))?
        .join("atline");
    Some(base.join("data"))
}

fn default_bundled_data_dir() -> Option<PathBuf> {
    default_bundled_data_dir_with(env_path)
}

fn has_bundle(path: &Path) -> bool {
    path.join("runtime").join(NODE_BIN).is_file()
        && path.join("server/dist/index.js").is_file()
        && path.join("web/index.html").is_file()
}

fn resolve_runtime_layout_with(
    resource_dir: Option<&Path>,
    exe: Option<&Path>,
    cwd: Option<&Path>,
    get: impl Fn(&str) -> Option<PathBuf>,
    default_data_dir: Option<PathBuf>,
) -> Result<RuntimeLayout, String> {
    // Resolve relative overrides before changing the child's working directory.
    let absolute = |path: PathBuf| cwd.unwrap_or(Path::new("")).join(path);
    let dir = |key: &str| get(key).map(absolute);
    let node = || match get("ATLINE_NODE_PATH") {
        Some(bin) if bin.components().count() > 1 => Some(absolute(bin)),
        command => command,
    };
    let dev = |root: PathBuf| RuntimeLayout {
        node_bin: node().unwrap_or_else(|| "node".into()),
        server_entry: root.join(SERVER),
        web_dist: None,
        data_dir: None,
        working_dir: root,
    };
    let bundled = |bundle: PathBuf| {
        let data_dir = ["ATLINE_DATA_DIR", "Z_DATA_DIR", "BACKYARD_DATA_DIR"]
            .into_iter()
            .find_map(dir)
            .or(default_data_dir);
        RuntimeLayout {
            node_bin: node().unwrap_or_else(|| bundle.join("runtime").join(NODE_BIN)),
            server_entry: bundle.join("server/dist/index.js"),
            web_dist: Some(bundle.join("web")),
            working_dir: data_dir.clone().unwrap_or(bundle),
            data_dir,
        }
    };

    if let Some(root) = dir("ATLINE_APP_ROOT") {
        if !has_build(&root) {
            return Err(format!("ATLINE_APP_ROOT 指向的目录 {} 缺少 {SERVER} 或 {WEB}，请确认路径并运行 pnpm build。", root.display()));
        }
        return Ok(dev(root));
    }
    if let Some(bundle) = dir("ATLINE_BUNDLE_DIR") {
        if !has_bundle(&bundle) {
            return Err(format!(
                "ATLINE_BUNDLE_DIR 指向的目录 {} 缺少 Node、服务端或网页资源。",
                bundle.display()
            ));
        }
        return Ok(bundled(bundle));
    }
    if let Some(root) = exe.and_then(root_from).or_else(|| cwd.and_then(root_from)) {
        return Ok(dev(root));
    }
    for parent in [resource_dir, exe.and_then(Path::parent)]
        .into_iter()
        .flatten()
    {
        let bundle = parent.join("bundle-resources");
        if has_bundle(&bundle) {
            return Ok(bundled(bundle));
        }
    }
    Err("找不到 Atline 构建产物或完整的 bundle-resources。请在项目根目录运行 pnpm build，或重新安装 Atline。".into())
}

pub fn resolve_runtime_layout(resource_dir: Option<&Path>) -> Result<RuntimeLayout, String> {
    resolve_runtime_layout_with(
        resource_dir,
        env::current_exe().ok().as_deref(),
        env::current_dir().ok().as_deref(),
        env_path,
        default_bundled_data_dir(),
    )
}

pub fn candidate_ports(env_port: Option<&str>) -> Vec<u16> {
    let override_port = env_port
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p != 0);
    let mut ports = Vec::new();
    for port in override_port.into_iter().chain([4310, 44317]) {
        if !ports.contains(&port) {
            ports.push(port);
        }
    }
    ports
}

fn loopback(port: u16) -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], port))
}

pub fn pick_free_port(preferred: &[u16]) -> Result<u16, String> {
    for port in preferred.iter().copied().chain([0]) {
        if let Ok(addr) = TcpListener::bind(loopback(port)).and_then(|s| s.local_addr()) {
            return Ok(addr.port());
        }
    }
    Err("无法在 127.0.0.1 上找到可用端口。".into())
}

fn response_line(reader: &mut impl BufRead) -> Option<String> {
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    Some(line.strip_suffix("\r\n")?.to_owned())
}

fn read_response(reader: impl Read, limit: u64) -> Option<Value> {
    let mut input = BufReader::new(reader).take(limit + 1);
    let status = response_line(&mut input)?;
    let mut parts = status.split_ascii_whitespace();
    if !matches!(parts.next()?, "HTTP/1.0" | "HTTP/1.1") || parts.next()? != "200" {
        return None;
    }

    let mut length = None;
    let mut chunked = false;
    loop {
        let line = response_line(&mut input)?;
        if line.is_empty() {
            break;
        }
        let (key, value) = line.split_once(':')?;
        if key.eq_ignore_ascii_case("content-length") {
            if length.is_some() {
                return None;
            }
            length = Some(value.trim().parse::<usize>().ok()?);
        } else if key.eq_ignore_ascii_case("transfer-encoding") {
            if !value.trim().eq_ignore_ascii_case("chunked") {
                return None;
            }
            chunked = true;
        }
    }

    let mut body = Vec::new();
    if chunked {
        if length.is_some() {
            return None;
        }
        loop {
            let line = response_line(&mut input)?;
            let size = usize::from_str_radix(line.split(';').next()?.trim(), 16).ok()?;
            if size == 0 {
                while !response_line(&mut input)?.is_empty() {}
                break;
            }
            if size as u64 > input.limit() {
                return None;
            }
            let offset = body.len();
            body.resize(offset + size, 0);
            input.read_exact(&mut body[offset..]).ok()?;
            if !response_line(&mut input)?.is_empty() {
                return None;
            }
        }
    } else if let Some(size) = length {
        if size as u64 > input.limit() {
            return None;
        }
        body.resize(size, 0);
        input.read_exact(&mut body).ok()?;
    } else {
        input.read_to_end(&mut body).ok()?;
    }
    if input.limit() == 0 {
        return None;
    }
    serde_json::from_slice(&body).ok()
}

struct ProbeStream {
    socket: TcpStream,
    deadline: Instant,
}

impl Read for ProbeStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        self.socket.set_read_timeout(Some(remaining))?;
        self.socket.read(buf)
    }
}

pub(crate) fn http_get_json(port: u16, path: &str) -> Option<Value> {
    let (limit, timeout) = match path {
        "/api/runs/active" | "/api/notifications?tab=approvals" => {
            (MAX_SNAPSHOT, Duration::from_secs(1))
        }
        _ => (MAX_RESPONSE, HTTP_TIMEOUT),
    };
    let deadline = Instant::now() + timeout;
    let mut socket = TcpStream::connect_timeout(&loopback(port), HTTP_TIMEOUT).ok()?;
    socket.set_write_timeout(Some(HTTP_TIMEOUT)).ok()?;
    write!(
        socket,
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )
    .ok()?;
    read_response(ProbeStream { socket, deadline }, limit)
}

pub fn active_run_count(port: u16) -> usize {
    http_get_json(port, "/api/runs/active")
        .and_then(|v| v.as_array().map(Vec::len))
        .unwrap_or_default()
}

pub fn probe_atline(port: u16) -> bool {
    http_get_json(port, "/api/health").is_some_and(|v| v["ok"] == true)
        && http_get_json(port, "/api/auth/status").is_some_and(|v| v["isLoopback"].is_boolean())
}

fn watch_stderr(mut stderr: impl Read + Send + 'static) -> Result<mpsc::Receiver<String>, String> {
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .spawn(move || {
            let mut tail = Vec::new();
            let mut buf = [0; 4096];
            loop {
                match stderr.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        tail.extend_from_slice(&buf[..n]);
                        tail.drain(..tail.len().saturating_sub(buf.len()));
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            let _ = tx.send(String::from_utf8_lossy(&tail).trim().to_owned());
        })
        .map_err(|e| format!("无法读取 Atline 后端错误输出：{e}"))?;
    Ok(rx)
}

pub fn ensure_backend(resource_dir: Option<&Path>) -> Result<BackendHandle, String> {
    let env_port = env::var("ATLINE_PORT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env::var("PORT").ok());
    let ports = candidate_ports(env_port.as_deref());
    for &port in &ports {
        check_startup()?;
        if probe_atline(port) {
            return Ok(BackendHandle { port, child: None });
        }
    }

    let layout = resolve_runtime_layout(resource_dir)?;
    let port = pick_free_port(&ports)?;
    let mut command = Command::new(&layout.node_bin);
    if let Some(dir) = &layout.data_dir {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("无法创建 Atline 数据目录 {}：{e}", dir.display()))?;
        command.env("ATLINE_DATA_DIR", dir);
    }
    if let Some(dir) = &layout.web_dist {
        command.env("ATLINE_WEB_DIST", dir);
    }
    command
        .arg(&layout.server_entry)
        .current_dir(&layout.working_dir)
        .env("PORT", port.to_string())
        .stdin(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    check_startup()?;
    let child = command.spawn().map_err(|e| {
        format!("无法启动 Atline 后端，请检查 Node.js 安装或 ATLINE_NODE_PATH 设置：{e}")
    })?;
    let mut backend = BackendHandle {
        port,
        child: Some(child),
    };
    let child = backend.child.as_mut().unwrap();
    let stderr = watch_stderr(
        child
            .stderr
            .take()
            .ok_or("无法获取 Atline 后端错误输出。")?,
    )?;
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        check_startup()?;
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("无法检查 Atline 后端进程：{e}"))?
        {
            let tail = stderr.recv_timeout(POLL_INTERVAL).unwrap_or_default();
            return Err(format!("Atline 后端启动时提前退出（{status}）。\n{tail}"));
        }
        if probe_atline(port) {
            return Ok(backend);
        }
        thread::sleep(POLL_INTERVAL.min(deadline.saturating_duration_since(Instant::now())));
    }
    Err(format!(
        "Atline 后端启动超时，15 秒内未能连接到 127.0.0.1:{port}。"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn snapshots_can_include_more_than_a_probe_response_of_run_history() {
        let body = format!(
            r#"{{"pendingApprovalCount":2,"items":["{}"]}}"#,
            "x".repeat(70_000)
        );
        let raw = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        assert!(read_response(raw.as_bytes(), MAX_RESPONSE).is_none());
        assert_eq!(
            read_response(raw.as_bytes(), MAX_SNAPSHOT).unwrap()["pendingApprovalCount"],
            2
        );
    }

    #[test]
    fn root_requires_both_server_and_web_builds() {
        let root = env::temp_dir().join(format!("atline-root-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let server = root.join("packages/server/dist/index.js");
        let web = root.join("packages/web/dist/index.html");
        let start = server.parent().unwrap();
        fs::create_dir_all(start).unwrap();
        fs::create_dir_all(web.parent().unwrap()).unwrap();
        fs::write(&server, "").unwrap();
        assert_eq!(root_from(start), None);
        fs::write(&web, "").unwrap();
        assert_eq!(root_from(start), Some(root.clone()));
        fs::remove_file(&server).unwrap();
        assert_eq!(root_from(start), None);
        fs::remove_dir_all(root).unwrap();
    }

    fn write_files(root: &Path, files: &[&str]) {
        for name in files {
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "").unwrap();
        }
    }

    fn write_bundle(root: &Path) {
        write_files(root, &["server/dist/index.js", "web/index.html"]);
        write_files(&root.join("runtime"), &[NODE_BIN]);
    }

    #[test]
    fn bundle_requires_node_server_and_web() {
        let root = env::temp_dir().join(format!("atline-bundle-{}", std::process::id()));
        write_bundle(&root);
        assert!(has_bundle(&root));
        for file in [
            root.join("runtime").join(NODE_BIN),
            root.join("server/dist/index.js"),
            root.join("web/index.html"),
        ] {
            fs::remove_file(&file).unwrap();
            assert!(!has_bundle(&root), "missing {}", file.display());
            fs::write(file, "").unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn layout_prioritizes_overrides_then_repo_then_resources_then_exe_bundle() {
        let base = env::temp_dir().join(format!("atline-layout-{}", std::process::id()));
        let app = base.join("app");
        let bundle = base.join("bundle");
        let repo = base.join("repo");
        let exe = repo.join("target/atline");
        let cwd = base.join("cwd");
        let resources = base.join("resources");
        let resource_bundle = resources.join("bundle-resources");
        let exe_bundle = repo.join("target/bundle-resources");
        for root in [&app, &repo, &cwd] {
            write_files(root, &[SERVER, WEB]);
        }
        for root in [&bundle, &resource_bundle, &exe_bundle] {
            write_bundle(root);
        }
        let resolve = |vars: &[(&str, &Path)]| {
            resolve_runtime_layout_with(
                Some(&resources),
                Some(&exe),
                Some(&cwd),
                |key| {
                    vars.iter()
                        .find(|(name, _)| *name == key)
                        .map(|(_, p)| p.to_path_buf())
                },
                None,
            )
        };
        let overrides: [(&str, &Path); 2] =
            [("ATLINE_APP_ROOT", &app), ("ATLINE_BUNDLE_DIR", &bundle)];
        assert_eq!(
            resolve(&overrides).unwrap(),
            RuntimeLayout {
                node_bin: "node".into(),
                server_entry: app.join(SERVER),
                web_dist: None,
                data_dir: None,
                working_dir: app.clone(),
            }
        );
        let custom = resolve(&[("ATLINE_NODE_PATH", Path::new("node24"))]).unwrap();
        assert_eq!(custom.node_bin, Path::new("node24"));
        assert!(resolve(&[("ATLINE_APP_ROOT", &base)])
            .unwrap_err()
            .contains("ATLINE_APP_ROOT"));
        assert!(resolve(&[("ATLINE_BUNDLE_DIR", &base)])
            .unwrap_err()
            .contains("ATLINE_BUNDLE_DIR"));
        let bundled = resolve(&overrides[1..]).unwrap();
        assert_eq!(bundled.node_bin, bundle.join("runtime").join(NODE_BIN));
        assert_eq!(bundled.server_entry, bundle.join("server/dist/index.js"));
        assert_eq!(bundled.web_dist, Some(bundle.join("web")));
        assert_eq!(bundled.working_dir, bundle);
        assert_eq!(resolve(&[]).unwrap().working_dir, repo);
        fs::remove_file(repo.join(SERVER)).unwrap();
        assert_eq!(resolve(&[]).unwrap().working_dir, cwd);
        fs::remove_file(cwd.join(WEB)).unwrap();
        assert_eq!(resolve(&[]).unwrap().working_dir, resource_bundle);
        fs::remove_file(resource_bundle.join("web/index.html")).unwrap();
        assert_eq!(resolve(&[]).unwrap().working_dir, exe_bundle);
        fs::remove_file(exe_bundle.join("web/index.html")).unwrap();
        let error = resolve(&[]).unwrap_err();
        assert!(error.contains("pnpm build") && error.contains("bundle-resources"));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn bundled_backend_uses_configured_node_and_works_in_the_data_directory() {
        let base = env::temp_dir().join(format!("atline-data-{}", std::process::id()));
        let bundle = base.join("bundle");
        write_bundle(&bundle);
        let node = base.join("bin/custom node");
        let dirs = ["ATLINE_DATA_DIR", "Z_DATA_DIR", "BACKYARD_DATA_DIR"];
        let default = default_bundled_data_dir_with(|_| Some(base.clone())).unwrap();
        for start in 0..=dirs.len() {
            let layout = resolve_runtime_layout_with(
                None,
                None,
                Some(&base),
                |key| match key {
                    "ATLINE_BUNDLE_DIR" => Some(bundle.clone()),
                    "ATLINE_NODE_PATH" => Some("bin/custom node".into()),
                    _ if dirs[start..].contains(&key) => Some(base.join(key)),
                    _ => None,
                },
                Some(default.clone()),
            )
            .unwrap();
            let expected = dirs
                .get(start)
                .map(|key| base.join(key))
                .unwrap_or_else(|| default.clone());
            assert_eq!(layout.data_dir.as_ref(), Some(&expected));
            assert_eq!(layout.working_dir, expected);
            assert_eq!(layout.node_bin, node);
        }
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn bundled_data_defaults_to_user_storage() {
        let home = Path::new("home");
        let default = |key: &str| {
            default_bundled_data_dir_with(|name| (name == key).then(|| home.to_path_buf()))
        };
        assert_eq!(default(""), None);
        #[cfg(windows)]
        assert_eq!(default("LOCALAPPDATA"), Some(home.join("Atline/data")));
        #[cfg(target_os = "macos")]
        assert_eq!(
            default("HOME"),
            Some(home.join("Library/Application Support/Atline/data"))
        );
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            assert_eq!(default("XDG_DATA_HOME"), Some(home.join("atline/data")));
            assert_eq!(default("HOME"), Some(home.join(".local/share/atline/data")));
        }
    }

    #[test]
    fn ports_prioritize_the_override_and_skip_duplicates() {
        assert_eq!(candidate_ports(None), [4310, 44317]);
        assert_eq!(candidate_ports(Some("8080")), [8080, 4310, 44317]);
        assert_eq!(candidate_ports(Some("4310")), [4310, 44317]);
        assert_eq!(candidate_ports(Some("44317")), [44317, 4310]);
        for invalid in ["", "0", "65536", "-1", "invalid"] {
            assert_eq!(candidate_ports(Some(invalid)), [4310, 44317]);
        }
    }

    #[test]
    fn occupied_ports_fall_back_to_an_ephemeral_port() {
        let busy = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = busy.local_addr().unwrap().port();
        let selected = pick_free_port(&[port]).unwrap();
        assert_ne!(selected, port);
        assert_ne!(selected, 0);
    }

    #[test]
    fn parses_length_chunked_and_close_delimited_json() {
        for response in [
            "HTTP/1.1 200 OK\r\ncontent-length: 11\r\n\r\n{\"ok\":true}extra",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: Chunked\r\n\r\n5;a=1\r\n{\"ok\"\r\n6\r\n:true}\r\n0\r\n\r\n",
            "HTTP/1.0 200 OK\r\n\r\n{\"ok\":true}",
        ] {
            assert_eq!(read_response(response.as_bytes(), MAX_RESPONSE).unwrap()["ok"], true);
        }
    }

    #[test]
    fn rejects_errors_incomplete_and_oversized_responses() {
        for response in [
            "HTTP/1.1 500 Error\r\n\r\n{\"ok\":true}",
            "HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\n{\"ok\":true}",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nb\r\n{\"ok\":true}\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 4294967295\r\n\r\n",
            "HTTP/1.1 200 OK\r\n\r\ninvalid",
        ] {
            assert!(read_response(response.as_bytes(), MAX_RESPONSE).is_none());
        }
    }

    #[test]
    fn drains_large_stderr_and_retains_only_the_tail() {
        let mut output = vec![b'x'; 1024 * 1024];
        output.extend_from_slice(b"failure");
        let errors = watch_stderr(std::io::Cursor::new(output)).unwrap();
        let tail = errors.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(tail.ends_with("failure"));
        assert!(tail.len() <= 4096);
    }

    fn probe_with(health: &str, auth: &str) -> bool {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let probe = thread::spawn(move || probe_atline(port));
        while !probe.is_finished() {
            match listener.accept() {
                Ok((mut socket, _)) => {
                    socket.set_nonblocking(false).unwrap();
                    socket
                        .set_read_timeout(Some(Duration::from_secs(1)))
                        .unwrap();
                    let mut request = BufReader::new(&socket);
                    let mut line = String::new();
                    request.read_line(&mut line).unwrap();
                    let body = match line.trim_end() {
                        "GET /api/health HTTP/1.1" => health,
                        "GET /api/auth/status HTTP/1.1" => auth,
                        _ => panic!("unexpected request: {line}"),
                    };
                    for header in request.lines() {
                        if header.unwrap().is_empty() {
                            break;
                        }
                    }
                    write!(
                        socket,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    )
                    .unwrap();
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(1))
                }
                Err(e) => panic!("{e}"),
            }
        }
        probe.join().unwrap()
    }

    #[test]
    fn probe_requires_healthy_atline_and_boolean_loopback() {
        let health = r#"{"ok":true}"#;
        assert!(probe_with(health, r#"{"isLoopback":true}"#));
        assert!(probe_with(health, r#"{"isLoopback":false}"#));
        assert!(!probe_with(health, health));
        assert!(!probe_with(health, r#"{"isLoopback":"true"}"#));
        assert!(!probe_with(r#"{"ok":false}"#, r#"{"isLoopback":true}"#));
    }
}
