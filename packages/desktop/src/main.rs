#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod events;
mod window_state;

use backend::BackendHandle;
use rfd::{AsyncFileDialog, MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use std::{
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Once,
    },
    thread,
};
use tauri::{
    menu::MenuBuilder,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, RunEvent, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use url::{Host, Url};
use window_state::{WindowState, MIN_HEIGHT, MIN_WIDTH};

#[derive(Default)]
struct DesktopState {
    backend: Mutex<Option<BackendHandle>>,
    quitting: AtomicBool,
    sse_stop: Mutex<Option<Arc<AtomicBool>>>,
    bounds: Mutex<WindowState>,
    restart_action: Mutex<()>,
    quit_action: Mutex<()>,
}

impl DesktopState {
    fn port(&self) -> Option<u16> {
        self.backend.lock().unwrap().as_ref().map(|b| b.port)
    }

    fn prepare_exit(&self) {
        if !self.quitting.swap(true, Ordering::Relaxed) {
            backend::cancel_startup();
            if let Some(stop) = self.sse_stop.lock().unwrap().take() {
                stop.store(true, Ordering::Relaxed);
            }
            self.save_bounds();
        }
    }

    fn save_bounds(&self) {
        if let Some(path) = window_state::state_path() {
            window_state::save_window_state(&path, &self.bounds.lock().unwrap());
        }
    }
}

fn initial_directory(initial: Option<&str>) -> Option<PathBuf> {
    let mut path = PathBuf::from(initial?);
    if path.is_file() {
        path.pop();
        if path.as_os_str().is_empty() {
            return std::env::current_dir().ok();
        }
    }
    path.is_dir().then_some(path)
}

fn file_dialog(initial: Option<String>) -> AsyncFileDialog {
    let dialog = AsyncFileDialog::new();
    match initial_directory(initial.as_deref()) {
        Some(dir) => dialog.set_directory(dir),
        None => dialog,
    }
}

#[tauri::command]
async fn pick_directory(initial: Option<String>) -> Option<String> {
    let folder = file_dialog(initial).pick_folder().await?;
    Some(folder.path().to_string_lossy().into_owned())
}

#[tauri::command]
async fn pick_skill_folder(initial: Option<String>) -> Option<String> {
    pick_directory(initial).await
}

#[tauri::command]
async fn pick_skill_file(initial: Option<String>) -> Option<String> {
    let file = file_dialog(initial)
        .add_filter("技能文件", &["md", "markdown", "txt"])
        .pick_file()
        .await?;
    Some(file.path().to_string_lossy().into_owned())
}

type Area = (i32, i32, u32, u32);

fn select_area(
    state: &WindowState,
    areas: impl IntoIterator<Item = Area>,
    primary: Option<Area>,
) -> Option<Area> {
    let overlap = |x: i32, w: u32, left: i32, width: u32| {
        let end = x
            .saturating_add_unsigned(w)
            .min(left.saturating_add_unsigned(width));
        end.saturating_sub(x.max(left)).max(0) as u64
    };
    areas
        .into_iter()
        .filter_map(|area @ (x, y, w, h)| {
            let visible =
                overlap(state.x, state.width, x, w) * overlap(state.y, state.height, y, h);
            (visible > 0).then_some((visible, area))
        })
        .max_by_key(|&(visible, _)| visible)
        .map(|(_, area)| area)
        .or(primary)
}

fn work_area(monitor: &Monitor) -> Area {
    let area = monitor.work_area();
    (
        area.position.x,
        area.position.y,
        area.size.width,
        area.size.height,
    )
}

fn restore_window(window: &WebviewWindow) -> tauri::Result<()> {
    let app = window.app_handle();
    let saved = window_state::state_path().and_then(|path| window_state::load_window_state(&path));
    let primary = app.primary_monitor()?.as_ref().map(work_area);
    let monitors = app.available_monitors()?;
    let fallback = primary.or_else(|| monitors.first().map(work_area));
    let area = match &saved {
        Some(state) => select_area(state, monitors.iter().map(work_area), fallback),
        None => fallback,
    };
    let center = saved.is_none();
    let mut state = saved.unwrap_or_default();
    if let Some((x, y, w, h)) = area {
        // Positions include the frame, but Tauri sizes the client area.
        let outer = window.outer_size()?;
        let inner = window.inner_size()?;
        let w = w
            .saturating_sub(outer.width.saturating_sub(inner.width))
            .max(1);
        let h = h
            .saturating_sub(outer.height.saturating_sub(inner.height))
            .max(1);
        state = window_state::clamp_to_work_area(&state, (x, y, w, h));
        if center {
            state.x = x.saturating_add_unsigned((w - state.width) / 2);
            state.y = y.saturating_add_unsigned((h - state.height) / 2);
        }
        window.set_position(PhysicalPosition::new(state.x, state.y))?;
    } else {
        window.center()?;
    }
    window.set_min_size(Some(PhysicalSize::new(
        MIN_WIDTH.min(state.width),
        MIN_HEIGHT.min(state.height),
    )))?;
    window.set_size(PhysicalSize::new(state.width, state.height))?;
    let maximized = state.maximized;
    *app.state::<DesktopState>().bounds.lock().unwrap() = state;
    if maximized {
        window.maximize()?;
    }
    window.show()
}

fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    let state = window.state::<DesktopState>();
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            if window.is_minimized().unwrap_or(true) {
                return;
            }
            if let Ok(true) = window.is_maximized() {
                state.bounds.lock().unwrap().maximized = true;
            } else if let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) {
                if size.width > 0 && size.height > 0 {
                    *state.bounds.lock().unwrap() = WindowState {
                        x: pos.x,
                        y: pos.y,
                        width: size.width,
                        height: size.height,
                        maximized: false,
                    };
                }
            }
        }
        WindowEvent::CloseRequested { api, .. } if !state.quitting.load(Ordering::Relaxed) => {
            api.prevent_close();
            state.save_bounds();
            let _ = window.hide();
        }
        _ => {}
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.set_focus();
    }
}

