use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::{BufReader, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
};

pub const MIN_WIDTH: u32 = 420;
pub const MIN_HEIGHT: u32 = 640;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            x: 0,
            y: 0,
            width: 1280,
            height: 860,
            maximized: false,
        }
    }
}

pub fn state_path() -> Option<PathBuf> {
    let dir = |key: &str| {
        env::var_os(key)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    #[cfg(windows)]
    let base = dir("LOCALAPPDATA")?.join("Atline");
    #[cfg(target_os = "macos")]
    let base = dir("HOME")?.join("Library/Application Support/Atline");
    #[cfg(not(any(windows, target_os = "macos")))]
    let base = dir("XDG_CONFIG_HOME")
        .or_else(|| dir("HOME").map(|home| home.join(".config")))?
        .join("atline");
    Some(base.join("window-state.json"))
}

pub fn clamp_to_work_area(
    state: &WindowState,
    (left, top, area_width, area_height): (i32, i32, u32, u32),
) -> WindowState {
    // A small work area takes precedence over the usual minimum size.
    let width = state.width.max(MIN_WIDTH).min(area_width);
    let height = state.height.max(MIN_HEIGHT).min(area_height);
    WindowState {
        x: state
            .x
            .clamp(left, left.saturating_add_unsigned(area_width - width)),
        y: state
            .y
            .clamp(top, top.saturating_add_unsigned(area_height - height)),
        width,
        height,
        maximized: state.maximized,
    }
}

pub fn load_window_state(path: &Path) -> Option<WindowState> {
    let file = fs::File::open(path).ok()?;
    let state: WindowState = serde_json::from_reader(BufReader::new(file)).ok()?;
    (state.width > 0 && state.height > 0).then_some(state)
}

pub fn save_window_state(path: &Path, state: &WindowState) {
    static NEXT_ID: AtomicUsize = AtomicUsize::new(0);
    let Some(parent) = path.parent() else { return };
    if fs::create_dir_all(parent).is_err() {
        return;
    }

    // Separate writers must never share a partial file. Rename on the same volume.
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(".window-state-{}-{id}.tmp", std::process::id()));
    let Ok(mut file) = fs::File::create_new(&tmp) else {
        return;
    };
    let written = serde_json::to_vec(state).is_ok_and(|data| file.write_all(&data).is_ok());
    drop(file);
    if !written || fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(name: &str) -> PathBuf {
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "atline-window-{name}-{timestamp}-{}",
            std::process::id()
        ));
        fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn state_uses_the_users_config_directory() {
        #[cfg(windows)]
        let expected = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(|dir| PathBuf::from(dir).join("Atline/window-state.json"));
        #[cfg(target_os = "macos")]
        let expected = std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(|dir| {
                PathBuf::from(dir).join("Library/Application Support/Atline/window-state.json")
            });
        #[cfg(not(any(windows, target_os = "macos")))]
        let expected = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .filter(|v| !v.is_empty())
                    .map(|dir| PathBuf::from(dir).join(".config"))
            })
            .map(|dir| dir.join("atline/window-state.json"));
        assert_eq!(state_path(), expected);
    }

    #[test]
    fn creates_parent_and_atomically_replaces_previous_state() {
        let dir = test_dir("save");
        let path = dir.join("nested/window-state.json");
        let mut state = WindowState {
            x: -800,
            y: 45,
            width: 730,
            height: 810,
            maximized: true,
        };
        save_window_state(&path, &state);
        assert_eq!(load_window_state(&path), Some(state.clone()));
        let previous_file = fs::File::open(&path).unwrap();
        let previous_state = state.clone();
        state.maximized = false;
        state.x = 90;
        save_window_state(&path, &state);
        assert_eq!(load_window_state(&path), Some(state));
        // Readers that opened the old file must still see its original contents.
        assert_eq!(
            serde_json::from_reader::<_, WindowState>(previous_file).unwrap(),
            previous_state
        );
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ignores_missing_corrupt_and_invalid_state() {
        let dir = test_dir("load");
        let path = dir.join("window-state.json");
        assert_eq!(load_window_state(&path), None);
        for data in [
            "broken",
            r#"{"x":1}"#,
            r#"{"x":0,"y":0,"width":-1,"height":700,"maximized":false}"#,
            r#"{"x":0,"y":0,"width":0,"height":700,"maximized":false}"#,
            r#"{"x":0,"y":0,"width":700,"height":0,"maximized":false}"#,
        ] {
            fs::write(&path, data).unwrap();
            assert_eq!(load_window_state(&path), None, "{data}");
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_replace_preserves_destination_and_cleans_up() {
        let dir = test_dir("failure");
        let path = dir.join("window-state.json");
        fs::create_dir(&path).unwrap();
        save_window_state(&path, &WindowState::default());
        assert!(path.is_dir());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn preserves_visible_windows_on_negative_monitors() {
        let state = WindowState {
            x: -1800,
            y: -50,
            ..WindowState::default()
        };
        let restored = clamp_to_work_area(&state, (-1920, -240, 1920, 1080));
        assert_eq!(
            (restored.x, restored.y, restored.width, restored.height),
            (-1800, -50, 1280, 860)
        );
    }

    #[test]
    fn caps_oversized_windows_and_keeps_maximized_flag() {
        let state = WindowState {
            x: i32::MAX,
            y: i32::MIN,
            width: u32::MAX,
            height: u32::MAX,
            maximized: true,
        };
        let restored = clamp_to_work_area(&state, (-1920, 20, 1920, 1040));
        assert_eq!(
            restored,
            WindowState {
                x: -1920,
                y: 20,
                width: 1920,
                height: 1040,
                maximized: true
            }
        );
    }

    #[test]
    fn expands_tiny_windows_before_clamping_their_position() {
        let state = WindowState {
            x: 200,
            y: 950,
            width: 1,
            height: 1,
            maximized: false,
        };
        let restored = clamp_to_work_area(&state, (-1200, -50, 1200, 900));
        assert_eq!(
            restored,
            WindowState {
                x: -420,
                y: 210,
                width: 420,
                height: 640,
                maximized: false
            }
        );
    }

    #[test]
    fn areas_smaller_than_the_minimum_still_fit() {
        let state = WindowState::default();
        let restored = clamp_to_work_area(&state, (48, 30, 300, 240));
        assert_eq!(
            restored,
            WindowState {
                x: 48,
                y: 30,
                width: 300,
                height: 240,
                maximized: false
            }
        );
        let empty = clamp_to_work_area(&state, (0, 0, 0, 0));
        assert_eq!((empty.width, empty.height), (0, 0));
    }

    #[test]
    fn wide_work_areas_do_not_overflow_screen_coordinates() {
        let state = WindowState {
            x: i32::MAX,
            y: i32::MIN,
            ..WindowState::default()
        };
        let restored = clamp_to_work_area(&state, (200, -50, u32::MAX, 900));
        assert_eq!((restored.x, restored.y), (i32::MAX, -50));
    }
}
