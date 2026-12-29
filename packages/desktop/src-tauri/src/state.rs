//! What the tray shows, decided from one CLI answer. No Tauri, no I/O: every
//! rule here is a plain function over `agentproto daemon status --json`.

use std::time::Duration;

use serde_json::Value;

/// Oldest `contract` number of `daemon status --json` this icon understands.
pub const MIN_CONTRACT: u64 = 1;

/// How long "starting" is shown after Start or Restart before the real state wins.
pub const STARTING_GRACE: Duration = Duration::from_secs(60);

/// The five states of the icon. Each has its own shape, never only a colour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrayState {
    Running,
    Starting,
    Stopped,
    /// A process exists but `/health` is silent. Not the same as stopped.
    Unresponsive,
    NotInstalled,
}

/// The fields of the status document the icon uses.
#[derive(Clone, Debug, PartialEq)]
pub struct DaemonStatus {
    /// `running | unresponsive | stopped | not-installed`
    pub state: String,
    pub version: Option<String>,
    pub autostart: Option<bool>,
    pub ui_url: Option<String>,
    /// `http://host:port` of the daemon.
    pub url: String,
}

/// One probe of the daemon through the CLI.
#[derive(Clone, Debug, PartialEq)]
pub enum Probe {
    Status(DaemonStatus),
    /// No `cli.json`, or it points at a CLI that is gone.
    NotInstalled,
    /// The CLI answered but not with a document this icon understands.
    CliTooOld,
    /// The CLI could not be run or timed out.
    Failed(String),
}

/// Parse the output of `daemon status --json`. An older CLI has no `--json`
/// and prints text or usage: that is `CliTooOld`, not a crash.
pub fn parse_status(stdout: &str) -> Probe {
    let Ok(doc) = serde_json::from_str::<Value>(stdout.trim()) else {
        return Probe::CliTooOld;
    };
    let contract = doc.get("contract").and_then(Value::as_u64).unwrap_or(0);
    if contract < MIN_CONTRACT {
        return Probe::CliTooOld;
    }
    let text = |key: &str| doc.get(key).and_then(Value::as_str).map(str::to_string);
    let Some(state) = text("state") else {
        return Probe::CliTooOld;
    };
    Probe::Status(DaemonStatus {
        state,
        version: text("version"),
        autostart: doc.get("autostart").and_then(Value::as_bool),
        ui_url: text("uiUrl"),
        url: text("url").unwrap_or_default(),
    })
}

/// Everything the menu needs.
#[derive(Clone, Debug, PartialEq)]
pub struct View {
    pub state: TrayState,
    /// First menu line, also the tooltip. On Linux it is the only place the state is written.
    pub label: String,
    pub can_open: bool,
    pub can_start: bool,
    pub can_restart: bool,
    pub can_stop: bool,
    /// Daemon autostart: `None` when this install has no switch.
    pub autostart: Option<bool>,
    pub ui_url: Option<String>,
    pub daemon_url: String,
    /// "Not installed" shows one entry that opens the install page.
    pub offer_install: bool,
}

fn inert(state: TrayState, label: &str, offer_install: bool) -> View {
    View {
        state,
        label: label.to_string(),
        can_open: false,
        can_start: false,
        can_restart: false,
        can_stop: false,
        autostart: None,
        ui_url: None,
        daemon_url: String::new(),
        offer_install,
    }
}

/// Decide the view. `starting_for` is how long ago the user pressed Start or
/// Restart, if they did.
pub fn view(probe: &Probe, starting_for: Option<Duration>) -> View {
    let starting = starting_for.map_or(false, |d| d < STARTING_GRACE);
    match probe {
        Probe::NotInstalled => inert(TrayState::NotInstalled, "agentproto is not installed", true),
        Probe::CliTooOld => inert(
            TrayState::NotInstalled,
            "agentproto is too old for this icon: update it",
            true,
        ),
        Probe::Failed(_) => inert(TrayState::Unresponsive, "agentproto status is not responding", false),
        Probe::Status(s) => {
            let mut v = inert(TrayState::Stopped, "", false);
            v.autostart = s.autostart;
            v.ui_url = s.ui_url.clone();
            v.daemon_url = s.url.clone();
            match s.state.as_str() {
                "running" => {
                    v.state = TrayState::Running;
                    v.label = match &s.version {
                        Some(ver) => format!("agentproto is running · version {ver}"),
                        None => "agentproto is running".to_string(),
                    };
                    v.can_open = s.ui_url.is_some();
                    v.can_restart = true;
                    v.can_stop = true;
                }
                _ if starting => {
                    v.state = TrayState::Starting;
                    v.label = "agentproto is starting…".to_string();
                }
                "unresponsive" => {
                    v.state = TrayState::Unresponsive;
                    v.label = "agentproto is not responding".to_string();
                    // Never relaunch by itself: the user may restart or stop it.
                    v.can_restart = true;
                    v.can_stop = true;
                }
                "not-installed" => return inert(TrayState::NotInstalled, "agentproto is not installed", true),
                _ => {
                    v.state = TrayState::Stopped;
                    v.label = "agentproto is stopped".to_string();
                    v.can_start = true;
                }
            }
            v
        }
    }
}

