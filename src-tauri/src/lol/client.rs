use anyhow::{anyhow, Result};
use reqwest::Client;
use serde_json::Value;
use crate::models::PlayerInfo;
use std::time::Duration;

const BASE: &str = "https://127.0.0.1:2999/liveclientdata";

#[derive(Clone)]
pub struct LiveClient { http: Client }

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

pub fn same_player(a: &str, b: &str) -> bool { norm(a) == norm(b) }
fn norm(s: &str) -> String { s.split('#').next().unwrap_or(s).trim().to_lowercase() }
