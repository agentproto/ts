//! agentproto tray: a small icon that shows whether the daemon runs and gives
//! it orders through the CLI (`cli.rs`). No window. Nothing here launches the
//! daemon, installs a service, or reads a path from `/health`.

mod cli;
mod icon;
mod state;

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuBuilder, MenuItem};
use tauri::{AppHandle, Manager, RunEvent, Wry};
#[cfg(not(windows))]
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

use state::{TrayState, View};

// The Linux launcher appends the desktop entry extension.
#[cfg(target_os = "linux")]
const LOGIN_ENTRY: &str = "sh.agentproto";
#[cfg(not(target_os = "linux"))]
const LOGIN_ENTRY: &str = "sh.agentproto.desktop";
const TRAY_ID: &str = "agentproto";
/// How often the icon looks at the daemon. It only looks.
const POLL: Duration = Duration::from_secs(5);
/// Where "not installed" sends the user. Provisional: the repository readme.
const INSTALL_URL: &str = "https://github.com/agentproto/ts#readme";

/// Shared between the poll loop and the menu actions.
struct Shared {
    /// When the user last pressed Start or Restart.
    starting_since: Mutex<Option<Instant>>,
    last: Mutex<Option<(View, bool)>>,
}

fn home() -> Option<PathBuf> {
    cli::agentproto_home()
}

fn current_view(app: &AppHandle) -> View {
    let shared = app.state::<Shared>();
    let since = *shared.starting_since.lock().unwrap();
    let probe = match home() {
        Some(h) => cli::probe(&h, cli::STATUS_TIMEOUT),
        None => state::Probe::NotInstalled,
    };
    let v = state::view(&probe, since.map(|t| t.elapsed()));
    if v.state == TrayState::Running {
        *shared.starting_since.lock().unwrap() = None;
    }
    v
}

fn build_menu(app: &AppHandle, v: &View, login_on: bool) -> tauri::Result<Menu<Wry>> {
    let status = MenuItem::with_id(app, "status", &v.label, false, None::<&str>)?;
    let mut b = MenuBuilder::new(app).item(&status);
    if v.offer_install {
        let install = MenuItem::with_id(app, "install", "Install agentproto…", true, None::<&str>)?;
        b = b.item(&install);
    } else {
        let open = MenuItem::with_id(app, "open", "Open the interface", v.can_open, None::<&str>)?;
        let start = MenuItem::with_id(app, "start", "Start", v.can_start, None::<&str>)?;
        let restart = MenuItem::with_id(app, "restart", "Restart", v.can_restart, None::<&str>)?;
        let stop = MenuItem::with_id(app, "stop", "Stop", v.can_stop, None::<&str>)?;
        // One box for both logon entries: the daemon's (through the CLI) and this icon's.
        let login = CheckMenuItem::with_id(app, "login", "Start at login", true, login_on, None::<&str>)?;
        b = b.item(&open).separator().item(&start).item(&restart).item(&stop).separator().item(&login);
    }
    let quit = MenuItem::with_id(app, "quit", "Quit the icon (agentproto keeps running)", true, None::<&str>)?;
    b.separator().item(&quit).build()
}

#[cfg(windows)]
fn windows_login_entry() -> std::io::Result<auto_launch::AutoLaunch> {
    Ok(auto_launch::AutoLaunch::new(
        LOGIN_ENTRY,
        &std::env::current_exe()?.to_string_lossy(),
        auto_launch::WindowsEnableMode::CurrentUser,
        &[] as &[&str],
    ))
}

fn icon_login_enabled(_app: &AppHandle) -> bool {
    #[cfg(windows)]
    return windows_login_entry().is_ok_and(|entry| entry.is_enabled().unwrap_or(false));
    #[cfg(not(windows))]
    _app.autolaunch().is_enabled().unwrap_or(false)
}

fn set_icon_login(_app: &AppHandle, enabled: bool) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(windows)]
    let entry = windows_login_entry()?;
    #[cfg(not(windows))]
    let entry = _app.autolaunch();
    if enabled {
        entry.enable()?;
    } else {
        entry.disable()?;
    }
    Ok(())
}

fn login_on(app: &AppHandle, v: &View) -> bool {
    // `None`: this install has no daemon switch, so the box is the icon's alone.
    v.autostart.unwrap_or(true) && icon_login_enabled(app)
}

/// Probe, then redraw the icon and menu if anything changed.
fn refresh(app: &AppHandle) {
    let v = current_view(app);
    let login = login_on(app, &v);
    {
        let shared = app.state::<Shared>();
        let mut last = shared.last.lock().unwrap();
        if last.as_ref() == Some(&(v.clone(), login)) {
            return;
        }
        *last = Some((v.clone(), login));
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(tray) = handle.tray_by_id(TRAY_ID) else { return };
        let template = cfg!(target_os = "macos");
        let rgba = icon::render(v.state, template);
        let _ = tray.set_icon(Some(Image::new_owned(rgba, icon::SIZE, icon::SIZE)));
        let _ = tray.set_icon_as_template(template);
        let _ = tray.set_tooltip(Some(&v.label));
        if let Ok(menu) = build_menu(&handle, &v, login) {
            let _ = tray.set_menu(Some(menu));
        }
    });
}

fn open_url(app: &AppHandle, url: &str) {
    let _ = app.opener().open_url(url, None::<&str>);
}

fn ask(app: &AppHandle, text: &str, yes: &str) -> bool {
    app.dialog()
        .message(text)
        .title("agentproto")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(yes.to_string(), "Cancel".to_string()))
        .blocking_show()
}

