use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WindowEvent,
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
const WINDOWS_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

#[cfg(target_os = "windows")]
const WINDOWS_RUN_VALUE: &str = "AoniKeep";

const DEFAULT_GLOBAL_HOTKEY: &str = "Ctrl+Alt+K";
const TRAY_ID: &str = "aonikeep-tray";

const MIN_WINDOW_WIDTH: u32 = 720;
const MIN_WINDOW_HEIGHT: u32 = 500;
const MAX_WINDOW_WIDTH: u32 = 7680;
const MAX_WINDOW_HEIGHT: u32 = 4320;
const MINIMIZED_COORD_SENTINEL: i32 = -30_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub x: Option<i32>,
    #[serde(default)]
    pub y: Option<i32>,
    #[serde(default)]
    pub maximized: bool,
}

static WINDOW_STATE_CACHE: OnceLock<Mutex<Option<WindowState>>> = OnceLock::new();
static WINDOW_SAVE_GEN: AtomicU64 = AtomicU64::new(0);
static RESTORE_MAXIMIZED_ON_SHOW: AtomicBool = AtomicBool::new(false);

fn window_state_cache() -> &'static Mutex<Option<WindowState>> {
    WINDOW_STATE_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn sanitize_window_state(state: WindowState) -> Option<WindowState> {
    if state.width == 0 || state.height == 0 {
        return None;
    }
    let width = state.width.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH);
    let height = state.height.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT);
    let (x, y) = match (state.x, state.y) {
        (Some(px), Some(py)) if px > MINIMIZED_COORD_SENTINEL && py > MINIMIZED_COORD_SENTINEL => {
            (Some(px), Some(py))
        }
        _ => (None, None),
    };
    Some(WindowState {
        width,
        height,
        x,
        y,
        maximized: state.maximized,
    })
}

pub fn is_rect_visible_on_monitors(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    monitors: &[(i32, i32, u32, u32)],
) -> bool {
    let win_left = x as i64;
    let win_top = y as i64;
    let win_right = win_left + width as i64;
    let win_bottom = win_top + height as i64;

    monitors.iter().any(|&(mx, my, mw, mh)| {
        let mon_left = mx as i64;
        let mon_top = my as i64;
        let mon_right = mon_left + mw as i64;
        let mon_bottom = mon_top + mh as i64;

        let overlap_w = win_right.min(mon_right) - win_left.max(mon_left);
        let overlap_h = win_bottom.min(mon_bottom) - win_top.max(mon_top);
        overlap_w >= 80 && overlap_h >= 40
    })
}

pub fn update_cached_window_state(
    prev: Option<WindowState>,
    width: u32,
    height: u32,
    x: Option<i32>,
    y: Option<i32>,
    is_minimized: bool,
    is_maximized: bool,
) -> Option<WindowState> {
    if is_minimized {
        return prev;
    }
    if is_maximized {
        let base = prev.or_else(|| {
            if width >= 200 && height >= 200 {
                sanitize_window_state(WindowState {
                    width,
                    height,
                    x,
                    y,
                    maximized: true,
                })
            } else {
                None
            }
        });
        return base.map(|mut s| {
            s.maximized = true;
            s
        });
    }
    if width < 200 || height < 200 {
        return prev;
    }
    sanitize_window_state(WindowState {
        width,
        height,
        x,
        y,
        maximized: false,
    })
}

fn window_state_file_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("window_state.json"))
}

fn load_persisted_window_state(app: &AppHandle) -> Option<WindowState> {
    let raw = window_state_file_path(app)
        .and_then(|path| fs::read_to_string(path).ok())?;
    let parsed = serde_json::from_str::<WindowState>(&raw).ok()?;
    sanitize_window_state(parsed)
}

fn save_persisted_window_state(app: &AppHandle, state: &WindowState) {
    let Some(path) = window_state_file_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(state) {
        let _ = fs::write(path, json);
    }
}

fn flush_cached_window_state(app: &AppHandle) {
    WINDOW_SAVE_GEN.fetch_add(1, Ordering::SeqCst);
    let snapshot = window_state_cache()
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    if let Some(state) = snapshot {
        save_persisted_window_state(app, &state);
    }
}

