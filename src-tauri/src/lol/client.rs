use anyhow::{anyhow, Result};
use reqwest::Client;
use serde_json::Value;
use crate::models::{ItemSlot, PlayerInfo};
use std::time::Duration;

const BASE: &str = "https://127.0.0.1:2999/liveclientdata";

#[derive(Clone)]
pub struct LiveClient { http: Client }

pub struct MeInfo { pub champion_id: String, pub spell_d: String, pub spell_f: String, pub items: Vec<ItemSlot> }

#[derive(Default, Clone, Debug)]
pub struct Snapshot { pub champion: String, pub kills: u32, pub deaths: u32, pub assists: u32 }

impl LiveClient {
    pub fn new() -> Result<Self> {
        let http = Client::builder()
            // Certificat auto-signe par Riot : accepte uniquement car l'hote est 127.0.0.1 en dur.
            .danger_accept_invalid_certs(true)
            .no_proxy()
            .timeout(Duration::from_millis(1500))
            .pool_idle_timeout(Duration::from_secs(5))
            .build()?;
        Ok(Self { http })
    }

    async fn get(&self, path: &str) -> Result<Value> {
        let r = self.http.get(format!("{BASE}/{path}")).send().await?.error_for_status()?;
        Ok(r.json().await?)
    }

    pub async fn game_time(&self) -> Result<f64> {
        let v = self.get("gamestats").await?;
        v["gameTime"].as_f64().ok_or_else(|| anyhow!("gameTime absent"))
    }

    pub async fn events(&self) -> Result<Vec<Value>> {
        let v = self.get("eventdata").await?;
        Ok(v["Events"].as_array().cloned().unwrap_or_default())
    }

    pub async fn active_player(&self) -> Result<String> {
        let v = self.get("activeplayername").await?;
        v.as_str().map(str::to_owned).ok_or_else(|| anyhow!("joueur actif introuvable"))
    }

    /// Tous les joueurs de la partie : pseudo -> champion + equipe (pour afficher des noms de champions).
    pub async fn roster(&self) -> Result<Vec<PlayerInfo>> {
        let v = self.get("playerlist").await?;
        Ok(v.as_array().map(|a| a.iter().map(|p| PlayerInfo {
            name: ["riotIdGameName", "riotId", "summonerName"].iter()
                .find_map(|k| p[*k].as_str().filter(|s| !s.is_empty())).unwrap_or("").to_string(),
            champion: p["championName"].as_str().unwrap_or("?").to_string(),
            team: p["team"].as_str().unwrap_or("").to_string(),
        }).collect()).unwrap_or_default())
    }

    /// Champion, sorts d'invocateur et objets du joueur actif (icones de l'overlay d'actions).
    pub async fn me_info(&self, me: &str) -> Result<MeInfo> {
        let v = self.get("playerlist").await?;
        let p = v.as_array()
            .and_then(|a| a.iter().find(|p| {
                ["riotId", "summonerName", "riotIdGameName"].iter()
                    .any(|k| p[*k].as_str().is_some_and(|n| same_player(n, me)))
            }))
            .ok_or_else(|| anyhow!("joueur absent de playerlist"))?;
        // "GeneratedTip_SummonerSpell_SummonerFlash_DisplayName" -> "SummonerFlash"
        let spell = |k: &str| p["summonerSpells"][k]["rawDisplayName"].as_str()
            .and_then(|s| s.strip_prefix("GeneratedTip_SummonerSpell_"))
            .and_then(|s| s.strip_suffix("_DisplayName")).unwrap_or("").to_string();
        let mut items: Vec<ItemSlot> = p["items"].as_array().map(|a| a.iter().map(|i| ItemSlot {
            slot: i["slot"].as_u64().unwrap_or(0) as u8,
            id: i["itemID"].as_u64().unwrap_or(0) as u32,
        }).collect()).unwrap_or_default();
        items.sort_by_key(|i| i.slot);
        Ok(MeInfo {
            // "game_character_displayname_Ahri" -> "Ahri"
            champion_id: p["rawChampionName"].as_str().and_then(|s| s.rsplit('_').next()).unwrap_or("").to_string(),
            spell_d: spell("summonerSpellOne"), spell_f: spell("summonerSpellTwo"), items,
        })
    }

    /// Vie (fraction 0..1) et, si l'API les donne, rangs des sorts Q W E R + hate de competence du joueur actif (un seul appel).
    pub async fn vitals(&self) -> Result<Vitals> {
        let v = self.get("activeplayer").await?;
        parse_vitals(&v)
    }

