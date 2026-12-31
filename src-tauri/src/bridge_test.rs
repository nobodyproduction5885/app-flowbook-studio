use super::{desktop_builder, NativeDurableCatalogState};
use std::sync::{Arc, Mutex};
use std::{env, fs, path::PathBuf, thread, time::Duration};
use tauri::{webview::PageLoadEvent, Manager, WebviewWindowBuilder};

#[test]
#[ignore = "run explicitly through qualify-native.py --webview2"]
fn webview2_round_trip() {
    let root = PathBuf::from(env::var_os("FLOWBOOK_BRIDGE_ROOT").expect("private run directory"));
    assert!(root.is_absolute());
    fs::create_dir(&root).expect("refuse to reuse a prior run");
    let profile = root.join("profile");
    assert_eq!(
        env::var_os("WEBVIEW2_USER_DATA_FOLDER").as_deref(),
        Some(profile.as_os_str())
    );
    fs::create_dir(&profile).unwrap();
    let catalog = NativeDurableCatalogState::disposable(root.join("catalog"));

    // Keep the production command handlers and embedded frontend, but never
    // construct the configured default window or open the normal profile.
    let mut context = tauri::generate_context!();
    let config = context.config_mut();
    config.identifier = format!("local.flowbook.bridge.p{}", std::process::id());
    config.build.dev_url = None;
    assert_eq!(config.app.windows.len(), 1);
    let window = config.app.windows.remove(0);
    let result = Arc::new(Mutex::new(None));
    let observed = result.clone();
    let app = desktop_builder(catalog)
        .any_thread()
        .setup(move |app| {
            WebviewWindowBuilder::from_config(app, &window)?
                .data_directory(profile)
                .visible(false)
                .on_document_title_changed(move |view, title| {
                    if let Some(value) = title.strip_prefix("flowbook-bridge:") {
                        let mut slot = observed.lock().unwrap();
                        if slot.is_none() {
                            *slot = Some(value.to_owned());
                            view.app_handle().exit(0);
                        }
                    }
                })
                .on_page_load(|view, event| {
                    if event.event() == PageLoadEvent::Finished {
                        if event.url().host_str() != Some("tauri.localhost")
                            || view
                                .eval(include_str!("../../scripts/check-bridge.js"))
                                .is_err()
                        {
                            view.app_handle().exit(2);
                        }
                    }
                })
                .build()?;
            let handle = app.handle().clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(60));
                handle.exit(3);
            });
            Ok(())
        })
        .build(context)
        .expect("create isolated WebView2");
    assert_eq!(app.run_return(|_, _| {}), 0);
    let status = result.lock().unwrap();
    let Some(version) = status.as_deref().and_then(|s| s.strip_prefix("pass-")) else {
        panic!("WebView2 bridge did not complete all checks");
    };
    assert!(!version.is_empty() && version.bytes().all(|b| b.is_ascii_digit() || b == b'.'));
    assert!(root.join("profile").read_dir().unwrap().next().is_some());
    println!("FLOWBOOK_WEBVIEW2_PASS {version}");
}