fn restore_window_state(app: &AppHandle, start_minimized: bool) {
    let Some(state) = load_persisted_window_state(app) else {
        return;
    };
    if let Ok(mut guard) = window_state_cache().lock() {
        *guard = Some(state.clone());
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.set_size(PhysicalSize::new(state.width, state.height));

    if let (Some(x), Some(y)) = (state.x, state.y) {
        let monitors: Vec<(i32, i32, u32, u32)> = window
            .available_monitors()
            .unwrap_or_default()
            .into_iter()
            .map(|m| {
                let pos = m.position();
                let size = m.size();
                (pos.x, pos.y, size.width, size.height)
            })
            .collect();
        if is_rect_visible_on_monitors(x, y, state.width, state.height, &monitors) {
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
    }

    if state.maximized {
        if start_minimized {
            RESTORE_MAXIMIZED_ON_SHOW.store(true, Ordering::SeqCst);
        } else {
            let _ = window.maximize();
        }
    }
}

fn capture_window_state(window: &tauri::Window, flush_immediately: bool) {
    if window.label() != "main" {
        return;
    }
    if !flush_immediately && !window.is_visible().unwrap_or(true) {
        return;
    }
    let is_minimized = window.is_minimized().unwrap_or(false);
    let is_maximized = window.is_maximized().unwrap_or(false);
    let Ok(size) = window.inner_size() else {
        return;
    };
    let pos = window.outer_position().ok();

    let next_state = {
        let Ok(mut guard) = window_state_cache().lock() else {
            return;
        };
        let updated = update_cached_window_state(
            guard.clone(),
            size.width,
            size.height,
            pos.map(|p| p.x),
            pos.map(|p| p.y),
            is_minimized,
            is_maximized,
        );
        *guard = updated.clone();
        updated
    };

    if next_state.is_none() {
        return;
    }

    let app = window.app_handle().clone();
    if flush_immediately {
        WINDOW_SAVE_GEN.fetch_add(1, Ordering::SeqCst);
        if let Some(state) = next_state {
            save_persisted_window_state(&app, &state);
        }
    } else {
        let gen = WINDOW_SAVE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            if WINDOW_SAVE_GEN.load(Ordering::SeqCst) == gen {
                let snapshot = window_state_cache()
                    .lock()
                    .ok()
                    .and_then(|guard| guard.clone());
                if let Some(state) = snapshot {
                    save_persisted_window_state(&app, &state);
                }
            }
        });
    }
}

pub const MOD_ALT: u32 = 0x0001;
pub const MOD_CONTROL: u32 = 0x0002;
pub const MOD_SHIFT: u32 = 0x0004;
pub const MOD_WIN: u32 = 0x0008;
#[cfg(target_os = "windows")]
const MOD_NOREPEAT: u32 = 0x4000;

fn default_global_hotkey() -> String {
    DEFAULT_GLOBAL_HOTKEY.to_string()
}

fn tray_tooltip_text(hotkey: &str) -> String {
    let trimmed = hotkey.trim();
    if trimmed.is_empty() {
        "AoniKeep".to_string()
    } else {
        format!("AoniKeep ({trimmed})")
    }
}

