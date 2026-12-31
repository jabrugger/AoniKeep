mod desktop_resident;
mod google_oauth;
mod local_backup;
mod sync_adapters;
mod updater;
mod vault_keyring;

/// Abre el sitio de ideaworks (enlace del «Acerca de») en el navegador del sistema.
/// La URL es fija: el WebView no puede pedir que se abra ninguna otra.
#[tauri::command]
fn open_ideaworks_site() -> Result<(), String> {
    open::that("https://ideaworks.com.ar/software/aonikeep/").map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| desktop_resident::setup_desktop_resident(app))
        .on_window_event(|window, event| desktop_resident::handle_window_event(window, event))
        .invoke_handler(tauri::generate_handler![
            open_ideaworks_site,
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
            sync_adapters::pick_sync_folder,
            sync_adapters::local_sync_list,
            sync_adapters::local_sync_get_text,
            sync_adapters::local_sync_put_text,
            sync_adapters::local_sync_delete,
            sync_adapters::webdav_save_credentials,
            sync_adapters::webdav_has_credentials,
            sync_adapters::webdav_clear_credentials,
            sync_adapters::webdav_move_credentials,
            sync_adapters::webdav_test_connection,
            sync_adapters::webdav_list,
            sync_adapters::webdav_get_text,
            sync_adapters::webdav_put_text,
            sync_adapters::webdav_delete,
            vault_keyring::vault_keyring_save,
            vault_keyring::vault_keyring_load,
            vault_keyring::vault_keyring_has,
            vault_keyring::vault_keyring_delete,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AoniKeep");
}