fn is_backend(url: &Url, port: Option<u16>) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && port.is_some()
        && url.port_or_known_default() == port
}

fn is_external(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && match url.host() {
            Some(Host::Domain(host)) => host.trim_end_matches('.') != "localhost",
            Some(Host::Ipv4(ip)) => !ip.is_loopback(),
            Some(Host::Ipv6(ip)) => !ip.is_loopback(),
            None => false,
        }
}

fn open_external(url: &Url) {
    if !is_external(url) {
        return;
    }
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("rundll32");
        cmd.arg("url.dll,FileProtocolHandler")
            .creation_flags(0x0800_0000);
        cmd
    };
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "linux")]
    let mut command = Command::new("xdg-open");
    command.arg(url.as_str());
    thread::spawn(move || {
        let _ = command.status();
    });
}

fn navigate(window: &WebviewWindow, port: u16, route: &str) -> tauri::Result<()> {
    window.navigate(Url::parse(&format!("http://127.0.0.1:{port}{route}")).unwrap())
}

fn start_backend(window: &WebviewWindow, restart: bool) -> Result<(), String> {
    let state = window.state::<DesktopState>();
    let mut listener = state.sse_stop.lock().unwrap();
    if state.quitting.load(Ordering::Relaxed) || (!restart && listener.is_some()) {
        return Ok(());
    }
    if let Some(stop) = listener.take() {
        stop.store(true, Ordering::Relaxed);
    }
    drop(listener);
    let resource_dir = window.app_handle().path().resource_dir().ok();
    let current = state.backend.lock().unwrap().take();
    let handle = if let Some(mut handle) = current {
        handle.restart_if_owned(resource_dir.as_deref())?;
        handle
    } else {
        backend::ensure_backend(resource_dir.as_deref())?
    };
    let mut listener = state.sse_stop.lock().unwrap();
    if state.quitting.load(Ordering::Relaxed) {
        return Ok(());
    }
    let port = handle.port;
    *state.backend.lock().unwrap() = Some(handle);
    let stop = Arc::new(AtomicBool::new(false));
    *listener = Some(stop.clone());
    drop(listener);
    events::spawn_event_listener(window.app_handle().clone(), port, stop);
    navigate(window, port, "/").map_err(|err| format!("无法打开 Atline 本地服务：{err}"))
}

