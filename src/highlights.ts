/* Mode « Moments seulement » : types partages avec highlight.rs, catalogue des declencheurs, textes. Aucun DOM ici. */
export interface HlSettings { on: boolean; /** Secondes. */ pre: number; post: number; cooldown: number; triggers: string[]; outcome: "both" | "win" | "lose"; auto_montage: boolean; key: string }
export interface Tag { kind: string; t: number }
export interface Highlight { /** Temps dans le clip (s). */ tags: Tag[]; result?: string | null; len: number }
export interface HlState { phase: "idle" | "buffering" | "settling"; game: string | null; buffer: number; bytes: number; saved: number; /** L'API du jeu repond ; null hors partie. */ api: boolean | null; key: boolean | null; simulated: boolean; error: string | null }
export interface Pending { id: string; path: string; champion: string; started_at: number; len: number; tags: Tag[]; size: number }
export interface Settled { kept: string[]; discarded: number; waiting: number; result: string | null; simulated: boolean }
/** Commandes : hl_state, hl_pending -> Pending[], hl_decide { ids, keep } -> chemins gardes, hl_take_montages -> chemins, hl_simulate { result: "Win" | "Lose" | null }, hl_sim_stop.
 *  Evenements : hl-state (HlState), hl-clip { tags, len, saved }, hl-done (Settled). */
export interface HlHost {
  toast(m: string, l?: "ok" | "err" | "warn" | "info"): void; /** La bibliotheque a change. */ changed(): void; play(path: string, name: string): void;
  /** Enregistre les reglages ; faux si l'ecriture a echoue. */ save(h: HlSettings): Promise<boolean>;
  /** Prepare un montage en arriere-plan avec le preset choisi : il attend dans la file de l'onglet Presets. */ montage(path: string, name: string): void;
}
export const HL_IDLE: HlState = { phase: "idle", game: null, buffer: 0, bytes: 0, saved: 0, api: null, key: null, simulated: false, error: null };
export const hlDefaults = (): HlSettings => ({ on: false, pre: 30, post: 5, cooldown: 15, triggers: ["kill", "multikill", "ace", "clutch", "manual"], outcome: "both", auto_montage: false, key: "F9" });