/// Parses a human-readable hotkey like "Ctrl+Alt+K" or "Ctrl+Shift+Space" into
/// `(win32_modifiers, virtual_key, canonical_label)`. Returns `Ok(None)` when disabled.
pub fn parse_hotkey(input: &str) -> Result<Option<(u32, u32, String)>, String> {
    let trimmed = input.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("none")
        || trimmed.eq_ignore_ascii_case("off")
        || trimmed.eq_ignore_ascii_case("desactivado")
    {
        return Ok(None);
    }

    let mut mods: u32 = 0;
    let mut key_info: Option<(u32, String)> = None;

    for raw_part in trimmed.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            return Err("Formato de atajo inválido (segmento vacío).".to_string());
        }
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "ctrl" | "control" => mods |= MOD_CONTROL,
            "alt" => mods |= MOD_ALT,
            "shift" => mods |= MOD_SHIFT,
            "win" | "super" | "meta" => mods |= MOD_WIN,
            _ => {
                if key_info.is_some() {
                    return Err("El atajo solo puede contener una tecla principal.".to_string());
                }
                let parsed_key = if lower == "space" || lower == "espacio" {
                    Some((0x20u32, "Space".to_string()))
                } else if part.len() == 1 {
                    let ch = part.chars().next().unwrap().to_ascii_uppercase();
                    if ch.is_ascii_alphabetic() || ch.is_ascii_digit() {
                        Some((ch as u32, ch.to_string()))
                    } else {
                        None
                    }
                } else if let Some(rest) = lower.strip_prefix('f') {
                    match rest.parse::<u32>() {
                        Ok(n) if (1..=12).contains(&n) => {
                            Some((0x70 + (n - 1), format!("F{n}")))
                        }
                        _ => None,
                    }
                } else {
                    None
                };

                match parsed_key {
                    Some(info) => key_info = Some(info),
                    None => {
                        return Err(format!(
                            "Tecla no soportada en el atajo global: \"{part}\". Usá A–Z, 0–9, F1–F12 o Space."
                        ));
                    }
                }
            }
        }
    }

    if mods == 0 {
        return Err("El atajo global debe incluir al menos un modificador (Ctrl, Alt, Shift o Win).".to_string());
    }
    let (vk, key_label) = key_info
        .ok_or_else(|| "El atajo global debe incluir una tecla principal (ej: K, Space, F9).".to_string())?;

    let mut labels = Vec::new();
    if mods & MOD_CONTROL != 0 {
        labels.push("Ctrl");
    }
    if mods & MOD_ALT != 0 {
        labels.push("Alt");
    }
    if mods & MOD_SHIFT != 0 {
        labels.push("Shift");
    }
    if mods & MOD_WIN != 0 {
        labels.push("Win");
    }
    labels.push(&key_label);

    Ok(Some((mods, vk, labels.join("+"))))
}

static KEEP_IN_TRAY_ON_CLOSE: AtomicBool = AtomicBool::new(true);
static LOCK_ON_MINIMIZE_TO_TRAY: AtomicBool = AtomicBool::new(false);
static ALLOW_APP_EXIT: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopResidentSettings {
    pub start_minimized_with_windows: bool,
    pub keep_in_tray_on_close: bool,
    #[serde(default)]
    pub lock_on_minimize_to_tray: bool,
    #[serde(default = "default_global_hotkey")]
    pub global_hotkey: String,
}

impl Default for DesktopResidentSettings {
    fn default() -> Self {
        Self {
            start_minimized_with_windows: false,
            keep_in_tray_on_close: true,
            lock_on_minimize_to_tray: false,
            global_hotkey: default_global_hotkey(),
        }
    }
}

fn settings_file_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("resident_settings.json"))
}

fn load_persisted_settings(app: &AppHandle) -> DesktopResidentSettings {
    let mut settings = settings_file_path(app)
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<DesktopResidentSettings>(&raw).ok())
        .unwrap_or_default();

    #[cfg(target_os = "windows")]
    {
        if let Some(enabled) = is_windows_autostart_enabled() {
            settings.start_minimized_with_windows = enabled;
        }
    }

    KEEP_IN_TRAY_ON_CLOSE.store(settings.keep_in_tray_on_close, Ordering::Relaxed);
    LOCK_ON_MINIMIZE_TO_TRAY.store(settings.lock_on_minimize_to_tray, Ordering::Relaxed);
    settings
}

fn save_persisted_settings(app: &AppHandle, settings: &DesktopResidentSettings) -> Result<(), String> {
    let path = settings_file_path(app).ok_or_else(|| "No se pudo resolver la carpeta de configuración.".to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Error creando carpeta de config: {e}"))?;
    }
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("Error serializando configuración: {e}"))?;
    fs::write(path, json).map_err(|e| format!("Error guardando configuración: {e}"))?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn is_windows_autostart_enabled() -> Option<bool> {
    let output = std::process::Command::new("reg")
        .args(["query", WINDOWS_RUN_KEY, "/v", WINDOWS_RUN_VALUE])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    Some(output.status.success())
}