/// Sessions the daemon is running right now, through its own `/sessions`
/// route (loopback). `None` when it cannot be asked.
fn active_sessions(daemon_url: &str) -> Option<usize> {
    let port = daemon_url.rsplit(':').next()?.trim_end_matches('/').to_string();
    let token = cli::agentproto_home()
        .and_then(|h| std::fs::read_to_string(h.join("daemons").join(format!("{port}.json"))).ok())
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|j| j.get("token").and_then(|t| t.as_str()).map(str::to_string));
    tauri::async_runtime::block_on(async {
        let client = reqwest::Client::builder().timeout(Duration::from_secs(5)).build().ok()?;
        let mut req = client.get(format!("{}/sessions", daemon_url.trim_end_matches('/')));
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        let body: serde_json::Value = req.send().await.ok()?.json().await.ok()?;
        let list = body.get("sessions")?.as_array()?;
        Some(
            list.iter()
                .filter(|s| matches!(s.get("status").and_then(|v| v.as_str()), Some("running") | Some("starting")))
                .count(),
        )
    })
}

/// Stop and Restart ask first when sessions are running.
fn confirmed(app: &AppHandle, verb: &str, v: &View) -> bool {
    let sessions = active_sessions(&v.daemon_url);
    match state::confirm_text(verb, sessions) {
        None => true,
        Some(text) => ask(app, &text, if verb == "restart" { "Restart" } else { "Stop" }),
    }
}

fn run_verb(app: &AppHandle, args: &[&str]) {
    if let Some(h) = home() {
        if let Err(e) = cli::daemon_verb(&h, args) {
            app.dialog()
                .message(format!("agentproto {}: {e}", args.join(" ")))
                .title("agentproto")
                .kind(MessageDialogKind::Error)
                .blocking_show();
        }
    }
}

fn on_menu(app: &AppHandle, id: &str) {
    let app = app.clone();
    let id = id.to_string();
    // Menu callbacks run on the UI thread; the CLI and the dialogs must not.
    std::thread::spawn(move || {
        let shared = app.state::<Shared>();
        let v = current_view(&app);
        match id.as_str() {
            "quit" => app.exit(0),
            "install" => open_url(&app, INSTALL_URL),
            "open" => {
                if let Some(url) = &v.ui_url {
                    open_url(&app, url);
                }
            }
            "start" => {
                *shared.starting_since.lock().unwrap() = Some(Instant::now());
                refresh(&app);
                run_verb(&app, &["start"]);
            }
            "restart" => {
                if confirmed(&app, "restart", &v) {
                    *shared.starting_since.lock().unwrap() = Some(Instant::now());
                    refresh(&app);
                    run_verb(&app, &["restart"]);
                }
            }
            "stop" => {
                if confirmed(&app, "stop", &v) {
                    *shared.starting_since.lock().unwrap() = None;
                    run_verb(&app, &["stop"]);
                }
            }
            "login" => {
                let on = !login_on(&app, &v);
                if v.autostart.is_some() {
                    run_verb(&app, &["autostart", if on { "on" } else { "off" }]);
                }
                let _ = set_icon_login(&app, on);
            }
            _ => {}
        }
        refresh(&app);
    });
}

/// Linux: GNOME shows no tray icon without the AppIndicator extension. Ask
/// the session bus whether anything hosts status icons.
#[cfg(target_os = "linux")]
fn tray_host_present() -> bool {
    let out = std::process::Command::new("dbus-send")
        .args([
            "--session",
            "--dest=org.freedesktop.DBus",
            "--print-reply",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus.NameHasOwner",
            "string:org.kde.StatusNotifierWatcher",
        ])
        .output();
    match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).contains("boolean true"),
        // No `dbus-send`, or no session bus to ask: do not guess the icon is lost.
        _ => true,
    }
}

#[cfg(not(target_os = "linux"))]
fn tray_host_present() -> bool {
    true
}

/// No icon can be shown: say so once, open the interface, and leave.
fn no_tray_fallback(app: &AppHandle) {
    let v = current_view(app);
    let text = "This desktop shows no tray icons (on GNOME, install the AppIndicator extension). \
                agentproto itself is not affected.";
    app.dialog().message(text).title("agentproto").kind(MessageDialogKind::Info).blocking_show();
    match &v.ui_url {
        Some(url) => open_url(app, url),
        None => open_url(app, INSTALL_URL),
    }
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // First, so a second launch exits before it builds a second icon.
        .plugin(tauri_plugin_single_instance::init(|_app, _args, _cwd| {}))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());
    #[cfg(not(windows))]
    let builder = builder.plugin(tauri_plugin_autostart::Builder::new().app_name(LOGIN_ENTRY).build());

    builder
        .manage(Shared { starting_since: Mutex::new(None), last: Mutex::new(None) })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // Exercise the installed executable's login registration without a tray host.
            if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--enable-tray-login")) {
                set_icon_login(app.handle(), true)?;
                std::process::exit(0);
            }

            let handle = app.handle().clone();
            if !tray_host_present() {
                std::thread::spawn(move || no_tray_fallback(&handle));
                return Ok(());
            }
            let v = state::view(&state::Probe::NotInstalled, None);
            let menu = build_menu(&handle, &v, false)?;
            let template = cfg!(target_os = "macos");
            let rgba = icon::render(v.state, template);
            tauri::tray::TrayIconBuilder::with_id(TRAY_ID)
                .icon(Image::new_owned(rgba, icon::SIZE, icon::SIZE))
                .icon_as_template(template)
                .tooltip("agentproto")
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
                .build(app)?;

            std::thread::spawn(move || loop {
                refresh(&handle);
                std::thread::sleep(POLL);
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the tray app")
        .run(|_app, event| {
            // No window: the process must outlive the (never opened) last one.
            if let RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() {
                    api.prevent_exit();
                }
            }
        });
}