fn confirm_interruption(count: usize, action: &str) -> bool {
    count == 0
        || MessageDialog::new()
            .set_title("Atline")
            .set_level(MessageLevel::Warning)
            .set_description(format!(
                "当前有 {count} 个 Agent 正在运行，{action}将中断它们，是否仍要{action}？"
            ))
            .set_buttons(MessageButtons::YesNo)
            .show()
            == MessageDialogResult::Yes
}

fn service_action(app: AppHandle, restart: bool) {
    thread::spawn(move || {
        let state = app.state::<DesktopState>();
        let action = if restart {
            &state.restart_action
        } else {
            &state.quit_action
        };
        let Ok(_guard) = action.try_lock() else {
            return;
        };
        if state.quitting.load(Ordering::Relaxed) {
            return;
        }
        let current = state
            .backend
            .lock()
            .unwrap()
            .as_ref()
            .map(|b| (b.port, b.is_owned()));
        if let Some((port, true)) = current {
            let action = if restart { "重启" } else { "退出" };
            if !confirm_interruption(backend::active_run_count(port), action) {
                return;
            }
        }
        if restart {
            if let Some(window) = app.get_webview_window("main") {
                if let Err(err) = start_backend(&window, current.is_some()) {
                    MessageDialog::new()
                        .set_title("Atline")
                        .set_level(MessageLevel::Error)
                        .set_description(err)
                        .show();
                }
            }
        } else {
            state.prepare_exit();
            app.exit(0);
        }
    });
}