#[cfg(target_os = "windows")]
fn apply_windows_autostart(enabled: bool) -> Result<(), String> {
    if enabled {
        let exe = std::env::current_exe()
            .map_err(|e| format!("No se pudo detectar la ruta del ejecutable: {e}"))?;
        let cmd_value = format!("\"{}\" --minimized", exe.display());
        let output = std::process::Command::new("reg")
            .args([
                "add",
                WINDOWS_RUN_KEY,
                "/v",
                WINDOWS_RUN_VALUE,
                "/t",
                "REG_SZ",
                "/d",
                &cmd_value,
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("No se pudo ejecutar reg.exe: {e}"))?;
        if !output.status.success() {
            return Err("No se pudo registrar el inicio automático con Windows.".to_string());
        }
    } else {
        let _ = std::process::Command::new("reg")
            .args(["delete", WINDOWS_RUN_KEY, "/v", WINDOWS_RUN_VALUE, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    Ok(())
}

pub fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        if RESTORE_MAXIMIZED_ON_SHOW.swap(false, Ordering::SeqCst) {
            let _ = window.maximize();
        }
        let _ = window.set_focus();
    }
}

pub fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let is_visible = window.is_visible().unwrap_or(false);
        let is_minimized = window.is_minimized().unwrap_or(false);
        let is_focused = window.is_focused().unwrap_or(false);
        if is_visible && !is_minimized && is_focused {
            if KEEP_IN_TRAY_ON_CLOSE.load(Ordering::Relaxed) {
                let _ = window.hide();
            } else {
                let _ = window.minimize();
            }
            if LOCK_ON_MINIMIZE_TO_TRAY.load(Ordering::Relaxed) {
                let _ = app.emit("aonikeep://lock-all", ());
            }
            return;
        }
    }
    restore_main_window(app);
}

#[cfg(target_os = "windows")]
mod win_hotkey {
    use super::{parse_hotkey, toggle_main_window, MOD_NOREPEAT};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{mpsc, Mutex, OnceLock};
    use std::time::Duration;
    use tauri::AppHandle;

    const HOTKEY_ID: i32 = 1;
    const WM_QUIT: u32 = 0x0012;
    const WM_HOTKEY: u32 = 0x0312;
    const WM_APP_RELOAD_HOTKEY: u32 = 0x8001;

