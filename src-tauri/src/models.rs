use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum EventKind { Kill, Death, Assist, Dragon, Baron, Herald, Turret, Inhibitor, Multikill }

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct GameEvent {
    pub kind: EventKind,
    pub game_time: f64,
    pub video_time: f64,
    pub mine: bool,
    pub detail: Option<String>,
    #[serde(default)]
    pub killer: Option<String>,
    #[serde(default)]
    pub victim: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct PlayerInfo { pub name: String, pub champion: String, pub team: String }

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct GameMeta {
    pub id: String,
    pub video: String,
    pub started_at: u64,
    pub duration: f64,
    pub champion: String,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
    pub result: Option<String>,
    pub events: Vec<GameEvent>,
    #[serde(default)]
    pub players: Vec<PlayerInfo>,
    #[serde(default)]
    pub my_team: Option<String>,
}

#[derive(Serialize)]
pub struct ClipInfo { pub path: String, pub name: String, pub created: u64, pub size: u64, pub short: bool }

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum AudioMode { #[default] Game, Global }

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ColorMode { #[default] Exact, Fast }

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum CaptureMode { #[default] Window, Screen }

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Settings { pub audio: AudioMode, pub colors: ColorMode, pub capture: CaptureMode }

impl Settings {
    pub fn snapshot(l: &std::sync::RwLock<Settings>) -> Settings { l.read().map(|g| g.clone()).unwrap_or_default() }
}
