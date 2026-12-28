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
    /// Nom donne par l'utilisateur (le fichier garde son identifiant `game_<n>` : rien ne devient orphelin).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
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
    #[serde(default)]
    pub inputs: Vec<InputEv>,
    #[serde(default)]
    pub loadout: Loadout,
    /// Points de vie du joueur (fraction 0..1) une fois par seconde : sert a estimer les declenchements d'objets "clutch".
    #[serde(default)]
    pub hp_log: Vec<HpSample>,
    /// Rangs des sorts et hate de competence (parties enregistrees avec cette version ou plus recente ; vide sinon).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skill_log: Vec<SkillSnap>,
}

/// Vue legere d'une partie pour les listes : les gros tableaux (touches, vie, objets) sont ignores a la lecture sans etre alloues.
/// Le detail complet (editeur) vient de `get_game`.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct GameLite {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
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

/// Touche de jeu pressee (Q W E R D F A 1-7, clic droit "RC"), temps = temps video.
/// `x` = circonstances de l'appui (bits, 0 = normal) : voir `INPUT_CTRL` et `INPUT_CHAT`. Absent des anciennes parties.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct InputEv { pub t: f64, pub k: String, #[serde(default, skip_serializing_if = "is_zero")] pub x: u8 }

/// Ctrl enfonce : Ctrl+Q/W/E/R est la montee de niveau d'un sort, pas un lancer.
pub const INPUT_CTRL: u8 = 1;
/// Chat probablement ouvert (Entree) : la lettre est du texte tape, pas un sort.
pub const INPUT_CHAT: u8 = 2;
fn is_zero(x: &u8) -> bool { *x == 0 }

/// Rangs des sorts (0 = pas encore appris) et hate de competence du joueur, releves quand ils changent : permet de savoir
/// si une pression de touche a pu lancer un sort (recharge exacte) au lieu de la compter a tort.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct SkillSnap { pub t: f64, pub q: u8, pub w: u8, pub e: u8, pub r: u8, #[serde(default)] pub haste: f64 }

/// Vie du joueur a un instant donne (temps video).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct HpSample { pub t: f64, pub hp: f64 }

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct ItemSlot { pub slot: u8, pub id: u32 }

/// Objets du joueur a un instant donne (temps video) : permet d'afficher la bonne icone pour les touches 1-7.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ItemSnap { pub t: f64, pub items: Vec<ItemSlot> }

/// Champion, sorts d'invocateur (D / F) et historique des objets : sert aux icones de l'overlay d'actions.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Loadout { pub champion_id: String, pub spell_d: String, pub spell_f: String, pub item_log: Vec<ItemSnap> }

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
