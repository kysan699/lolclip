use super::client::same_player;
use crate::models::{EventKind, GameEvent};
use serde_json::Value;

/// video_time = EventTime - offset
pub fn classify(ev: &Value, me: &str, offset: f64) -> Option<GameEvent> {
    let t = ev["EventTime"].as_f64()?;
    let is_me = |k: &str| ev[k].as_str().is_some_and(|n| same_player(n, me));
    let assisted = ev["Assisters"].as_array()
        .is_some_and(|a| a.iter().filter_map(Value::as_str).any(|n| same_player(n, me)));
    let s = |k: &str| ev[k].as_str().map(String::from);
    let involved = is_me("KillerName") || assisted;

    let (kind, mine, detail) = match ev["EventName"].as_str()? {
        "ChampionKill" => {
            let kind = if is_me("KillerName") { EventKind::Kill }
                else if is_me("VictimName") { EventKind::Death }
                else if assisted { EventKind::Assist }
                else { return None };
            (kind, true, s("VictimName"))
        }
        "DragonKill"   => (EventKind::Dragon, involved, s("DragonType")),
        "BaronKill"    => (EventKind::Baron, involved, None),
        "HeraldKill"   => (EventKind::Herald, involved, None),
        "TurretKilled" => (EventKind::Turret, involved, s("TurretKilled")),
        "InhibKilled"  => (EventKind::Inhibitor, involved, s("InhibKilled")),
        "Multikill" if is_me("KillerName") =>
            (EventKind::Multikill, true, ev["KillStreak"].as_u64().map(|n| n.to_string())),
        _ => return None,
    };
    Some(GameEvent { kind, game_time: t, video_time: (t - offset).max(0.0), mine, detail, killer: s("KillerName"), victim: s("VictimName") })
}
