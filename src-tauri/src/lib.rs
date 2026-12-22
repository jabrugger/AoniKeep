mod desktop_resident;
mod google_oauth;
mod local_backup;
mod updater;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| desktop_resident::setup_desktop_resident(app))
        .on_window_event(|window, event| desktop_resident::handle_window_event(window, event))
        .invoke_handler(tauri::generate_handler![
            updater::check_for_update,
            updater::download_and_install_update,
            google_oauth::google_oauth_connect,
            google_oauth::google_oauth_refresh,
            google_oauth::google_oauth_has_session,
            google_oauth::google_oauth_move_session,
            google_oauth::google_oauth_disconnect,
            desktop_resident::get_desktop_resident_settings,
            desktop_resident::set_desktop_resident_settings,
            desktop_resident::show_main_window,
            desktop_resident::send_native_notification,
            local_backup::pick_local_backup_folder,
            local_backup::write_local_backup,
            local_backup::list_local_backups,
            local_backup::open_local_backup_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AoniKeep");
}
