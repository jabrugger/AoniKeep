use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WindowEvent,
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
const WINDOWS_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

#[cfg(target_os = "windows")]
const WINDOWS_RUN_VALUE: &str = "AoniKeep";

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
}

impl Default for DesktopResidentSettings {
    fn default() -> Self {
        Self {
            start_minimized_with_windows: false,
            keep_in_tray_on_close: true,
            lock_on_minimize_to_tray: false,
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
        let _ = window.set_focus();
    }
}

pub fn setup_desktop_resident(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let settings = load_persisted_settings(app.handle());
    KEEP_IN_TRAY_ON_CLOSE.store(settings.keep_in_tray_on_close, Ordering::Relaxed);
    LOCK_ON_MINIMIZE_TO_TRAY.store(settings.lock_on_minimize_to_tray, Ordering::Relaxed);

    let open_item = MenuItem::with_id(app, "open", "Abrir AoniKeep", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Salir", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

    let mut tray_builder = TrayIconBuilder::with_id("aonikeep-tray")
        .menu(&menu)
        .tooltip("AoniKeep")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => restore_main_window(app),
            "quit" => {
                ALLOW_APP_EXIT.store(true, Ordering::SeqCst);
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

    // Start hidden in the system tray if launched with `--minimized` (e.g. Windows autostart)
    let start_minimized = std::env::args().any(|arg| arg == "--minimized");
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
            if LOCK_ON_MINIMIZE_TO_TRAY.load(Ordering::Relaxed)
                && window.is_minimized().unwrap_or(false)
            {
                let _ = window.app_handle().emit("aonikeep://lock-all", ());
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
) -> Result<DesktopResidentSettings, String> {
    #[cfg(target_os = "windows")]
    apply_windows_autostart(start_minimized_with_windows)?;

    let lock_min = lock_on_minimize_to_tray
        .unwrap_or_else(|| LOCK_ON_MINIMIZE_TO_TRAY.load(Ordering::Relaxed));

    let settings = DesktopResidentSettings {
        start_minimized_with_windows,
        keep_in_tray_on_close,
        lock_on_minimize_to_tray: lock_min,
    };
    KEEP_IN_TRAY_ON_CLOSE.store(keep_in_tray_on_close, Ordering::Relaxed);
    LOCK_ON_MINIMIZE_TO_TRAY.store(lock_min, Ordering::Relaxed);
    save_persisted_settings(&app, &settings)?;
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