    pub async fn snapshot(&self, me: &str) -> Result<Snapshot> {
        let v = self.get("playerlist").await?;
        let p = v.as_array()
            .and_then(|a| a.iter().find(|p| {
                ["riotId", "summonerName", "riotIdGameName"].iter()
                    .any(|k| p[*k].as_str().is_some_and(|n| same_player(n, me)))
            }))
            .ok_or_else(|| anyhow!("joueur absent de playerlist"))?;
        let s = &p["scores"];
        let n = |k: &str| s[k].as_u64().unwrap_or(0) as u32;
        Ok(Snapshot {
            champion: p["championName"].as_str().unwrap_or("?").into(),
            kills: n("kills"), deaths: n("deaths"), assists: n("assists"),
        })
    }
}

/// Etat du joueur actif : vie en fraction, et `skills` = ([Q, W, E, R] rangs, hate de competence ou -1 si absente) quand l'API les fournit.
#[derive(Debug, Clone, PartialEq)]
pub struct Vitals { pub hp: f64, pub skills: Option<([u8; 4], f64)>, /** Attaques par seconde, 0 = inconnue. */ pub aspd: f64 }

/// Lit la reponse de `/activeplayer` : `championStats.currentHealth / maxHealth`, `abilities.<Q|W|E|R>.abilityLevel`, `championStats.abilityHaste`.
pub fn parse_vitals(v: &Value) -> Result<Vitals> {
    let s = &v["championStats"];
    let hp = match (s["currentHealth"].as_f64(), s["maxHealth"].as_f64()) {
        (Some(c), Some(m)) if m > 0.0 => (c / m).clamp(0.0, 1.0),
        _ => return Err(anyhow!("vie indisponible")),
    };
    let lv: Vec<Option<u64>> = ["Q", "W", "E", "R"].iter().map(|k| v["abilities"][*k]["abilityLevel"].as_u64()).collect();
    let skills = if lv.iter().any(|x| x.is_some()) {
        let n = |i: usize| lv[i].unwrap_or(0).min(9) as u8;
        // -1 = hate non fournie par le jeu (l'editeur reste alors prudent)
        let haste = s["abilityHaste"].as_f64().filter(|h| h.is_finite()).map_or(-1.0, |h| h.clamp(0.0, 1000.0));
        Some(([n(0), n(1), n(2), n(3)], haste))
    } else { None };
    let aspd = s["attackSpeed"].as_f64().filter(|a| a.is_finite()).map_or(0.0, |a| a.clamp(0.0, 10.0));
    Ok(Vitals { hp, skills, aspd })
}

pub fn same_player(a: &str, b: &str) -> bool { norm(a) == norm(b) }
fn norm(s: &str) -> String { s.split('#').next().unwrap_or(s).trim().to_lowercase() }

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lit_vie_rangs_et_hate() {
        let v = json!({"championStats":{"currentHealth":300.0,"maxHealth":600.0,"abilityHaste":25.5,"attackSpeed":1.25},
            "abilities":{"Q":{"abilityLevel":3},"W":{"abilityLevel":1},"E":{"abilityLevel":2},"R":{"abilityLevel":0},"Passive":{}}});
        let r = parse_vitals(&v).unwrap();
        assert!((r.hp - 0.5).abs() < 1e-9);
        assert_eq!(r.skills, Some(([3, 1, 2, 0], 25.5)));
        assert_eq!(r.aspd, 1.25);
    }
    #[test]
    fn rangs_absents_ne_bloquent_pas_la_vie() {
        let v = json!({"championStats":{"currentHealth":10.0,"maxHealth":10.0}});
        let r = parse_vitals(&v).unwrap();
        assert_eq!((r.hp, r.skills, r.aspd), (1.0, None, 0.0));
        assert!(parse_vitals(&json!({"championStats":{"currentHealth":1.0,"maxHealth":0.0}})).is_err());
        assert!(parse_vitals(&json!({})).is_err());
    }
    #[test]
    fn valeurs_aberrantes_bornees() {
        let v = json!({"championStats":{"currentHealth":50.0,"maxHealth":10.0,"abilityHaste":-5.0},"abilities":{"E":{"abilityLevel":99}}});
        let r = parse_vitals(&v).unwrap();
        assert_eq!(r.hp, 1.0);
        assert_eq!(r.skills, Some(([0, 0, 9, 0], 0.0)));
        // hate absente : -1 (inconnue), pas 0
        let v = json!({"championStats":{"currentHealth":5.0,"maxHealth":10.0},"abilities":{"Q":{"abilityLevel":1}}});
        assert_eq!(parse_vitals(&v).unwrap().skills, Some(([1, 0, 0, 0], -1.0)));
    }
}