fn setup_tray(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let menu = MenuBuilder::new(app)
        .text("open", "打开 Atline")
        .text("home", "首页")
        .text("notifications", "通知与待审批")
        .text("chat", "私聊")
        .separator()
        .text("restart", "重启本地服务")
        .text("quit", "退出 Atline")
        .build()?;
    TrayIconBuilder::with_id("main")
        .icon(
            app.default_window_icon()
                .cloned()
                .ok_or("缺少 Atline 托盘图标")?,
        )
        .tooltip("Atline")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_main_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main_window(app),
            id @ ("home" | "notifications" | "chat") => {
                show_main_window(app);
                if let (Some(window), Some(port)) = (
                    app.get_webview_window("main"),
                    app.state::<DesktopState>().port(),
                ) {
                    let route = match id {
                        "notifications" => "/notifications",
                        "chat" => "/chat",
                        _ => "/",
                    };
                    let _ = navigate(&window, port, route);
                }
            }
            "restart" => service_action(app.clone(), true),
            "quit" => service_action(app.clone(), false),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app)
        }))
        .plugin(tauri_plugin_notification::init())
        .manage(DesktopState::default())
        .invoke_handler(tauri::generate_handler![
            pick_directory,
            pick_skill_folder,
            pick_skill_file
        ])
        .on_window_event(on_window_event)
        .setup(|app| {
            setup_tray(app.handle())?;
            let handle = app.handle().clone();
            let startup = Once::new();
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Atline")
                    .visible(false)
                    .on_new_window(move |url, _features| {
                        if is_backend(&url, handle.state::<DesktopState>().port()) {
                            return NewWindowResponse::Allow;
                        }
                        open_external(&url);
                        NewWindowResponse::Deny
                    })
                    .on_page_load(move |window, payload| {
                        if let PageLoadEvent::Finished = payload.event() {
                            startup.call_once(|| {
                                thread::spawn(move || {
                                    let state = window.state::<DesktopState>();
                                    let _guard = state.restart_action.lock().unwrap();
                                    if let Err(err) = start_backend(&window, false) {
                                        let json_err = serde_json::to_string(&err).unwrap();
                                        let _ = window
                                            .eval(format!("window.__setSplashError({json_err})"));
                                    }
                                });
                            });
                        }
                    })
                    .build()?;
            restore_window(&window)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("无法创建 Atline 桌面应用")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, .. }
                if !app.state::<DesktopState>().quitting.load(Ordering::Relaxed) =>
            {
                api.prevent_exit();
                service_action(app.clone(), false);
            }
            RunEvent::Exit => {
                let state = app.state::<DesktopState>();
                state.prepare_exit();
                let backend = state.backend.lock().unwrap().take();
                if let Some(mut backend) = backend {
                    backend.shutdown();
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pickers_are_limited_to_the_main_loopback_webview() {
        use tauri::ipc::Origin;
        let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let acl = context.runtime_authority_mut();
        let remote = |s| Origin::Remote {
            url: Url::parse(s).unwrap(),
        };
        for cmd in ["pick_directory", "pick_skill_folder", "pick_skill_file"] {
            let allowed = |label, origin| acl.resolve_access(cmd, label, label, &origin).is_some();
            assert!(allowed("main", remote("http://127.0.0.1:4310/")));
            assert!(allowed("main", remote("http://127.0.0.1:54565/skills")));
            assert!(!allowed("child", remote("http://127.0.0.1:4310/")));
            assert!(!allowed("main", Origin::Local));
            for url in [
                "http://192.168.1.10:4310/",
                "http://localhost:4310/",
                "https://127.0.0.1:4310/",
                "http://127.0.0.1.example.org/",
                "https://example.org/",
            ] {
                assert!(
                    !allowed("main", remote(url)),
                    "{cmd} unexpectedly allowed for {url}"
                );
            }
        }
    }

    #[test]
    fn pickers_start_at_an_existing_directory_or_a_files_parent() {
        let file = std::env::current_exe().unwrap();
        let dir = file.parent().unwrap();
        assert_eq!(initial_directory(file.to_str()).as_deref(), Some(dir));
        assert_eq!(initial_directory(dir.to_str()).as_deref(), Some(dir));
        assert_eq!(initial_directory(file.join("missing").to_str()), None);
        assert_eq!(initial_directory(None), None);
    }

    #[test]
    fn restore_uses_the_most_visible_monitor_or_falls_back_to_primary() {
        let primary = (0, 0, 1920, 1040);
        let left = (-1440, -200, 1440, 860);
        let state = WindowState {
            x: -1300,
            y: -100,
            ..WindowState::default()
        };
        assert_eq!(
            select_area(&state, [primary, left], Some(primary)),
            Some(left)
        );
        assert_eq!(select_area(&state, [primary], Some(primary)), Some(primary));
        assert_eq!(select_area(&state, [], None), None);
    }

    #[test]
    fn new_windows_only_allow_the_active_local_origin_or_external_web_links() {
        let local = Url::parse("http://127.0.0.1:4310/skills").unwrap();
        assert!(is_backend(&local, Some(4310)));
        assert!(!is_backend(&local, Some(44317)));
        assert!(!is_backend(&local, None));
        assert!(!is_external(&local));
        for link in [
            "http://localhost:4310/",
            "https://127.0.0.1:4310/",
            "file:///C:/example",
            "javascript:void(0)",
        ] {
            let url = Url::parse(link).unwrap();
            assert!(!is_backend(&url, Some(4310)));
            assert!(!is_external(&url));
        }
        for link in ["https://example.com", "http://example.org:8080"] {
            assert!(is_external(&Url::parse(link).unwrap()));
        }
    }
}
