/// Desktop shell: the UI is the web app (apps/web); this adds native file access.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // File access. The vault folder chosen in the folder dialog is added
        // to the allowed scope, and persisted-scope remembers it across restarts.
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_persisted_scope::init())
        .plugin(tauri_plugin_dialog::init())
        .run(tauri::generate_context!())
        .expect("error while running AppReader");
}
