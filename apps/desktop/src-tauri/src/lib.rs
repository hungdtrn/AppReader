/// Desktop shell: the UI is the web app (apps/web); this adds native file access
/// and the built-in web search view.
mod web;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // File access. The vault folder chosen in the folder dialog is added
        // to the allowed scope, and persisted-scope remembers it across restarts.
        // tauri.conf.json sets requireLiteralLeadingDot = false so hidden
        // folders inside the vault (.appreader/, .obsidian/) are reachable.
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_persisted_scope::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![web::web_open, web::web_place, web::web_hide, web::web_go, web::web_state])
        .run(tauri::generate_context!())
        .expect("error while running AppReader");
}
