mod google_oauth;
mod updater;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            updater::check_for_update,
            updater::download_and_install_update,
            google_oauth::google_oauth_connect,
            google_oauth::google_oauth_refresh,
            google_oauth::google_oauth_has_session,
            google_oauth::google_oauth_move_session,
            google_oauth::google_oauth_disconnect,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AoniKeep");
}
