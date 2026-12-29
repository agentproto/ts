//! The only way this app touches the daemon: the `agentproto` CLI.
//!
//! The CLI is found through `~/.agentproto/cli.json` (written by `daemon
//! install` and `serve`), never through PATH, which a GUI process does not
//! share with the terminal. The app only calls `daemon status|start|stop|restart`
//! and `daemon autostart`; it never launches the daemon process itself and
//! creates no service, task or unit of its own.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::state::{parse_status, Probe};

/// A `status` that takes longer than this is "not responding", not "stopped".
pub const STATUS_TIMEOUT: Duration = Duration::from_secs(15);
/// `start` and `restart` wait for the daemon's health, which can take a while.
pub const ACTION_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Clone, Debug, PartialEq)]
pub struct CliLocation {
    pub node: PathBuf,
    pub cli: PathBuf,
}

/// `$AGENTPROTO_HOME` when set, else `~/.agentproto`, as the CLI decides it.
pub fn agentproto_home() -> Option<PathBuf> {
    match std::env::var("AGENTPROTO_HOME") {
        Ok(own) if !own.trim().is_empty() => Some(PathBuf::from(own)),
        _ => dirs::home_dir().map(|h| h.join(".agentproto")),
    }
}

/// Read `cli.json` under `home`. `None` when it is missing, malformed, or
/// names a Node or a CLI that no longer exists.
pub fn read_cli_location(home: &Path) -> Option<CliLocation> {
    let raw = std::fs::read_to_string(home.join("cli.json")).ok()?;
    let doc: Value = serde_json::from_str(&raw).ok()?;
    let node = PathBuf::from(doc.get("node")?.as_str()?);
    let cli = PathBuf::from(doc.get("cli")?.as_str()?);
    (node.is_file() && cli.is_file()).then_some(CliLocation { node, cli })
}

pub struct CliOutput {
    pub code: Option<i32>,
    pub stdout: String,
}

/// Run `node <cli> <args…>`, hidden on Windows, killed after `timeout`.
pub fn run_cli(loc: &CliLocation, args: &[&str], timeout: Duration) -> Result<CliOutput, String> {
    let mut cmd = Command::new(&loc.node);
    cmd.arg(&loc.cli).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: no console flashes when the icon calls the CLI.
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("cannot run the CLI: {e}"))?;
    let mut pipe = child.stdout.take().ok_or("no stdout")?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = pipe.read_to_string(&mut text);
        text
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = reader.join().unwrap_or_default();
                return Ok(CliOutput { code: status.code(), stdout });
            }
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("the CLI did not answer within {}s", timeout.as_secs()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// One status probe.
pub fn probe(home: &Path, timeout: Duration) -> Probe {
    let Some(loc) = read_cli_location(home) else {
        return Probe::NotInstalled;
    };
    match run_cli(&loc, &["daemon", "status", "--json"], timeout) {
        Ok(out) => parse_status(&out.stdout),
        Err(e) => Probe::Failed(e),
    }
}

/// `daemon start|stop|restart`, or `daemon autostart on|off`.
pub fn daemon_verb(home: &Path, args: &[&str]) -> Result<(), String> {
    let loc = read_cli_location(home).ok_or("agentproto CLI not found")?;
    let mut full = vec!["daemon"];
    full.extend_from_slice(args);
    let out = run_cli(&loc, &full, ACTION_TIMEOUT)?;
    match out.code {
        Some(0) => Ok(()),
        code => Err(format!("agentproto {} exited with {:?}", full.join(" "), code)),
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use super::*;
    use crate::state::TrayState;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    /// A throwaway `AGENTPROTO_HOME` whose "CLI" is a shell script: the fake CLI.
    struct Fake {
        home: PathBuf,
    }

    impl Fake {
        fn new(name: &str, script: &str) -> Fake {
            let home = std::env::temp_dir().join(format!("agentproto-tray-test-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&home);
            fs::create_dir_all(&home).unwrap();
            let cli = home.join("fake-cli.sh");
            fs::write(&cli, script).unwrap();
            fs::set_permissions(&cli, fs::Permissions::from_mode(0o755)).unwrap();
            let json = serde_json::json!({ "node": "/bin/sh", "cli": cli, "version": "9.9.9", "contract": 1 });
            fs::write(home.join("cli.json"), json.to_string()).unwrap();
            Fake { home }
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.home);
        }
    }

    fn state_of(home: &Path, timeout: Duration) -> TrayState {
        crate::state::view(&probe(home, timeout), None).state
    }

    fn doc(state: &str) -> String {
        format!(
            "echo '{{\"schema\":1,\"contract\":1,\"state\":\"{state}\",\"url\":\"http://127.0.0.1:18790\",\"autostart\":true,\"uiUrl\":null}}'\n"
        )
    }

    #[test]
    fn each_status_document_gives_its_state() {
        for (raw, want) in [
            ("running", TrayState::Running),
            ("stopped", TrayState::Stopped),
            ("unresponsive", TrayState::Unresponsive),
            ("not-installed", TrayState::NotInstalled),
        ] {
            let fake = Fake::new(raw, &doc(raw));
            assert_eq!(state_of(&fake.home, Duration::from_secs(10)), want, "{raw}");
        }
    }

    #[test]
    fn no_cli_json_is_not_installed() {
        let home = std::env::temp_dir().join(format!("agentproto-tray-test-empty-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        assert_eq!(probe(&home, Duration::from_secs(1)), Probe::NotInstalled);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_cli_that_hangs_is_not_responding_never_stopped() {
        let fake = Fake::new("hang", "sleep 30\n");
        let started = Instant::now();
        assert_eq!(state_of(&fake.home, Duration::from_millis(400)), TrayState::Unresponsive);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn an_old_cli_without_json_is_told_to_update() {
        let fake = Fake::new("old", "echo 'agentproto daemon status'; echo '  plist: installed'\n");
        assert_eq!(probe(&fake.home, Duration::from_secs(10)), Probe::CliTooOld);
    }

    #[test]
    fn actions_only_ever_call_daemon_verbs_and_never_serve() {
        let fake = Fake::new("verbs", "echo \"$@\" >> \"$(dirname \"$0\")/calls.log\"\n");
        for verb in [["start"], ["stop"], ["restart"]] {
            daemon_verb(&fake.home, &verb).unwrap();
        }
        daemon_verb(&fake.home, &["autostart", "off"]).unwrap();
        let calls = fs::read_to_string(fake.home.join("calls.log")).unwrap();
        assert_eq!(calls.lines().collect::<Vec<_>>(), [
            "daemon start",
            "daemon stop",
            "daemon restart",
            "daemon autostart off"
        ]);
    }

    #[test]
    fn a_failing_verb_is_an_error() {
        let fake = Fake::new("fail", "exit 3\n");
        assert!(daemon_verb(&fake.home, &["start"]).is_err());
    }

    #[test]
    fn the_sources_never_launch_the_daemon_process() {
        // The CLI verb for a foreground daemon, spelled so this file does not match itself.
        let serve = format!("\"{}\"", ["se", "rve"].concat());
        for (name, src) in [
            ("cli.rs", include_str!("cli.rs")),
            ("lib.rs", include_str!("lib.rs")),
            ("state.rs", include_str!("state.rs")),
        ] {
            assert!(!src.contains(&serve), "{name} must not call the foreground daemon verb");
        }
    }
}
