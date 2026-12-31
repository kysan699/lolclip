import { mem } from "./storage";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { clearFinished, holdItem, pauseBatch, queueItems, enqueueRender, setInGame, setSlots, cancelItem } from "../renderqueue";
import { batchActive, batchView, cancelBatch, MAX_BATCH, retryFailed, startBatch, type BatchEntry, type BatchGate, type BatchView } from "../batch";

/* ---------- export groupe (batch.ts) ---------- */
/** Faux moteur : chaque rendu attend `end(job)`. */
let jobs = new Map<string, (e?: string) => void>(), names: (string | null)[] = [], peak = 0, busy: boolean[] = [];
let progress: ((e: unknown) => void)[] = [];
(globalThis as Record<string, unknown>).document = { getElementById: () => null };
const multi = () => { (globalThis as Record<string, unknown>).window = { __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} }, __TAURI_INTERNALS__: { transformCallback: (f: (e: unknown) => void) => { progress.push(f); return progress.length; }, invoke: async (cmd: string, a: { job: string; name: string | null; on: boolean }) => {
  if (cmd === "media_info") return { size: 1, mtime: 1 };
  if (cmd === "render_exists") return false;
  if (cmd === "export_busy") { busy.push(a.on); return; }
  if (cmd === "cancel_export") { jobs.get(a.job)?.("Export annule"); return; }
  if (cmd === "render_vertical") { names.push(a.name); return new Promise((ok, ko) => { jobs.set(a.job, e => { jobs.delete(a.job); if (e) ko(e); else ok(`${a.name}.mp4`); }); peak = Math.max(peak, jobs.size); }); }
  return 1;
} } }; };
const tick = () => new Promise(r => setTimeout(r, 5));
const end = async (e?: string) => { jobs.values().next().value?.(e); await tick(); };
let log: string[] = [], reports: BatchView[] = [], free = true;
const gate: BatchGate = { enter: () => { log.push("enter"); return free; }, leave: () => { log.push("leave"); }, done: v => reports.push(v) };
const entry = (k: string, prepare?: BatchEntry["prepare"]): BatchEntry => ({ key: k, label: k, preset: "P", name: `${k} - P`, prepare: prepare ?? (async () => { log.push("prep " + k); return { video: k, spec: { k } }; }) });
const states = () => batchView().rows.map(r => r.status).join();
beforeEach(async () => { multi(); mem.clear(); setInGame(false); pauseBatch(false); setSlots(1); cancelBatch(); await tick(); clearFinished(); jobs = new Map(); names = []; peak = 0; busy = []; log = []; reports = []; free = true; });

