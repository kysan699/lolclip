/* File d'attente des montages automatiques et des exports : 1 rendu a la fois, ou 2 si le PC le permet (`setSlots`), en arriere-plan,
   avec statut, pause des elements en attente, progression, annulation, relance et reutilisation d'une video deja rendue. L'editeur peut etre ferme pendant un rendu. */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { clipFingerprint, hash, PIPELINE_VERSION, stable, type MediaInfo } from "./autoassemble";
import { jobEnd, jobStart, jobUpdate } from "./jobs";

/** analyse : plan en preparation · pret : plan pret a ouvrir · attente / pause / rendu : export · termine, erreur, annule. */
export type RenderStatus = "analyse" | "pret" | "attente" | "pause" | "rendu" | "termine" | "erreur" | "annule";
export const STATUS_LABEL: Record<RenderStatus, string> = { analyse: "Analyse", pret: "Prêt", attente: "En attente", pause: "En pause", rendu: "Export", termine: "Terminé", erreur: "Échec", annule: "Annulé" };
export interface RenderItem {
  id: number; /** Nom du clip. */ label: string; /** Nom du preset (vide : export manuel). */ preset: string;
  status: RenderStatus; /** 0..1, null = inconnue. */ pct: number | null; /** Etape, erreur ou remarques. */ text: string;
  /** Video produite. */ path?: string; /** Reprise d'un rendu deja fait. */ cached?: boolean; at: number;
  /** Ouvre le plan dans Montage. */ open?: () => void; /** De quoi exporter ce montage sans l'ouvrir a l'ecran (export groupe). */ source?: MontageSource; /** Recommence (apres un echec ou une annulation). */ retry?: () => void;
}
/** Montage pret : la video et ses donnees, le plan et son preset. Types larges : la file ne depend pas de l'editeur. */
export interface MontageSource { game: unknown; plan: unknown }
export interface RenderReq { label: string; preset?: string; video: string; spec: unknown; /** Nom du fichier produit (absent : `short_<date>`). */ name?: string;
  /** Fait partie d'un export groupe : suit la pause generale et la pause pendant une partie. Un export demande a l'unite n'attend jamais pour ca. */ batch?: boolean; /** Element deja dans la file (montage auto) a completer. */ itemId?: number }

const items: RenderItem[] = [], subs = new Set<() => void>(), MAX_ITEMS = 60;
let seq = 0;
const emit = () => [...subs].forEach(f => { try { f(); } catch (e) { console.error(e); } });
export function onQueue(f: () => void): () => void { subs.add(f); return () => { subs.delete(f); }; }
export const queueItems = (): readonly RenderItem[] => items;
export const activeItem = (i: RenderItem) => i.status === "analyse" || i.status === "attente" || i.status === "pause" || i.status === "rendu";
export function addItem(label: string, preset: string): RenderItem {
  const it: RenderItem = { id: ++seq, label, preset, status: "analyse", pct: null, text: "", at: Date.now() };
  items.unshift(it);
  for (let i = items.length - 1; i > 0 && items.length > MAX_ITEMS; i--) if (!activeItem(items[i])) items.splice(i, 1);
  emit(); return it;
}
export function patchItem(id: number, p: Partial<Omit<RenderItem, "id">>) { const it = items.find(x => x.id === id); if (it) { Object.assign(it, p); emit(); } }
export function removeItem(id: number) { const i = items.findIndex(x => x.id === id); if (i >= 0 && !activeItem(items[i])) { items.splice(i, 1); emit(); } }
export function clearFinished() { for (let i = items.length - 1; i >= 0; i--) if (["termine", "erreur", "annule"].includes(items[i].status)) items.splice(i, 1); emit(); }

/* ---------- rendus deja faits ---------- */
const CACHE = "vauto:renders", KEEP = 40;
const cache = (): [string, string][] => { try { const a = JSON.parse(localStorage.getItem(CACHE) ?? "[]"); return Array.isArray(a) ? a.filter(e => Array.isArray(e) && e.length === 2) : []; } catch { return []; } };
const remember = (key: string, path: string) => { try { localStorage.setItem(CACHE, JSON.stringify([[key, path], ...cache().filter(e => e[0] !== key)].slice(0, KEEP))); } catch { /* stockage plein */ } };
/** Cle d'un rendu : la video source et TOUT ce qui est envoye a ffmpeg. Une retouche, meme minime, donne donc un nouveau rendu. */
export const renderKey = (video: string, m: Pick<MediaInfo, "size" | "mtime">, spec: unknown) => hash([clipFingerprint(video, m), PIPELINE_VERSION, stable(spec)].join("|"));