/// Text of the confirmation before Stop or Restart, when sessions may be running.
pub fn confirm_text(verb: &str, active_sessions: Option<usize>) -> Option<String> {
    let what = if verb == "restart" { "Restarting" } else { "Stopping" };
    match active_sessions {
        Some(0) => None,
        Some(1) => Some(format!("{what} agentproto ends the 1 session that is running.")),
        Some(n) => Some(format!("{what} agentproto ends the {n} sessions that are running.")),
        None => Some(format!("{what} agentproto may end sessions that are running.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUNNING: &str = r#"{"schema":1,"contract":1,"state":"running","version":"2.3.0","pid":42,"url":"http://127.0.0.1:18790","autostart":true,"uiUrl":"http://127.0.0.1:18790/apps/x/ui/"}"#;

    fn status(state: &str) -> Probe {
        parse_status(&format!(
            r#"{{"contract":1,"state":"{state}","url":"http://127.0.0.1:18790","autostart":false,"uiUrl":null}}"#
        ))
    }

    #[test]
    fn running_offers_open_restart_stop_but_not_start() {
        let v = view(&parse_status(RUNNING), None);
        assert_eq!(v.state, TrayState::Running);
        assert!(v.label.contains("2.3.0"));
        assert!(v.can_open && v.can_restart && v.can_stop && !v.can_start);
        assert_eq!(v.autostart, Some(true));
    }

    #[test]
    fn stopped_offers_only_start() {
        let v = view(&status("stopped"), None);
        assert_eq!(v.state, TrayState::Stopped);
        assert!(v.can_start && !v.can_open && !v.can_restart && !v.can_stop);
    }

    #[test]
    fn unresponsive_is_not_stopped_and_never_offers_start() {
        let v = view(&status("unresponsive"), None);
        assert_eq!(v.state, TrayState::Unresponsive);
        assert!(!v.can_start && v.can_restart && v.can_stop);
        assert_ne!(v.label, view(&status("stopped"), None).label);
    }

    #[test]
    fn not_installed_offers_the_install_page_and_nothing_else() {
        for v in [view(&status("not-installed"), None), view(&Probe::NotInstalled, None)] {
            assert_eq!(v.state, TrayState::NotInstalled);
            assert!(v.offer_install && !v.can_start && !v.can_open && !v.can_restart && !v.can_stop);
        }
    }

    #[test]
    fn starting_shows_for_a_minute_then_the_real_state_wins() {
        let fresh = view(&status("stopped"), Some(Duration::from_secs(5)));
        assert_eq!(fresh.state, TrayState::Starting);
        assert!(!fresh.can_start && !fresh.can_stop);
        assert_eq!(view(&status("stopped"), Some(Duration::from_secs(61))).state, TrayState::Stopped);
        // A daemon that answers is running, whatever the user pressed.
        assert_eq!(view(&parse_status(RUNNING), Some(Duration::from_secs(1))).state, TrayState::Running);
    }

    #[test]
    fn a_cli_that_cannot_answer_is_unresponsive_not_stopped() {
        let v = view(&Probe::Failed("timed out".into()), None);
        assert_eq!(v.state, TrayState::Unresponsive);
        assert!(!v.can_start);
    }

    #[test]
    fn an_old_cli_is_reported_not_guessed() {
        assert_eq!(parse_status("agentproto daemon status\n  plist: installed\n"), Probe::CliTooOld);
        assert_eq!(parse_status(r#"{"state":"running"}"#), Probe::CliTooOld);
        let v = view(&Probe::CliTooOld, None);
        assert!(v.label.contains("update") && v.offer_install);
    }

    #[test]
    fn confirmation_counts_the_sessions() {
        assert_eq!(confirm_text("stop", Some(0)), None);
        assert!(confirm_text("stop", Some(1)).unwrap().contains("1 session that"));
        assert!(confirm_text("restart", Some(3)).unwrap().contains("Restarting") && confirm_text("restart", Some(3)).unwrap().contains("3 sessions"));
        assert!(confirm_text("stop", None).is_some());
    }
}
