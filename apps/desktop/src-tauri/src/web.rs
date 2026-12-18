//! Built-in web search: a real browser view placed over the side panel, so a
//! search page (Google, DuckDuckGo, SearXNG…) shows beside the book.
//!
//! Websites shown here are remote content: no capability lists remote URLs,
//! so they can't call the app's commands or plugins (the vault stays private).
//! Only http(s) pages load; links that would open a new window open here.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Runtime, Url, WebviewBuilder, WebviewUrl, Window,
};

const WEB: &str = "web";

/// Tauri can't tell whether a webview is shown, so remember it.
static VISIBLE: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Serialize)]
struct PageEvent {
    url: String,
    loading: bool,
}

fn web_url(url: &str) -> Result<Url, String> {
    let parsed = Url::parse(url).map_err(|e| format!("Not a web address: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(format!("Only web pages can open here, not {other}:")),
    }
}

fn place<R: Runtime>(view: &tauri::Webview<R>, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    view.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    view.set_size(LogicalSize::new(width.max(1.0), height.max(1.0))).map_err(|e| e.to_string())
}

/// Shows the browser view at the given place (logical pixels, relative to the
/// window), opening `url` in it. Creates the view the first time.
#[tauri::command]
pub fn web_open<R: Runtime>(app: AppHandle<R>, window: Window<R>, url: String, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let url = web_url(&url)?;
    if let Some(view) = app.get_webview(WEB) {
        view.navigate(url).map_err(|e| e.to_string())?;
        place(&view, x, y, width, height)?;
        view.show().map_err(|e| e.to_string())?;
        VISIBLE.store(true, Ordering::SeqCst);
        return Ok(());
    }
    let for_pages = app.clone();
    let for_windows = app.clone();
    let builder = WebviewBuilder::new(WEB, WebviewUrl::External(url))
        .on_navigation(|url| matches!(url.scheme(), "http" | "https"))
        .on_page_load(move |_view, payload| {
            let _ = for_pages.emit_to(
                "main",
                "web-page",
                PageEvent { url: payload.url().to_string(), loading: matches!(payload.event(), PageLoadEvent::Started) },
            );
        })
        // "Open in a new tab" links open in this view instead.
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https") {
                if let Some(view) = for_windows.get_webview(WEB) {
                    let _ = view.navigate(url);
                }
            }
            NewWindowResponse::Deny
        });
    window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(width.max(1.0), height.max(1.0)))
        .map_err(|e| e.to_string())?;
    VISIBLE.store(true, Ordering::SeqCst);
    Ok(())
}

/// Moves the view, e.g. when the panel or the window is resized.
#[tauri::command]
pub fn web_place<R: Runtime>(app: AppHandle<R>, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    match app.get_webview(WEB) {
        Some(view) => place(&view, x, y, width, height),
        None => Ok(()),
    }
}

#[tauri::command]
pub fn web_hide<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    match app.get_webview(WEB) {
        Some(view) => {
            VISIBLE.store(false, Ordering::SeqCst);
            view.hide().map_err(|e| e.to_string())
        }
        None => Ok(()),
    }
}

/// "back", "forward" or "reload".
#[tauri::command]
pub fn web_go<R: Runtime>(app: AppHandle<R>, action: String) -> Result<(), String> {
    let Some(view) = app.get_webview(WEB) else { return Ok(()) };
    match action.as_str() {
        "back" => view.eval("history.back()"),
        "forward" => view.eval("history.forward()"),
        "reload" => view.reload(),
        _ => return Err(format!("unknown action {action}")),
    }
    .map_err(|e| e.to_string())
}

/// Where the view is now, for the toolbar and tests.
#[derive(Serialize)]
pub struct WebState {
    url: String,
    visible: bool,
    /// Place in logical pixels, relative to the window.
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[tauri::command]
pub fn web_state<R: Runtime>(app: AppHandle<R>) -> Option<WebState> {
    let view = app.get_webview(WEB)?;
    let scale = view.window().scale_factor().unwrap_or(1.0);
    let pos = view.position().ok()?.to_logical::<f64>(scale);
    let size = view.size().ok()?.to_logical::<f64>(scale);
    Some(WebState {
        url: view.url().ok()?.to_string(),
        visible: VISIBLE.load(Ordering::SeqCst),
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}
