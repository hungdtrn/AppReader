/// App shell: the UI is the web app (apps/web); this adds native file access
/// and, on desktop, the built-in web search view.
#[cfg(desktop)]
mod web;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // File access. The vault folder chosen in the folder dialog is added
        // to the allowed scope, and persisted-scope remembers it across restarts.
        // tauri.conf.json sets requireLiteralLeadingDot = false so hidden
        // folders inside the vault (.appreader/, .obsidian/) are reachable.
        // On phones the vault lives in the app's own storage instead.
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_persisted_scope::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init());
    // A second browser view inside the window needs desktop webviews; on
    // phones, Search internet uses your SearXNG in the panel instead.
    #[cfg(desktop)]
    let builder = builder.invoke_handler(tauri::generate_handler![web::web_open, web::web_place, web::web_hide, web::web_go, web::web_state]);
    builder.run(tauri::generate_context!()).expect("error while running AppReader");
}