    #[repr(C)]
    #[derive(Default)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct MSG {
        hwnd: isize,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt: POINT,
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterHotKey(h_wnd: isize, id: i32, fs_modifiers: u32, vk: u32) -> i32;
        fn UnregisterHotKey(h_wnd: isize, id: i32) -> i32;
        fn GetMessageW(
            lp_msg: *mut MSG,
            h_wnd: isize,
            w_msg_filter_min: u32,
            w_msg_filter_max: u32,
        ) -> i32;
        fn PeekMessageW(
            lp_msg: *mut MSG,
            h_wnd: isize,
            w_msg_filter_min: u32,
            w_msg_filter_max: u32,
            w_remove_msg: u32,
        ) -> i32;
        fn PostThreadMessageW(id_thread: u32, msg: u32, w_param: usize, l_param: isize) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
    }

    struct ReloadRequest {
        target: Option<(u32, u32, String)>,
        reply: mpsc::SyncSender<Result<(), String>>,
    }

    static HOTKEY_THREAD_ID: AtomicU32 = AtomicU32::new(0);
    static PENDING_RELOAD: OnceLock<Mutex<Option<ReloadRequest>>> = OnceLock::new();

    fn pending_reload_slot() -> &'static Mutex<Option<ReloadRequest>> {
        PENDING_RELOAD.get_or_init(|| Mutex::new(None))
    }

    pub fn start(app: AppHandle, initial_hotkey: &str) {
        if HOTKEY_THREAD_ID.load(Ordering::SeqCst) != 0 {
            return;
        }
        let initial_parsed = match parse_hotkey(initial_hotkey) {
            Ok(parsed) => parsed,
            Err(err) => {
                eprintln!("[AoniKeep] Atajo global inválido ({initial_hotkey}): {err}");
                None
            }
        };

        let (ready_tx, ready_rx) = mpsc::sync_channel::<u32>(1);
        let spawn_res = std::thread::Builder::new()
            .name("aonikeep-hotkey".to_string())
            .spawn(move || unsafe {
                let mut msg = MSG::default();
                // Ensure the thread's Win32 message queue exists before exposing its thread id.
                let _ = PeekMessageW(&mut msg, 0, 0, 0, 0);
                let tid = GetCurrentThreadId();

                let mut active: Option<(u32, u32)> = None;
                if let Some((mods, vk, label)) = initial_parsed {
                    if RegisterHotKey(0, HOTKEY_ID, mods | MOD_NOREPEAT, vk) != 0 {
                        active = Some((mods, vk));
                    } else {
                        eprintln!(
                            "[AoniKeep] No se pudo registrar el atajo global {label}: ya está en uso."
                        );
                    }
                }

                HOTKEY_THREAD_ID.store(tid, Ordering::SeqCst);
                let _ = ready_tx.send(tid);

                while GetMessageW(&mut msg, 0, 0, 0) > 0 {
                    if msg.message == WM_HOTKEY && msg.w_param == HOTKEY_ID as usize {
                        let handle = app.clone();
                        let _ = app.run_on_main_thread(move || toggle_main_window(&handle));
                    } else if msg.message == WM_APP_RELOAD_HOTKEY {
                        let req_opt = pending_reload_slot()
                            .lock()
                            .ok()
                            .and_then(|mut guard| guard.take());
                        if let Some(req) = req_opt {
                            let prev = active;
                            if prev.is_some() {
                                let _ = UnregisterHotKey(0, HOTKEY_ID);
                                active = None;
                            }

                            let result = match req.target {
                                None => Ok(()),
                                Some((mods, vk, label)) => {
                                    if RegisterHotKey(0, HOTKEY_ID, mods | MOD_NOREPEAT, vk) != 0 {
                                        active = Some((mods, vk));
                                        Ok(())
                                    } else {
                                        if let Some((pm, pvk)) = prev {
                                            if RegisterHotKey(0, HOTKEY_ID, pm | MOD_NOREPEAT, pvk)
                                                != 0
                                            {
                                                active = Some((pm, pvk));
                                            }
                                        }
                                        Err(format!(
                                            "El atajo {label} ya está en uso por otra aplicación de Windows."
                                        ))
                                    }
                                }
                            };
                            let _ = req.reply.send(result);
                        }
                    }
                }

                if active.is_some() {
                    let _ = UnregisterHotKey(0, HOTKEY_ID);
                }
                HOTKEY_THREAD_ID.store(0, Ordering::SeqCst);
            });

        if spawn_res.is_ok() {
            let _ = ready_rx.recv_timeout(Duration::from_secs(2));
        }
    }

    pub fn apply(hotkey: &str) -> Result<String, String> {
        let parsed = parse_hotkey(hotkey)?;
        let canonical = parsed
            .as_ref()
            .map(|(_, _, label)| label.clone())
            .unwrap_or_default();

        let tid = HOTKEY_THREAD_ID.load(Ordering::SeqCst);
        if tid == 0 {
            return Ok(canonical);
        }

        let (reply_tx, reply_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        {
            let mut slot = pending_reload_slot()
                .lock()
                .map_err(|_| "Error interno al actualizar el atajo global.".to_string())?;
            *slot = Some(ReloadRequest {
                target: parsed,
                reply: reply_tx,
            });
        }

        let posted = unsafe { PostThreadMessageW(tid, WM_APP_RELOAD_HOTKEY, 0, 0) };
        if posted == 0 {
            if let Ok(mut slot) = pending_reload_slot().lock() {
                let _ = slot.take();
            }
            return Err("No se pudo comunicar con el controlador de atajos de Windows.".to_string());
        }

        reply_rx
            .recv_timeout(Duration::from_secs(2))
            .map_err(|_| "Tiempo de espera agotado al registrar el atajo global.".to_string())??;

        Ok(canonical)
    }

    pub fn stop() {
        let tid = HOTKEY_THREAD_ID.load(Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_QUIT, 0, 0);
            }
        }
    }
}

pub fn setup_desktop_resident(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let settings = load_persisted_settings(app.handle());
    KEEP_IN_TRAY_ON_CLOSE.store(settings.keep_in_tray_on_close, Ordering::Relaxed);
    LOCK_ON_MINIMIZE_TO_TRAY.store(settings.lock_on_minimize_to_tray, Ordering::Relaxed);

    #[cfg(target_os = "windows")]
    win_hotkey::start(app.handle().clone(), &settings.global_hotkey);

    let open_item = MenuItem::with_id(app, "open", "Abrir AoniKeep", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Salir", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

    let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(tray_tooltip_text(&settings.global_hotkey))
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => restore_main_window(app),
            "quit" => {
                ALLOW_APP_EXIT.store(true, Ordering::SeqCst);
                flush_cached_window_state(app);
                #[cfg(target_os = "windows")]
                win_hotkey::stop();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                restore_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray_builder = tray_builder.icon(icon.clone());
    }

    tray_builder.build(app)?;

    // Restore saved window geometry before hiding/showing the window
    let start_minimized = std::env::args().any(|arg| arg == "--minimized");
    restore_window_state(app.handle(), start_minimized);

    // Start hidden in the system tray if launched with `--minimized` (e.g. Windows autostart)
    if start_minimized {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.hide();
        }
    }

    Ok(())
}

