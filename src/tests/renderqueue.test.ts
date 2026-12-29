import { mem } from "./storage";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { cancelItem, clearFinished, enqueueRender, queueItems } from "../renderqueue";

/** Faux moteur : `render_vertical` attend `release()`. */
let release: ((e?: string) => void) | null = null, renders = 0, exists = true, cancels = 0;
(globalThis as Record<string, unknown>).document = { getElementById: () => null };
(globalThis as Record<string, unknown>).window = { __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} }, __TAURI_INTERNALS__: { transformCallback: () => 1, invoke: async (cmd: string) => {
  if (cmd === "media_info") return { size: 1, mtime: 1 };
  if (cmd === "render_exists") return exists;
  if (cmd === "cancel_export") { cancels++; release?.("Export annule"); return; }
  if (cmd === "render_vertical") { renders++; const n = renders; return new Promise((ok, ko) => { release = e => (e ? ko(e) : ok(`out${n}.mp4`)); }); }
  return 1;
} } };
const tick = () => new Promise(r => setTimeout(r, 5)), req = (n: number) => ({ label: "clip" + n, video: "v" + n, spec: { n } });
beforeEach(() => { mem.clear(); clearFinished(); renders = cancels = 0; exists = true; release = null; });

test("un rendu a la fois, dans l'ordre, puis reutilisation du rendu identique", async () => {
  const a = enqueueRender(req(1)), b = enqueueRender(req(2)); await tick();
  assert.equal(renders, 1); assert.deepEqual(queueItems().map(x => x.status), ["attente", "rendu"]);
  release!(); assert.equal(await a, "out1.mp4"); await tick(); assert.equal(renders, 2); release!(); await b;
  assert.equal(await enqueueRender(req(1)), "out1.mp4"); assert.equal(renders, 2); assert.equal(queueItems()[0].cached, true);
  exists = false; const c = enqueueRender(req(1)); await tick(); assert.equal(renders, 3); release!(); await c;   // fichier supprime : refait
});
test("annuler en attente et en cours ; un echec ne bloque pas la suite et se relance", async () => {
  const a = enqueueRender(req(1)), b = enqueueRender(req(2)), c = enqueueRender(req(3)); await tick();
  const [ic, ib, ia] = queueItems(); cancelItem(ib.id); await assert.rejects(b, /Annulé/); cancelItem(ia.id); await assert.rejects(a, /Annulé/); assert.equal(cancels, 1);
  await tick(); release!("ffmpeg a echoue"); await assert.rejects(c, /ffmpeg/); assert.deepEqual([ia.status, ib.status, ic.status], ["annule", "annule", "erreur"]);
  ic.retry!(); await tick(); assert.equal(ic.status, "rendu"); release!(); await tick(); assert.equal(ic.status, "termine");
});
