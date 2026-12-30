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
    /// Lettres du clavier au moment de l'enregistrement (absent : partie d'avant la lecture par position).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<std::collections::BTreeMap<String, String>>,
    #[serde(default)]
    pub loadout: Loadout,
    /// Points de vie du joueur (fraction 0..1) une fois par seconde : sert a estimer les declenchements d'objets "clutch".
    #[serde(default)]
    pub hp_log: Vec<HpSample>,
    /// Rangs des sorts et hate de competence (parties enregistrees avec cette version ou plus recente ; vide sinon).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skill_log: Vec<SkillSnap>,
    /// Marquee par l'utilisateur : jamais supprimee par la limite d'espace.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub favorite: bool,
    /// Fiche reconstituee apres un arret brutal (ni score ni moments forts).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recovered: bool,
    /// Video deposee dans le dossier des replays (ni score ni moments forts).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub imported: bool,
    /// Clip du mode « Moments seulement » : ce qui l'a declenche et l'issue de la partie.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight: Option<Highlight>,
    /// Images par seconde de la video (absent : 60, anciennes parties).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fps: Option<u32>,
}

/// `tags` : temps dans le clip (s).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Highlight { pub tags: Vec<crate::highlight::Tag>, #[serde(default)] pub result: Option<String>, #[serde(default)] pub len: f64 }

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
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub recovered: bool,
    #[serde(default)]
    pub imported: bool,
    #[serde(default)]
    pub fps: Option<u32>,
    /// Taille de la video sur le disque (0 = fichier introuvable) : mesuree a chaque liste, jamais lue dans la fiche.
    #[serde(skip_deserializing)]
    pub size: u64,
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
fn is_zero_f(x: &f64) -> bool { *x == 0.0 }

/// Rangs des sorts (0 = pas encore appris) et hate de competence du joueur, releves quand ils changent : permet de savoir
/// si une pression de touche a pu lancer un sort (recharge exacte) au lieu de la compter a tort.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct SkillSnap { pub t: f64, pub q: u8, pub w: u8, pub e: u8, pub r: u8, #[serde(default)] pub haste: f64,
    /// Vitesse d'attaque (attaques par seconde), 0 = inconnue (anciennes parties) : une seule auto-attaque affichee par attaque possible.
    #[serde(default, skip_serializing_if = "is_zero_f")] pub aspd: f64 }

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
pub struct ClipInfo { pub path: String, pub name: String, pub created: u64, pub size: u64, pub short: bool, #[serde(skip_serializing_if = "Option::is_none")] pub highlight: Option<Highlight> }

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum AudioMode { #[default] Game, Global }

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum ColorMode { #[default] Exact, Fast }

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum CaptureMode { #[default] Window, Screen }

/// Qualite d'enregistrement : « High » = reglage historique (60 i/s, 12 Mb/s).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Quality { #[default] High, Standard, Light }

impl Quality {
    /// (images par seconde, debit video en kb/s)
    pub fn video(self) -> (u32, u32) {
        match self { Quality::High => (60, 12_000), Quality::Standard => (60, 8_000), Quality::Light => (30, 5_000) }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct Settings {
    pub audio: AudioMode, pub colors: ColorMode, pub capture: CaptureMode, pub quality: Quality,
    /// Enregistrement automatique (memorise d'un lancement a l'autre).
    pub auto: bool,
    /// Espace maximal occupe par les parties, en Go (0 = illimite).
    pub cap_gb: u32,
    /// Touche d'attaque-deplacement en jeu (vide = automatique : C sur un clavier AZERTY, A sinon).
    pub attack_key: String,
    /// Applications ajoutees au son du jeu dans les parties enregistrees (ex. Mecha Key). Vide : jeu seul, comme avant.
    pub extra_audio: Vec<ExtraAudio>,
    /// N'enregistrer que les moments choisis au lieu de la partie entiere.
    pub highlight: crate::highlight::HlSettings,
}
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ExtraAudio { pub exe: String, #[serde(default = "full")] pub gain: u16 }
fn full() -> u16 { 100 }
impl Default for Settings {
    fn default() -> Self {
        Self { audio: Default::default(), colors: Default::default(), capture: Default::default(), quality: Default::default(), auto: true, cap_gb: 0, attack_key: String::new(), extra_audio: Vec::new(), highlight: Default::default() }
    }
}

impl Settings {
    /// Applications en plus : noms valides, sans doublon, 4 au maximum, volume de 0 a 200 %.
    pub fn sanitize(mut self) -> Self {
        let mut out: Vec<ExtraAudio> = Vec::new();
        for x in std::mem::take(&mut self.extra_audio) {
            let exe = x.exe.trim().to_string();
            if out.len() < 4 && crate::recorder::sources::valid_exe(&exe) && !out.iter().any(|o| o.exe.eq_ignore_ascii_case(&exe)) { out.push(ExtraAudio { exe, gain: x.gain.min(200) }); }
        }
        self.extra_audio = out;
        self.highlight = self.highlight.sanitize();
        self
    }
    pub fn snapshot(l: &std::sync::RwLock<Settings>) -> Settings { l.read().map(|g| g.clone()).unwrap_or_default() }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn anciens_fichiers_lisibles() {
        let s: Settings = serde_json::from_str(r#"{"audio":"global","colors":"fast","capture":"screen"}"#).unwrap();
        assert_eq!((s.audio, s.quality, s.auto, s.cap_gb), (AudioMode::Global, Quality::High, true, 0));
        let g: GameMeta = serde_json::from_str(r#"{"id":"game_1","video":"v","started_at":1,"duration":2.0,"champion":"Ahri","kills":0,"deaths":0,"assists":0,"result":null,"events":[]}"#).unwrap();
        assert!(!g.favorite && !g.recovered && g.fps.is_none());
        // les champs neutres ne sont pas ecrits : fiches inchangees pour les parties ordinaires
        let out = serde_json::to_string(&g).unwrap();
        assert!(!out.contains("favorite") && !out.contains("recovered") && !out.contains("fps"));
        let l: GameLite = serde_json::from_str(&out).unwrap();
        assert_eq!((l.favorite, l.size), (false, 0));
    }
    #[test]
    fn applications_en_plus_du_jeu() {
        let s: Settings = serde_json::from_str(r#"{"extra_audio":[{"exe":" MechaKeys.exe "},{"exe":"mechakeys.EXE","gain":50},{"exe":"C:\\x.exe"},{"exe":"b.exe","gain":900}]}"#).unwrap();
        assert_eq!(s.sanitize().extra_audio, [ExtraAudio { exe: "MechaKeys.exe".into(), gain: 100 }, ExtraAudio { exe: "b.exe".into(), gain: 200 }]);
        assert!(serde_json::from_str::<Settings>("{}").unwrap().extra_audio.is_empty());
    }
    #[test]
    fn qualites() {
        assert_eq!(Quality::High.video(), (60, 12_000));
        assert_eq!(Quality::Light.video(), (30, 5_000));
        assert_eq!(serde_json::to_string(&Quality::Standard).unwrap(), "\"standard\"");
    }
}
