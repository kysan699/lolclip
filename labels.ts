/* Libelles lisibles des points cles : champions et objectifs au lieu des pseudos et codes internes. */
export interface Player { name: string; champion: string; team: string }
export interface LEv { kind: string; mine: boolean; detail?: string | null; killer?: string | null; victim?: string | null }
export interface LGame { players?: Player[]; my_team?: string | null }

const norm = (s?: string | null) => (s ?? "").split("#")[0].trim().toLowerCase();
const DRAGONS: Record<string, string> = { Fire: "Dragon infernal", Earth: "Dragon des montagnes", Water: "Dragon des océans",
  Air: "Dragon des nuées", Hextech: "Dragon hextech", Chemtech: "Dragon chimtech", Elder: "Dragon ancestral" };
const LANES: Record<string, string> = { L: "Top", C: "Mid", R: "Bot" };
const MULTI: Record<string, string> = { "2": "Double kill", "3": "Triple kill", "4": "Quadra kill", "5": "Penta kill" };

const player = (g: LGame, name?: string | null) => g.players?.find(p => norm(p.name) === norm(name));

/** Nom du champion, ou "une tourelle" / "un sbire" / "un monstre" ; "" si inconnu (jamais de pseudo). */
function who(g: LGame, name?: string | null): string {
  if (!name) return "";
  const p = player(g, name);
  if (p) return p.champion;
  if (/^minion/i.test(name)) return "un sbire";
  if (/^turret/i.test(name)) return "une tourelle";
  if (/^(sru|monster)/i.test(name)) return "un monstre";
  return "";
}

/** "allié" / "ennemi" selon l'équipe du joueur concerné par rapport à la tienne. */
function side(g: LGame, name?: string | null): string {
  const p = player(g, name);
  if (!p || !g.my_team) return "";
  return p.team === g.my_team ? "allié" : "ennemi";
}

export function label(g: LGame, e: LEv): { title: string; sub: string } {
  const join = (...a: string[]) => a.filter(Boolean).join(" · ");
  const taker = () => join(who(g, e.killer), e.mine ? "toi" : side(g, e.killer));
  switch (e.kind) {
    case "kill": return { title: "Kill", sub: who(g, e.victim ?? e.detail) };
    case "death": return { title: "Mort", sub: e.killer ? (who(g, e.killer) ? `par ${who(g, e.killer)}` : "") : "" };
    case "assist": return { title: "Assist", sub: [who(g, e.killer), who(g, e.victim)].filter(Boolean).join(" → ") };
    case "multikill": return { title: MULTI[e.detail ?? ""] ?? "Multikill", sub: "" };
    case "dragon": return { title: DRAGONS[e.detail ?? ""] ?? "Dragon", sub: taker() };
    case "baron": return { title: "Baron Nashor", sub: taker() };
    case "herald": return { title: "Héraut de la Faille", sub: taker() };
    case "turret": {
      const m = /Turret_T(\d)_([LCR])_(\d+)/i.exec(e.detail ?? "");
      if (!m) return { title: "Tourelle", sub: taker() };
      const n = Number(m[3]), mid = m[2].toUpperCase() === "C";
      const tier = mid ? (n >= 5 ? "externe" : n === 4 ? "intérieure" : n === 3 ? "inhibiteur" : "du Nexus")
                       : (n >= 3 ? "externe" : n === 2 ? "intérieure" : "inhibiteur");
      const owner = g.my_team ? ((m[1] === "1" ? "ORDER" : "CHAOS") === g.my_team ? "alliée" : "ennemie") : "";
      return { title: `Tour ${LANES[m[2].toUpperCase()]} ${tier}`, sub: join(owner, who(g, e.killer)) };
    }
    case "inhibitor": {
      const m = /Barracks_T(\d)_([LCR])/i.exec(e.detail ?? "");
      const owner = m && g.my_team ? ((m[1] === "1" ? "ORDER" : "CHAOS") === g.my_team ? "allié" : "ennemi") : "";
      return { title: m ? `Inhibiteur ${LANES[m[2].toUpperCase()]}` : "Inhibiteur", sub: join(owner, who(g, e.killer)) };
    }
    default: return { title: e.kind, sub: "" };
  }
}
