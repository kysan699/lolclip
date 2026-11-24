use std::ffi::OsStr;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};

/// Surveillance passive : on ne rafraichit que la liste des processus.
pub struct Watcher(System);

impl Watcher {
    pub fn new() -> Self { Self(System::new()) }

    pub fn lol_running(&mut self) -> bool {
        self.0.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        self.0.processes_by_exact_name(OsStr::new("League of Legends.exe")).next().is_some()
    }

    /// PID du jeu (pour isoler son audio).
    pub fn lol_pid(&mut self) -> Option<u32> {
        self.0.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        self.0.processes_by_exact_name(OsStr::new("League of Legends.exe")).next().map(|p| p.pid().as_u32())
    }
}
