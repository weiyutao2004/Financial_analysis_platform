#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{Url, WebviewUrl, WebviewWindowBuilder};

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let server = std::env::var("BOND_SERVER")
                .unwrap_or_else(|_| "http://127.0.0.1:8765".into());
            let url: Url = server.parse()?;
            let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
            if !(url.scheme() == "https" || (local && url.scheme() == "http")) {
                return Err("Use HTTPS for remote servers".into());
            }
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("衡川研究 · 多市场终端")
                .inner_size(1440.0, 960.0)
                .min_inner_size(860.0, 600.0)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Failed to launch the desktop terminal");
}