pub fn handle_window_event(window: &tauri::Window, event: &WindowEvent) {
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            capture_window_state(window, true);
            if !ALLOW_APP_EXIT.load(Ordering::SeqCst)
                && KEEP_IN_TRAY_ON_CLOSE.load(Ordering::Relaxed)
            {
                api.prevent_close();
                let _ = window.hide();
                if LOCK_ON_MINIMIZE_TO_TRAY.load(Ordering::Relaxed) {
                    let _ = window.app_handle().emit("aonikeep://lock-all", ());
                }
            }
        }
        WindowEvent::Resized(_) => {
            capture_window_state(window, false);
            if LOCK_ON_MINIMIZE_TO_TRAY.load(Ordering::Relaxed)
                && window.is_minimized().unwrap_or(false)
            {
                let _ = window.app_handle().emit("aonikeep://lock-all", ());
            }
        }
        WindowEvent::Moved(_) => {
            capture_window_state(window, false);
        }
        WindowEvent::Destroyed => {
            if window.label() == "main" {
                flush_cached_window_state(window.app_handle());
            }
        }
        _ => {}
    }
}

#[tauri::command]
pub fn get_desktop_resident_settings(app: AppHandle) -> DesktopResidentSettings {
    load_persisted_settings(&app)
}

#[tauri::command]
pub fn set_desktop_resident_settings(
    app: AppHandle,
    start_minimized_with_windows: bool,
    keep_in_tray_on_close: bool,
    lock_on_minimize_to_tray: Option<bool>,
    global_hotkey: Option<String>,
) -> Result<DesktopResidentSettings, String> {
    let current = load_persisted_settings(&app);
    let requested_hotkey = global_hotkey.unwrap_or(current.global_hotkey);

    #[cfg(target_os = "windows")]
    let canonical_hotkey = win_hotkey::apply(&requested_hotkey)?;

    #[cfg(not(target_os = "windows"))]
    let canonical_hotkey = parse_hotkey(&requested_hotkey)?
        .map(|(_, _, label)| label)
        .unwrap_or_default();

    #[cfg(target_os = "windows")]
    apply_windows_autostart(start_minimized_with_windows)?;

    let lock_min = lock_on_minimize_to_tray
        .unwrap_or_else(|| LOCK_ON_MINIMIZE_TO_TRAY.load(Ordering::Relaxed));

    let settings = DesktopResidentSettings {
        start_minimized_with_windows,
        keep_in_tray_on_close,
        lock_on_minimize_to_tray: lock_min,
        global_hotkey: canonical_hotkey,
    };
    KEEP_IN_TRAY_ON_CLOSE.store(keep_in_tray_on_close, Ordering::Relaxed);
    LOCK_ON_MINIMIZE_TO_TRAY.store(lock_min, Ordering::Relaxed);
    save_persisted_settings(&app, &settings)?;

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tray_tooltip_text(&settings.global_hotkey)));
    }

    Ok(settings)
}

#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    restore_main_window(&app);
}

