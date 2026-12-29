/* File d'attente des montages automatiques et des exports : un rendu a la fois (ffmpeg utilise deja tout le PC), en arriere-plan,
   avec statut, progression, annulation, relance et reutilisation d'une video deja rendue. L'editeur peut etre ferme pendant un rendu. */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { clipFingerprint, hash, PIPELINE_VERSION, stable, type MediaInfo } from "./autoassemble";
import { jobEnd, jobStart, jobUpdate } from "./jobs";

/** analyse : plan en preparation · pret : plan pret a ouvrir · attente / rendu : export · termine, erreur, annule. */
export type RenderStatus = "analyse" | "pret" | "attente" | "rendu" | "termine" | "erreur" | "annule";
export const STATUS_LABEL: Record<RenderStatus, string> = { analyse: "Analyse", pret: "Prêt", attente: "En attente", rendu: "Export", termine: "Terminé", erreur: "Échec", annule: "Annulé" };
export interface RenderItem {
  id: number; /** Nom du clip. */ label: string; /** Nom du preset (vide : export manuel). */ preset: string;
  status: RenderStatus; /** 0..1, null = inconnue. */ pct: number | null; /** Etape, erreur ou remarques. */ text: string;
  /** Video produite. */ path?: string; /** Reprise d'un rendu deja fait. */ cached?: boolean; at: number;
  /** Ouvre le plan dans Montage. */ open?: () => void; /** Recommence (apres un echec ou une annulation). */ retry?: () => void;
}
export interface RenderReq { label: string; preset?: string; video: string; spec: unknown; /** Element deja dans la file (montage auto) a completer. */ itemId?: number }

const items: RenderItem[] = [], subs = new Set<() => void>(), MAX_ITEMS = 30;
let seq = 0;
const emit = () => [...subs].forEach(f => { try { f(); } catch (e) { console.error(e); } });
export function onQueue(f: () => void): () => void { subs.add(f); return () => { subs.delete(f); }; }
export const queueItems = (): readonly RenderItem[] => items;
export const activeItem = (i: RenderItem) => i.status === "analyse" || i.status === "attente" || i.status === "rendu";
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
interface Task { id: number; req: RenderReq; done: (p: string) => void; fail: (e: Error) => void }
const waiting: Task[] = []; let current: Task | null = null, stopped = false;
/** Met un export en file. Resolu avec le chemin de la video ; rejete avec un message lisible (« Annulé » si annule). */
export function enqueueRender(req: RenderReq): Promise<string> {
  const id = items.some(x => x.id === req.itemId) ? req.itemId! : addItem(req.label, req.preset ?? "").id;
  const again = () => { void enqueueRender({ ...req, itemId: id }).catch(() => { /* deja affiche dans la file */ }); };
  return new Promise((done, fail) => {
    waiting.push({ id, req, done, fail });
    patchItem(id, { status: "attente", pct: null, text: "", path: undefined, cached: false, retry: again });
    void pump();
  });
}
async function pump() {
  if (current || !waiting.length) return;
  const t = current = waiting.shift()!, job = `rendu:${t.id}`; stopped = false;
  let un: (() => void) | null = null;
  patchItem(t.id, { status: "rendu", pct: 0, text: "" });
  jobStart(job, `Export : ${t.req.label}`, () => cancelItem(t.id));
  try {
    const m = await invoke<MediaInfo>("media_info", { video: t.req.video }).catch(() => null), key = m ? renderKey(t.req.video, m, t.req.spec) : "";
    const old = key ? cache().find(e => e[0] === key)?.[1] : undefined;
    if (old && await invoke<boolean>("render_exists", { path: old }).catch(() => false)) {
      if (stopped) throw new Error("Annulé");
      patchItem(t.id, { status: "termine", pct: 1, path: old, cached: true, text: "Déjà exporté : même montage, vidéo réutilisée" }); t.done(old); return;
    }
    un = await listen<number>("export-progress", e => { patchItem(t.id, { pct: e.payload }); jobUpdate(job, { pct: e.payload }); });
    if (stopped) throw new Error("Annulé");
    const path = await invoke<string>("render_vertical", { spec: t.req.spec });
    if (key) remember(key, path);
    patchItem(t.id, { status: "termine", pct: 1, path, text: "" }); t.done(path);
  } catch (e) {
    const msg = String(e).replace(/^Error: /, ""), off = stopped || /annul/i.test(msg);
    patchItem(t.id, { status: off ? "annule" : "erreur", pct: null, text: off ? "" : msg }); t.fail(new Error(off ? "Annulé" : msg));
  } finally { un?.(); jobEnd(job); current = null; void pump(); }
}
/** Annule un export en attente ou en cours. Un montage en analyse s'arrete a la prochaine etape. */
export function cancelItem(id: number) {
  const i = waiting.findIndex(t => t.id === id);
  if (i >= 0) { const [t] = waiting.splice(i, 1); patchItem(id, { status: "annule", pct: null, text: "" }); t.fail(new Error("Annulé")); return; }
  if (current?.id === id) { stopped = true; void invoke("cancel_export").catch(() => { /* rien a annuler */ }); return; }
  if (items.find(x => x.id === id)?.status === "analyse") patchItem(id, { status: "annule", pct: null, text: "" });
}
