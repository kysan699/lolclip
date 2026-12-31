/* Export groupe : prepare plusieurs montages l'un apres l'autre, puis les confie a la file d'export (renderqueue.ts). Aucun DOM ici.
   La preparation a besoin de l'editeur (cadrage, overlay, sorts lus a l'ecran) : elle est donc toujours une par une ; seuls les rendus peuvent aller par deux. */
import { invoke } from "@tauri-apps/api/core";
import { activeItem, addItem, cancelItem, enqueueRender, onQueue, patchItem, queueItems, setSlots, type MontageSource, type RenderStatus } from "./renderqueue";

export const MAX_BATCH = 30;
export interface Prepared { video: string; spec: unknown }
export interface BatchEntry {
  key: string; label: string; preset: string; /** Nom du fichier, sans extension (le moteur ajoute « (2) » s'il existe deja). */ name: string;
  /** Element deja dans la file (montage pret) : il est repris au lieu d'en creer un second. */ itemId?: number;
  prepare(o: { say(m: string): void; cancelled(): boolean; /** Garde le plan sur l'element de la file : rapport, et reprise apres un echec. */ keep(source: MontageSource): void }): Promise<Prepared>;
}
export interface BatchRow { key: string; label: string; /** Preset ou nom de version. */ preset: string; id: number; status: RenderStatus; pct: number | null; text: string; path?: string }
export interface BatchView {
  rows: BatchRow[]; /** 0..1 sur l'ensemble. */ pct: number; ok: number; failed: number; cancelled: number; left: number;
  /** Montage en preparation : l'ecran de l'application est occupe. */ preparing: string | null;
}
/** Ce que l'application fournit : `enter` libere l'ecran pour la preparation (faux : impossible maintenant), `leave` le rend. */
export interface BatchGate { enter(): boolean; leave(): void; done(v: BatchView): void }

interface Row extends BatchRow { entry: BatchEntry }
let rows: Row[] = [], todo: Row[] = [], busy: Row | null = null, looping = false, told = true, gate: BatchGate | null = null;
const subs = new Set<() => void>(), emit = () => [...subs].forEach(f => { try { f(); } catch (e) { console.error(e); } });
export function onBatch(f: () => void): () => void { subs.add(f); return () => { subs.delete(f); }; }
export const batchActive = () => rows.some(r => activeItem(r as never));
/** Part faite d'un element : la preparation compte pour 10 %, le rendu pour le reste. */
const part = (r: BatchRow) => (r.status === "analyse" ? 0 : r.status === "attente" || r.status === "pause" ? 0.1 : r.status === "rendu" ? 0.1 + 0.9 * (r.pct ?? 0) : 1);
export function batchView(): BatchView {
  const n = (s: RenderStatus) => rows.filter(r => r.status === s).length, ok = n("termine"), failed = n("erreur"), cancelled = n("annule");
  return { rows: rows.map(({ entry: _e, ...r }) => r), pct: rows.length ? rows.reduce((a, r) => a + part(r), 0) / rows.length : 0, ok, failed, cancelled, left: rows.length - ok - failed - cancelled, preparing: busy?.label ?? null };
}
/** Recopie l'etat de la file. Un element retire de la file garde ici son dernier etat : le rapport reste complet. */
function sync() {
  if (!rows.length) return;
  for (const r of rows) { const it = queueItems().find(x => x.id === r.id); if (it) { r.status = it.status; r.pct = it.pct; r.text = it.text; r.path = it.path; } }
  emit();
  if (batchActive()) told = false;   // y compris une relance apres le rapport
  else if (!told && !looping) { told = true; gate?.done(batchView()); }
}
onQueue(sync);

/** Ajoute des montages a l'export groupe et le demarre. Un groupe termine est remplace ; un groupe en cours est complete. */
export function startBatch(list: BatchEntry[], g: BatchGate) {
  gate = g; if (!batchActive() && !looping) rows = [];
  const fresh = list.filter(e => !rows.some(r => r.key === e.key && activeItem(r as never))).slice(0, MAX_BATCH);
  rows = rows.filter(r => !fresh.some(e => e.key === r.key));
  for (const entry of fresh) {
    const old = queueItems().find(x => x.id === entry.itemId && !activeItem(x)), id = old?.id ?? addItem(entry.label, entry.preset).id;
    const r: Row = { entry, key: entry.key, label: entry.label, preset: entry.preset, id, status: "analyse", pct: null, text: "" };
    rows.push(r); prime(r);
  }
  void loop();
}
function prime(r: Row) {
  todo.push(r);
  patchItem(r.id, { status: "analyse", pct: null, text: "À préparer", path: undefined, cached: false, retry: () => again(r) });
}
function again(r: Row) { if (!todo.includes(r) && busy !== r) { prime(r); void loop(); } }
const waitingPrep = (r: Row) => queueItems().find(x => x.id === r.id)?.status === "analyse";
async function loop() {
  if (looping) return; looping = true;
  let inside = false;
  try {
    for (let r = todo.shift(); r; r = todo.shift()) {
      const row = r; if (!waitingPrep(row)) continue;   // annule avant son tour
      if (!inside && !(inside = !!gate?.enter())) { patchItem(row.id, { status: "erreur", text: "Ferme l'éditeur, puis réessaie." }); continue; }
      busy = row; patchItem(row.id, { text: "Préparation…" });
      try {
        const p = await row.entry.prepare({ say: text => { if (waitingPrep(row)) patchItem(row.id, { text }); }, cancelled: () => !waitingPrep(row), keep: source => patchItem(row.id, { source }) });
        if (waitingPrep(row)) void enqueueRender({ label: row.label, preset: row.entry.preset, video: p.video, spec: p.spec, name: row.entry.name, itemId: row.id, batch: true }).catch(() => { /* affiche dans la file */ });
      } catch (e) { if (waitingPrep(row)) patchItem(row.id, { status: "erreur", pct: null, text: String(e).replace(/^\w*(Error|Cancelled): /, "") }); }
      busy = null;
    }
  } finally { busy = null; looping = false; if (inside) gate?.leave(); sync(); }
}
export function cancelBatch() { for (const r of rows) if (activeItem(r as never)) cancelItem(r.id); }
export function retryFailed() { for (const r of rows) if (r.status === "erreur") queueItems().find(x => x.id === r.id)?.retry?.(); }

/* ---------- exports en meme temps ---------- */
const PAR = "vauto:par"; export type Par = "auto" | "1" | "2";
export const getPar = (): Par => { try { const x = localStorage.getItem(PAR); return x === "1" || x === "2" ? x : "auto"; } catch { return "auto"; } };
/** « Auto » : le moteur conseille 1 ou 2 selon le processeur et la memoire. */
export async function applyPar(p: Par = getPar()) {
  try { localStorage.setItem(PAR, p); } catch { /* stockage indisponible */ }
  setSlots(p === "auto" ? await invoke<number>("export_slots").catch(() => 1) || 1 : Number(p));
}