test("prepare un par un, rend au plus `slots` a la fois, un seul rapport", async () => {
  setSlots(2); startBatch(["a", "b", "c", "d"].map(k => entry(k)), gate); await tick();
  assert.deepEqual(log, ["enter", "prep a", "prep b", "prep c", "prep d", "leave"]); assert.equal(states(), "rendu,rendu,attente,attente"); assert.equal(reports.length, 0);
  while (jobs.size) await end();
  assert.equal(peak, 2); assert.deepEqual(names, ["a - P", "b - P", "c - P", "d - P"]); assert.equal(states(), "termine,termine,termine,termine");
  assert.equal(reports.length, 1); assert.deepEqual([reports[0].ok, reports[0].failed, reports[0].left, reports[0].pct], [4, 0, 0, 1]); assert.deepEqual(busy, [true, false]);
});
test("la progression va au bon rendu", async () => {
  setSlots(2); progress = []; startBatch([entry("a"), entry("b")], gate); await tick();
  const [a, b] = batchView().rows; for (const f of [...progress]) f({ payload: { job: String(b.id), pct: 0.5 } });
  assert.deepEqual(batchView().rows.map(r => r.pct), [0, 0.5]); assert.ok(Math.abs(batchView().pct - (0.1 + 0.55) / 2) < 1e-9); assert.notEqual(a.id, b.id); await end(); await end();
});
test("un echec (preparation ou rendu) n'arrete pas les autres et se relance", async () => {
  let bad = true;
  startBatch([entry("a", async () => { if (bad) throw new Error("Aucun moment fort"); return { video: "a", spec: 1 }; }), entry("b"), entry("c")], gate); await tick();
  await end("ffmpeg a echoue"); await end();
  assert.equal(states(), "erreur,erreur,termine"); assert.deepEqual(batchView().rows.map(r => r.text), ["Aucun moment fort", "ffmpeg a echoue", ""]); assert.deepEqual([reports.length, reports[0].ok, reports[0].failed], [1, 1, 2]);
  bad = false; retryFailed(); await tick(); await end(); await end(); assert.equal(states(), "termine,termine,termine"); assert.equal(reports.length, 2); assert.equal(reports[1].failed, 0);
});
test("annuler : pendant la preparation, en attente, en cours, puis tout", async () => {
  let go!: () => void, seen = false;
  startBatch([entry("a", async o => { await new Promise<void>(r => { go = r; }); seen = o.cancelled(); return { video: "a", spec: 1 }; }), entry("b"), entry("c"), entry("d")], gate); await tick();
  const [a, b, c] = batchView().rows; cancelItem(a.id); cancelItem(b.id); go(); await tick();
  assert.equal(seen, true); assert.ok(!log.includes("prep b")); assert.equal(states(), "annule,annule,rendu,attente");
  cancelItem(c.id); await tick(); assert.equal(states(), "annule,annule,annule,rendu"); cancelBatch(); await tick();
  assert.equal(batchActive(), false); assert.deepEqual([reports.length, reports[0].cancelled, reports[0].ok], [1, 4, 0]);
});
test("pause : generale, d'un element, et pendant une partie ; un export a l'unite passe quand meme", async () => {
  startBatch([entry("a"), entry("b"), entry("c")], gate); await tick(); const [, b, c] = batchView().rows;
  holdItem(b.id, true); assert.equal(states(), "rendu,pause,attente"); await end(); assert.equal(states(), "termine,pause,rendu");
  pauseBatch(true); holdItem(b.id, false); await end(); assert.equal(states(), "termine,attente,termine"); assert.equal(c.status, "attente");
  setInGame(true); pauseBatch(false); await tick(); assert.equal(jobs.size, 0);
  const solo = enqueueRender({ label: "solo", video: "z", spec: 9 }); await tick(); assert.equal(jobs.size, 1); await end(); await solo;
  setInGame(false); await tick(); assert.equal(jobs.size, 1); await end(); assert.equal(reports.length, 1);
});
test("editeur occupe : echec explicite ; doublons, limite et montage deja dans la file", async () => {
  free = false; startBatch([entry("a")], gate); await tick(); assert.match(batchView().rows[0].text, /Ferme l'éditeur/); assert.ok(!log.includes("leave")); free = true;
  startBatch([entry("x"), entry("y")], gate); startBatch([entry("y"), entry("z")], gate); await tick(); assert.deepEqual(batchView().rows.map(r => r.key), ["x", "y", "z"]); while (jobs.size) await end();
  startBatch(Array.from({ length: 50 }, (_, i) => entry("n" + i)), gate); await tick(); assert.equal(batchView().rows.length, MAX_BATCH); const n = queueItems().length; while (jobs.size) await end();
  startBatch([{ ...entry("again"), itemId: queueItems()[0].id }], gate); await tick(); assert.equal(queueItems().length, n); await end();
});

/* ---------- file seule (renderqueue.ts) ---------- */
/** Faux moteur d'un seul rendu : `render_vertical` attend `release()`. */
let release: ((e?: string) => void) | null = null, renders = 0, exists = true, cancels = 0;
const simple = () => { renders = cancels = 0; exists = true; release = null; (globalThis as Record<string, unknown>).window = { __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} }, __TAURI_INTERNALS__: { transformCallback: () => 1, invoke: async (cmd: string) => {
  if (cmd === "media_info") return { size: 1, mtime: 1 };
  if (cmd === "render_exists") return exists;
  if (cmd === "cancel_export") { cancels++; release?.("Export annule"); return; }
  if (cmd === "render_vertical") { renders++; const n = renders; return new Promise((ok, ko) => { release = e => (e ? ko(e) : ok(`out${n}.mp4`)); }); }
  return 1;
} } }; };
const req = (n: number) => ({ label: "clip" + n, video: "v" + n, spec: { n } });

test("un rendu a la fois, dans l'ordre, puis reutilisation du rendu identique", async () => {
  simple();
  const a = enqueueRender(req(1)), b = enqueueRender(req(2)); await tick();
  assert.equal(renders, 1); assert.deepEqual(queueItems().map(x => x.status), ["attente", "rendu"]);
  release!(); assert.equal(await a, "out1.mp4"); await tick(); assert.equal(renders, 2); release!(); await b;
  assert.equal(await enqueueRender(req(1)), "out1.mp4"); assert.equal(renders, 2); assert.equal(queueItems()[0].cached, true);
  exists = false; const c = enqueueRender(req(1)); await tick(); assert.equal(renders, 3); release!(); await c;   // fichier supprime : refait
});
test("annuler en attente et en cours ; un echec ne bloque pas la suite et se relance", async () => {
  simple();
  const a = enqueueRender(req(1)), b = enqueueRender(req(2)), c = enqueueRender(req(3)); await tick();
  const [ic, ib, ia] = queueItems(); cancelItem(ib.id); await assert.rejects(b, /Annulé/); cancelItem(ia.id); await assert.rejects(a, /Annulé/); assert.equal(cancels, 1);
  await tick(); release!("ffmpeg a echoue"); await assert.rejects(c, /ffmpeg/); assert.deepEqual([ia.status, ib.status, ic.status], ["annule", "annule", "erreur"]);
  ic.retry!(); await tick(); assert.equal(ic.status, "rendu"); release!(); await tick(); assert.equal(ic.status, "termine");
});
