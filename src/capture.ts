/* Enregistreur manuel : types et logique partages avec capture.rs (sources, demande, etat). Aucun DOM ici. */
export interface Screen { id: number; idx: number; name: string }
export interface Win { id: number; title: string; exe: string }
export interface AppSrc { exe: string; name: string; /** Joue du son en ce moment. */ sound: boolean }
export interface Sources { screens: Screen[]; windows: Win[]; apps: AppSrc[]; window_capture: boolean }
export type AudioKind = "app" | "system" | "mic";
export interface AudioPick { kind: AudioKind; exe?: string; /** 0 a 200 %. */ gain: number }
export type CapStatus = "idle" | "starting" | "recording" | "paused" | "finishing";
export interface CapState { status: CapStatus; done_ms: number; since: number; path: string | null; /** Partie creee si envoye dans « Parties ». */ game: string | null; error: string | null }
export interface Level { id: string; peak: number; /** Vide : tout va bien. */ state: string }
export interface Recording { path: string; name: string; created: number; size: number; video: boolean }
/** Commandes Tauri : cap_sources, cap_state, cap_monitor { audio }, cap_start { spec }, cap_pause, cap_resume, cap_stop, cap_list, cap_delete { path }, cap_send { path } -> id de partie.
 *  Evenements : cap-state (CapState), cap-level (Level[]), cap-saved (CapState). */
export interface Spec { video: "none" | "window" | "screen"; id: number; idx: number; audio: AudioPick[]; name: string; to_replays: boolean }

export const IDLE: CapState = { status: "idle", done_ms: 0, since: 0, path: null, game: null, error: null };
export const CAP_LABEL: Record<CapStatus, string> = { idle: "Prêt", starting: "Démarrage…", recording: "Enregistrement", paused: "En pause", finishing: "Assemblage et vérification…" };
/** Boutons utilisables dans chaque etat. */
export const can = (s: CapStatus) => ({ start: s === "idle", pause: s === "recording", resume: s === "paused", stop: s === "recording" || s === "paused" });
/** Identifiant d'une source dans `cap-level`. */
export const pickId = (a: AudioPick) => (a.kind === "app" ? `app:${(a.exe ?? "").toLowerCase()}` : a.kind);
export const elapsedMs = (s: CapState, now: number) => s.done_ms + (s.since ? Math.max(0, now - s.since) : 0);
export const clock = (ms: number) => { const t = Math.floor(ms / 1000), h = Math.floor(t / 3600), p = (n: number) => String(n).padStart(2, "0"); return (h ? `${h}:` : "") + `${p(Math.floor(t / 60) % 60)}:${p(t % 60)}`; };
/** Niveau 0..1 affiche, en decibels (-60 dB = 0) : un son faible reste visible. */
export const meter = (peak: number) => (peak > 0 ? Math.min(1, Math.max(0, 1 + (20 * Math.log10(peak)) / 60)) : 0);
/** « Enregistrement 2026-12-30 03h30 ». */
export const autoRecName = (d: Date) => { const p = (n: number) => String(n).padStart(2, "0"); return `Enregistrement ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}h${p(d.getMinutes())}`; };

/* ---------- choix memorise ---------- */
export interface CapPrefs { video: Spec["video"]; /** Fenetre retrouvee par son application : son identifiant change a chaque lancement. */ exe: string; screen: number; audio: AudioPick[]; to_replays: boolean }
export const CAP_KEY = "vcap";
export const capDefaults = (): CapPrefs => ({ video: "screen", exe: "", screen: 0, audio: [{ kind: "system", gain: 100 }], to_replays: true });
export const validExe = (s: unknown): s is string => typeof s === "string" && !!s.trim() && s.length <= 100 && !/[<>:"/\\|?*\u0000-\u001f]/.test(s);
const gainOf = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? Math.round(Math.min(200, Math.max(0, x))) : 100);
export function cleanPicks(raw: unknown): AudioPick[] {
  const out: AudioPick[] = [];
  for (const a of Array.isArray(raw) ? raw : []) {
    const k = a?.kind; if (k !== "app" && k !== "system" && k !== "mic") continue; if (k === "app" && !validExe(a.exe)) continue;
    const p: AudioPick = k === "app" ? { kind: k, exe: a.exe.trim(), gain: gainOf(a.gain) } : { kind: k, gain: gainOf(a.gain) };
    if (out.length < 6 && !out.some(o => pickId(o) === pickId(p))) out.push(p);
  }
  return out;
}
export function loadCap(json: string | null): CapPrefs {
  const d = capDefaults(); let r: Partial<CapPrefs> | null = null; try { r = JSON.parse(json ?? "null"); } catch { /* illisible : valeurs par defaut */ }
  if (!r || typeof r !== "object") return d;
  return { video: r.video === "none" || r.video === "window" ? r.video : "screen", exe: validExe(r.exe) ? r.exe : "", screen: Number.isInteger(r.screen) && r.screen! >= 0 ? r.screen! : 0, audio: Array.isArray(r.audio) ? cleanPicks(r.audio) : d.audio, to_replays: r.to_replays !== false };
}
/** Demande envoyee a capture.rs, ou un message clair si elle est impossible. */
export function buildSpec(p: CapPrefs, s: Sources, name: string, windowId?: number): Spec | string {
  const base = { id: 0, idx: 0, audio: cleanPicks(p.audio), name: name.trim().slice(0, 80), to_replays: p.to_replays && p.video !== "none" };
  if (p.video === "none") return base.audio.length ? { video: "none", ...base } : "Choisis au moins un son à enregistrer.";
  if (p.video === "window") { const w = s.windows.find(x => x.id === windowId) ?? s.windows.find(x => x.exe.toLowerCase() === p.exe.toLowerCase()); return !s.window_capture ? "La capture d'une fenêtre n'est pas disponible ici : choisis un écran." : w ? { video: "window", ...base, id: w.id } : "Choisis une fenêtre ouverte (pas réduite)."; }
  const m = s.screens[p.screen] ?? s.screens[0]; return m ? { video: "screen", ...base, id: m.id, idx: m.idx } : "Aucun écran trouvé : rafraîchis la liste.";
}