/** POUR AJOUTER UN DECLENCHEUR : une ligne ici et une dans `TRIGGERS` (highlight.rs), dans le meme ordre. */
export const TRIGGERS: readonly { id: string; label: string; short: string; desc: string; source: "api" | "key" }[] = [
  { id: "kill", label: "Kill", short: "Kill", desc: "Tu fais un kill.", source: "api" },
  { id: "multikill", label: "Multikill", short: "Multikill", desc: "Double, triple, quadra ou penta.", source: "api" },
  { id: "death", label: "Mort", short: "Mort", desc: "Tu meurs.", source: "api" },
  { id: "assist", label: "Assist", short: "Assist", desc: "Tu aides à un kill.", source: "api" },
  { id: "objective", label: "Objectif", short: "Objectif", desc: "Ton équipe prend un dragon, un Héraut, un Baron…", source: "api" },
  { id: "tower", label: "Tour", short: "Tour", desc: "Ton équipe détruit une tour ou un inhibiteur.", source: "api" },
  { id: "ace", label: "Ace", short: "Ace", desc: "Ton équipe élimine les cinq adversaires.", source: "api" },
  { id: "clutch", label: "Clutch", short: "Clutch", desc: "Un kill avec moins de 20 % de ta vie.", source: "api" },
  { id: "manual", label: "Touche manuelle", short: "Manuel", desc: "Tu appuies sur la touche en jeu.", source: "key" },
];
export const OUTCOMES: [HlSettings["outcome"], string][] = [["both", "Les deux"], ["win", "Victoires"], ["lose", "Défaites"]];
export const LIMITS = { pre: [5, 120], post: [0, 60], cooldown: [0, 120] } as const;
const n = (x: unknown, d: number, [a, b]: readonly [number, number]) => (typeof x === "number" && Number.isFinite(x) ? Math.round(Math.min(b, Math.max(a, x))) : d);
export const validKey = (k: string) => /^(F([1-9]|1[0-2])|[A-Z0-9])$/.test(k.trim().toUpperCase());
export function cleanHl(raw: unknown): HlSettings {
  const d = hlDefaults(), r = (raw && typeof raw === "object" ? raw : {}) as Partial<HlSettings>;
  return { on: r.on === true, pre: n(r.pre, d.pre, LIMITS.pre), post: n(r.post, d.post, LIMITS.post), cooldown: n(r.cooldown, d.cooldown, LIMITS.cooldown), triggers: Array.isArray(r.triggers) ? TRIGGERS.map(t => t.id).filter(t => r.triggers!.includes(t)) : d.triggers,
    outcome: r.outcome === "win" || r.outcome === "lose" ? r.outcome : "both", auto_montage: r.auto_montage === true, key: typeof r.key === "string" ? (validKey(r.key) ? r.key.trim().toUpperCase() : "") : d.key };
}
/** Etat de la source d'un declencheur. `ok` null : rien a verifier tant qu'aucune partie n'est lancee. */
export function sourceOf(id: string, h: HlSettings, s: HlState): { ok: boolean | null; text: string } {
  const t = TRIGGERS.find(x => x.id === id); if (!t) return { ok: false, text: "Aucune source de détection" };
  if (t.source === "key") return !validKey(h.key) ? { ok: false, text: "Aucune touche choisie" } : s.phase === "buffering" && !s.simulated ? { ok: s.key !== false, text: s.key === false ? "Touche non lue" : `Touche ${h.key} active` } : { ok: null, text: `Touche ${h.key}, lue en jeu` };
  return s.phase !== "buffering" ? { ok: null, text: "API de LoL, vérifiée en partie" } : s.simulated ? { ok: true, text: "Simulation" } : s.api ? { ok: true, text: "API de LoL active" } : { ok: false, text: "L'API de LoL ne répond pas" };
}
/** Texte court de l'etat, pour le menu. */
export function stateText(s: HlState): string {
  if (s.phase === "idle") return ""; const c = s.saved ? ` · ${s.saved} moment${s.saved > 1 ? "s" : ""}` : "";
  return (s.phase === "settling" ? "Tri des moments…" : `Buffer actif${s.buffer >= 1 ? ` (${Math.round(s.buffer)} s)` : ""}`) + c;
}
/** « Kill ×2, Multikill ». */
export function tagSummary(tags: readonly Tag[]): string { return TRIGGERS.map(t => [t.short, tags.filter(x => x.kind === t.id).length] as const).filter(x => x[1]).map(([l, k]) => (k > 1 ? `${l} ×${k}` : l)).join(", "); }
export const resultText = (r?: string | null) => (r === "Win" ? "Victoire" : r === "Lose" ? "Défaite" : "");
/** Texte cherchable d'un clip. */
export const tagText = (h?: Highlight | null) => (h ? `${tagSummary(h.tags)} ${resultText(h.result)}` : "");
/** Espace occupe par le buffer (octets) pour un debit donne en kb/s. */
export const bufferBytes = (h: HlSettings, kbps = 12160) => ((h.pre + Math.max(h.post, h.cooldown) + 12) * kbps * 1000) / 8;
/** Message de fin de partie. */
export function settledText(s: Settled): string {
  const p = (k: number, w: string) => `${k} ${w}${k > 1 ? "s" : ""}`, out: string[] = []; if (s.kept.length) out.push(`${p(s.kept.length, "clip")} gardé${s.kept.length > 1 ? "s" : ""}`); if (s.discarded) out.push(`${s.discarded} effacé${s.discarded > 1 ? "s" : ""} par ton filtre`); if (s.waiting) out.push(`${s.waiting} en attente de ta décision`);
  return `${s.simulated ? "Simulation" : resultText(s.result) || "Partie terminée"} : ${out.join(", ") || "aucun moment"}`;
}