/* ---------- execution ---------- */
interface Task { id: number; req: RenderReq; held?: boolean; stopped?: boolean; done: (p: string) => void; fail: (e: Error) => void }
const waiting: Task[] = [], running = new Map<number, Task>();
let slots = 1, batchPaused = false, inGame = false, told = false;
/** Rendus simultanes (1 ou 2). Un rendu commence n'est jamais interrompu par ce reglage. */
export function setSlots(n: number) { slots = n >= 2 ? 2 : 1; pump(); emit(); }
/** Pause generale de l'export groupe : les rendus en cours se terminent, les suivants attendent. */
export function pauseBatch(on: boolean) { batchPaused = on; pump(); emit(); }
/** Une partie est en cours d'enregistrement : l'export groupe laisse la place au jeu. */
export function setInGame(on: boolean) { if (on === inGame) return; inGame = on; pump(); emit(); }
export const batchState = () => ({ paused: batchPaused, inGame });
const ready = (t: Task) => !t.held && !(t.req.batch && (batchPaused || inGame));
/** Previent le moteur : tant que la file travaille, fermer la fenetre la cache au lieu de l'arreter. */
function tellBusy() { const on = running.size + waiting.length > 0; if (on !== told) { told = on; void invoke("export_busy", { on }).catch(() => { /* hors de l'application */ }); } }
/** Met un export en file. Resolu avec le chemin de la video ; rejete avec un message lisible (« Annulé » si annule). */
export function enqueueRender(req: RenderReq): Promise<string> {
  const id = items.some(x => x.id === req.itemId) ? req.itemId! : addItem(req.label, req.preset ?? "").id;
  const again = () => { void enqueueRender({ ...req, itemId: id }).catch(() => { /* deja affiche dans la file */ }); };
  return new Promise((done, fail) => {
    waiting.push({ id, req, done, fail });
    patchItem(id, { status: "attente", pct: null, text: "", path: undefined, cached: false, retry: again });
    pump();
  });
}
function pump() {
  while (running.size < (inGame ? 1 : slots)) {
    const i = waiting.findIndex(ready); if (i < 0) break;
    const [t] = waiting.splice(i, 1); running.set(t.id, t); void render(t);
  }
  tellBusy();
}
async function render(t: Task) {
  const job = `rendu:${t.id}`; let un: (() => void) | null = null;
  patchItem(t.id, { status: "rendu", pct: 0, text: "" });
  jobStart(job, `Export : ${t.req.label}`, () => cancelItem(t.id));
  try {
    const m = await invoke<MediaInfo>("media_info", { video: t.req.video }).catch(() => null), key = m ? renderKey(t.req.video, m, t.req.spec) : "";
    const old = key ? cache().find(e => e[0] === key)?.[1] : undefined;
    if (old && await invoke<boolean>("render_exists", { path: old }).catch(() => false)) {
      if (t.stopped) throw new Error("Annulé");
      patchItem(t.id, { status: "termine", pct: 1, path: old, cached: true, text: "Déjà exporté : même montage, vidéo réutilisée" }); t.done(old); return;
    }
    un = await listen<{ job: string; pct: number }>("export-progress", ({ payload: x }) => { if (x.job !== String(t.id)) return; patchItem(t.id, { pct: x.pct }); jobUpdate(job, { pct: x.pct }); });
    if (t.stopped) throw new Error("Annulé");
    const path = await invoke<string>("render_vertical", { spec: t.req.spec, job: String(t.id), name: t.req.name ?? null });
    if (key) remember(key, path);
    patchItem(t.id, { status: "termine", pct: 1, path, text: "" }); t.done(path);
  } catch (e) {
    const msg = String(e).replace(/^Error: /, ""), off = t.stopped || /^(Error: )?(Export annule|Annulé)$/i.test(msg);
    patchItem(t.id, { status: off ? "annule" : "erreur", pct: null, text: off ? "" : msg }); t.fail(new Error(off ? "Annulé" : msg));
  } finally { un?.(); jobEnd(job); running.delete(t.id); pump(); }
}
/** Pause ou reprise d'un element qui attend son tour. Sans effet sur un rendu commence : ffmpeg ne sait pas s'arreter au milieu puis reprendre. */
export function holdItem(id: number, on: boolean) {
  const t = waiting.find(x => x.id === id); if (!t) return;
  t.held = on; patchItem(id, { status: on ? "pause" : "attente" }); pump();
}
/** Annule un export en attente ou en cours. Un montage en analyse s'arrete a la prochaine etape. */
export function cancelItem(id: number) {
  const i = waiting.findIndex(t => t.id === id), r = running.get(id);
  if (i >= 0) { const [t] = waiting.splice(i, 1); patchItem(id, { status: "annule", pct: null, text: "" }); t.fail(new Error("Annulé")); tellBusy(); return; }
  if (r) { r.stopped = true; void invoke("cancel_export", { job: String(id) }).catch(() => { /* rien a annuler */ }); return; }
  if (items.find(x => x.id === id)?.status === "analyse") patchItem(id, { status: "annule", pct: null, text: "" });
}
