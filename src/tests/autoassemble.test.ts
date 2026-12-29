import { mem } from "./storage";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { blankPreset, defaultAuto, type MontagePreset } from "../montage";
import { createPreset, savePreset, setFavorite, getPreset } from "../presetstore";
import { autoAssemble, Cancelled, clipFingerprint, planKey, presetVersion, stable, validateClip, type Deps, type MediaInfo } from "../autoassemble";
import { renderKey } from "../renderqueue";

const info: MediaInfo = { size: 1000, mtime: 5, duration: 60, width: 1920, height: 1080, fps: 60, audio: true };
const kill = (t: number, kind = "kill") => ({ kind, video_time: t, mine: true });
const clip = (events = [kill(20), kill(40, "multikill")]) => ({ id: "c", video: "C:\\v\\c.mp4", champion: "Sylas", events });
let count: Record<string, number>, media: MediaInfo;
const deps = (o: Partial<Deps> = {}): Deps => ({
  probe: async () => media, readEvents: async () => { count.read++; return []; }, sound: async () => { count.sound++; return [[2, 10], [15, 30]]; },
  labelOf: (_c, e) => (e.kind === "multikill" ? "Double kill" : "Kill"), fxDef: () => ({ len: 0.5, a: 0.2, lo: 0, hi: 1 }), transOk: () => true,
  store: { get: k => mem.get(k) ?? null, set: (k, v) => { mem.set(k, v); } }, ...o });
const make = (f: (p: MontagePreset) => void = () => {}) => { const p = blankPreset("P"); f(p); return createPreset(p)!.id; };
beforeEach(() => { mem.clear(); count = { read: 0, sound: 0 }; media = { ...info }; });

test("empreinte et cle : deterministes, sensibles au fichier, a la recette et aux moments", () => {
  const p = blankPreset("A"), f = clipFingerprint("C:\\A.mp4", info), k = planKey(f, p, []);
  assert.equal(f, clipFingerprint("c:\\a.MP4", info)); assert.notEqual(f, clipFingerprint("C:\\A.mp4", { ...info, size: 1001 })); assert.notEqual(f, clipFingerprint("C:\\A.mp4", { ...info, mtime: 6 }));
  assert.equal(k, planKey(f, structuredClone(p), [])); assert.notEqual(k, planKey(f, p, [kill(3)]));
  assert.notEqual(presetVersion(p), presetVersion({ ...p, cut: { ...p.cut, target: 20 } }));
  assert.equal(presetVersion(p), presetVersion({ ...p, name: "B", desc: "x", isFavorite: true }));
  assert.equal(stable({ b: 1, a: [{ d: 2, c: undefined }] }), stable({ a: [{ d: 2 }], b: 1 }));
  assert.notEqual(renderKey("v", info, { segs: [1] }), renderKey("v", info, { segs: [2] }));
});
test("plan : sequences exploitables, puis repris du cache ; une recette modifiee refait le plan", async () => {
  const id = make(), a = await autoAssemble(clip(), id, deps()), b = await autoAssemble(clip(), id, deps());
  assert.equal(a.cached, undefined); assert.equal(b.cached, true); assert.deepEqual(a.state, b.state); assert.equal(a.key, b.key);
  assert.ok(a.state.segs.length >= 1 && a.state.segs.every(s => s.e > s.s && s.e <= 60));
  for (const t of [20, 40]) assert.ok(a.state.segs.some(s => t >= s.s && t < s.e));
  setFavorite(id, true); assert.equal((await autoAssemble(clip(), id, deps())).cached, true);
  savePreset({ ...getPreset(id)!, cut: { ...getPreset(id)!.cut, kinds: ["multikill"] } });
  const c = await autoAssemble(clip(), id, deps()); assert.equal(c.cached, undefined); assert.ok(!c.state.segs.some(s => 20 >= s.s && 20 < s.e));
});
test("cache abime ou stockage plein : le plan est quand meme construit", async () => {
  const id = make(); mem.set("vauto:plans", "[[1,2],{oups"); assert.ok((await autoAssemble(clip(), id, deps())).state.segs.length);
  await autoAssemble(clip(), id, deps({ store: { get: () => null, set: () => { throw new Error("plein"); } } }));
});
test("video sans donnees : lecture a l'ecran ; lecture impossible : le clip court est garde", async () => {
  const id = make(), r = await autoAssemble(clip([]), id, deps({ readEvents: async () => { count.read++; return [kill(30)]; } }));
  assert.equal(count.read, 1); assert.ok(r.state.segs[0].s <= 30 && r.state.segs[0].e > 30 && r.state.segs[0].e - r.state.segs[0].s < 30);
  const bad = await autoAssemble({ ...clip([]), id: "d" }, id, deps({ readEvents: async () => { throw new Error("x"); } }));
  assert.deepEqual([bad.state.segs[0].s, bad.state.segs[0].e], [0, 60]); assert.ok(bad.notes.some(n => /illisible/.test(n)));
});
test("plans B : silences, video gardee, arret, longue partie", async () => {
  const fb = (fallback: "auto" | "whole" | "silence" | "stop") => make(p => { p.cut.target = 20; p.auto = { ...defaultAuto(), fallback }; });
  const s = await autoAssemble(clip([]), fb("silence"), deps()); assert.deepEqual(s.state.segs.map(x => [x.s, x.e]), [[2, 10], [15, 27]]); assert.equal(count.sound, 1);
  const w = await autoAssemble(clip([]), fb("whole"), deps()); assert.deepEqual(w.state.segs.map(x => [x.s, x.e]), [[0, 20]]);
  await assert.rejects(autoAssemble(clip([]), fb("stop"), deps()), /Aucun moment fort/);
  media.duration = 1800; await assert.rejects(autoAssemble(clip([]), fb("auto"), deps()), /Aucun moment fort/);
  await autoAssemble(clip(), fb("silence"), deps()); assert.equal(count.sound, 1);   // moments trouves : silences jamais cherches
});
test("validation : video vide, sans image, sans son ; preset inconnu remplace", async () => {
  const p = blankPreset("A"); p.auto = { ...defaultAuto(), fallback: "silence", loud: -14 };
  assert.throws(() => validateClip({ ...info, duration: 0 }, p), /illisible/); assert.throws(() => validateClip({ ...info, width: 0 }, p), /image/);
  const v = validateClip({ ...info, audio: false }, p); assert.equal(v.preset.auto!.loud, 0); assert.equal(v.preset.auto!.fallback, "auto"); assert.equal(v.notes.length, 2); assert.equal(p.auto.loud, -14);
  const r = await autoAssemble(clip(), "u:disparu", deps()); assert.ok(r.notes[0].includes("introuvable")); assert.equal(r.preset.id, "b:short");
});
test("rendu couleur, volume et sous-titres dans le plan ; sans recette rien ne change", async () => {
  const r = await autoAssemble(clip(), make(p => { p.auto = { ...defaultAuto(), look: "cinema", loud: -14, captions: true }; }), deps());
  assert.equal(r.state.look, "cinema"); assert.equal(r.state.loud, -14); assert.deepEqual(r.state.caps!.map(c => c.t), ["Kill", "Double kill"]); assert.ok(r.state.caps!.every(c => c.tag === "mont" && c.e <= r.stats.total + 1e-6));
  const n = await autoAssemble(clip(), make(), deps()); assert.deepEqual([n.state.look, n.state.loud, n.state.caps], ["none", 0, []]);
});
test("annulation : s'arrete entre deux etapes", async () => { let n = 0; await assert.rejects(autoAssemble(clip([]), make(), deps(), { cancelled: () => ++n > 1 }), Cancelled); });