#[tauri::command]
pub fn send_native_notification(title: String, body: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::thread::spawn(move || {
            let script = r#"
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastText02"><text id="1"></text><text id="2"></text></binding></visual></toast>')
$texts = $xml.GetElementsByTagName('text')
$texts.Item(0).AppendChild($xml.CreateTextNode($env:AONIKEEP_NOTIF_TITLE)) | Out-Null
$texts.Item(1).AppendChild($xml.CreateTextNode($env:AONIKEEP_NOTIF_BODY)) | Out-Null
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
"#;
            let _ = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script])
                .env("AONIKEEP_NOTIF_TITLE", title)
                .env("AONIKEEP_NOTIF_BODY", body)
                .creation_flags(CREATE_NO_WINDOW)
                .output();
        });
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (title, body);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_hotkey_canonicalizes_valid_combos() {
        assert_eq!(
            parse_hotkey("Ctrl+Alt+K").unwrap(),
            Some((MOD_CONTROL | MOD_ALT, b'K' as u32, "Ctrl+Alt+K".to_string()))
        );
        assert_eq!(
            parse_hotkey("shift + ctrl + space").unwrap(),
            Some((MOD_CONTROL | MOD_SHIFT, 0x20, "Ctrl+Shift+Space".to_string()))
        );
        assert_eq!(
            parse_hotkey("alt+f12").unwrap(),
            Some((MOD_ALT, 0x7B, "Alt+F12".to_string()))
        );
        assert_eq!(parse_hotkey("").unwrap(), None);
        assert_eq!(parse_hotkey("none").unwrap(), None);
        assert_eq!(parse_hotkey("Desactivado").unwrap(), None);
    }

    #[test]
    fn parse_hotkey_rejects_invalid_combos() {
        assert!(parse_hotkey("K").is_err());
        assert!(parse_hotkey("Ctrl+Alt").is_err());
        assert!(parse_hotkey("Ctrl+Nope").is_err());
        assert!(parse_hotkey("Ctrl+A+B").is_err());
        assert!(parse_hotkey("Ctrl++K").is_err());
    }

    #[test]
    fn desktop_settings_deserialize_defaults_global_hotkey() {
        let json = r#"{"startMinimizedWithWindows":false,"keepInTrayOnClose":true}"#;
        let settings: DesktopResidentSettings = serde_json::from_str(json).unwrap();
        assert_eq!(settings.global_hotkey, "Ctrl+Alt+K");
    }

    #[test]
    fn sanitize_window_state_clamps_and_strips_sentinels() {
        assert_eq!(
            sanitize_window_state(WindowState {
                width: 0,
                height: 600,
                x: Some(100),
                y: Some(100),
                maximized: false,
            }),
            None
        );

        assert_eq!(
            sanitize_window_state(WindowState {
                width: 400,
                height: 300,
                x: Some(-32000),
                y: Some(-32000),
                maximized: false,
            }),
            Some(WindowState {
                width: MIN_WINDOW_WIDTH,
                height: MIN_WINDOW_HEIGHT,
                x: None,
                y: None,
                maximized: false,
            })
        );
    }

    #[test]
    fn rect_visibility_handles_primary_secondary_and_unplugged_monitors() {
        let monitors = vec![(0, 0, 1920, 1080), (-1920, 0, 1920, 1080)];
        assert!(is_rect_visible_on_monitors(100, 100, 1200, 800, &monitors));
        assert!(is_rect_visible_on_monitors(-1200, 50, 1000, 700, &monitors));
        assert!(!is_rect_visible_on_monitors(2500, 100, 1200, 800, &monitors));
        assert!(!is_rect_visible_on_monitors(-3200, 100, 1000, 700, &monitors));
    }

    #[test]
    fn update_cached_window_state_preserves_normal_size_across_max_and_min() {
        let normal = update_cached_window_state(
            None,
            1440,
            900,
            Some(120),
            Some(80),
            false,
            false,
        );
        assert_eq!(
            normal,
            Some(WindowState {
                width: 1440,
                height: 900,
                x: Some(120),
                y: Some(80),
                maximized: false,
            })
        );

        let maxed = update_cached_window_state(
            normal.clone(),
            1920,
            1080,
            Some(-8),
            Some(-8),
            false,
            true,
        );
        assert_eq!(
            maxed,
            Some(WindowState {
                width: 1440,
                height: 900,
                x: Some(120),
                y: Some(80),
                maximized: true,
            })
        );

        // Minimized 0x0 must never overwrite the saved normal geometry or maximized flag.
        let minimized = update_cached_window_state(
            maxed.clone(),
            0,
            0,
            Some(-32000),
            Some(-32000),
            true,
            false,
        );
        assert_eq!(minimized, maxed);

        // Unmaximizing and resizing updates geometry normally.
        let resized = update_cached_window_state(
            maxed,
            1100,
            720,
            Some(200),
            Some(150),
            false,
            false,
        );
        assert_eq!(
            resized,
            Some(WindowState {
                width: 1100,
                height: 720,
                x: Some(200),
                y: Some(150),
                maximized: false,
            })
        );
    }
}
