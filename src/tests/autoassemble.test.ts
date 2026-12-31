import { mem } from "./storage";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { applyMontage, AUTO_ID, blankPreset, BUILTIN, defaultAuto, layoutOf, planCut, sanitizePreset, type FxRule, type MEvent, type MontagePreset, type MState, type Signals, type WSeg } from "../montage";
import { edgeGain, FXD, fxBw, fxCam, fxVeil, isFx } from "../effects";
import { flashTimes } from "../casts";
import { createPreset, listPresets, savePreset, setFavorite, getPreset } from "../presetstore";
import { adaptPreset, alignToBeats, autoAssemble, Cancelled, clipFingerprint, factsOf, pickPreset, planKey, presetVersion, refineSpans, scorePreset, stable, tidyPlan, validateClip, type ClipRef, type Deps, type MediaInfo } from "../autoassemble";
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

/* ---------- effets, reperes, pilote, choix automatique ---------- */
const M = (video_time: number, kind = "kill", detail: string | null = null): MEvent => ({ kind, video_time, mine: true, detail }) as MEvent;
const inf = (o: Partial<MediaInfo> = {}): MediaInfo => ({ size: 1, mtime: 1, duration: 60, width: 1920, height: 1080, fps: 60, audio: true, ...o });
const D = (o: Partial<Deps> = {}): Deps => ({ probe: async () => inf(), readEvents: async () => [], sound: async () => [], labelOf: (_c, e) => e.kind, fxDef: k => (isFx(k) ? FXD[k] : null), transOk: () => true, store: { get: k => mem.get(k) ?? null, set: (k, v) => { mem.set(k, v); } }, ...o });
const C = (events: MEvent[], o: Partial<ClipRef> = {}): ClipRef => ({ id: "c", video: "c.mp4", champion: "Ahri", events, ...o }) as ClipRef;
const recipe = (f: (p: MontagePreset) => void): MontagePreset => { const p = blankPreset("T"); p.trans.on = false; f(p); return p; };
const texts = (p: { report?: { text: string }[] }) => (p.report ?? []).map(x => x.text).join("\n");

test("effets : bornes, courbes qui partent et finissent a zero, son qui suit les bords", () => {
  for (const [k, d] of Object.entries(FXD)) { assert.ok(d.lo <= d.a && d.a <= d.hi && d.len >= 0.3 && d.step > 0, k); if (d.b) assert.ok(d.b.lo <= d.b.def && d.b.def <= d.b.hi, k); assert.ok(d.fmt(d.a).length > 0); }
  const f = (kind: string, s = 1, e = 2, a = 1, b?: number) => ({ kind, s, e, a, b });
  assert.deepEqual(fxCam([], 1, 1080, 1920), { z: 1, dx: 0, dy: 0 }); for (const k of ["punch", "impact"]) assert.ok(Math.abs(fxCam([f(k, 1, 2, 0.3)], 2, 1080, 1920).z - 1) < 1e-9, k);
  for (let t = 1; t <= 2; t += 0.01) { const c = fxCam([f("impact", 1, 2, 0.3)], t, 1080, 1920); assert.ok(Math.abs(c.dy) <= (c.z - 1) * 1920 / 2 + 1e-9, "bord visible"); }
  assert.deepEqual([fxVeil(f("fadein"), 1), fxVeil(f("fadein"), 2), fxVeil(f("fadeout"), 1), fxVeil(f("fadeout"), 2)], [1, 0, 0, 1]);
  assert.deepEqual(fxBw(f("bw", 1, 3, 1, 1.4), 2, 10), { gray: 1, contrast: 1.4 }); assert.equal(fxBw(f("bw", 1, 3), 1, 10).gray, 0); assert.equal(fxBw(f("bw", 0, 10), 0, 10).gray, 1); assert.equal(fxBw(f("bw", 1, 3, 1, 99), 2, 10).contrast, 1.6);
  const l = [f("fadein", 0, 1), f("fadeout", 9, 10), f("fadeout", 4, 5)]; assert.deepEqual([0, 0.5, 4.5, 9.5, 10].map(t => edgeGain(l, t, 10)), [0, 0.5, 1, 0.5, 0]); assert.equal(edgeGain([{ ...l[0], off: true }], 0, 10), 1);
});
test("reperes : choc du son, musique, changement de plan, Flash ; remplacement si une mesure manque", () => {
  const st = (): MState => ({ segs: [{ s: 0, e: 60, speed: 1, zoom: 1, anim: false, tr: "cut", trd: 0.4 }], fxs: [], txts: [], aspect: "9:16", layout: "blur", kb: { on: true, scale: 100 } });
  const go = (r: Partial<FxRule>, signals?: Signals, evs = [M(10), M(30)], cut = false) => applyMontage(recipe(p => { p.cut.on = cut; p.cut.auto = false; p.cut.pre = 3; p.cut.post = 3; p.fx = [{ kind: "zout", on: "impact", len: 0.5, offsetMs: 0, ...r } as FxRule]; }), st(), { events: evs, duration: 60, champion: "", maxTotal: 180, maxSegs: 30, labelOf: () => "", fxDef: k => (isFx(k) ? FXD[k] : null), signals });
  const at = (r: ReturnType<typeof go>) => r.state.fxs.map(f => Math.round(f.s * 100) / 100);
  assert.deepEqual(at(go({}, { peaks: [10.4, 20, 31] })), [10.4, 30]); assert.deepEqual(at(go({})), [10, 30]);   // 31 est trop loin du kill
  assert.deepEqual(at(go({ on: "peak_audio" }, { peaks: [5, 5.9, 20] })), [5, 20]); assert.deepEqual(at(go({ on: "flash" }, { flashes: [7] })), [7]); assert.deepEqual(at(go({ on: "flash" })), []);
  assert.deepEqual(at(go({ on: "beat" }, { beats: [0.5, 1, 1.5, 2, 2.5, 3, 99] })), [0.5, 2.5]); assert.deepEqual(at(go({ on: "beat", cooldownMs: 500 }, { beats: [0.5, 1, 1.5] })), [0.5, 1, 1.5]);
  const r = go({ on: "beat" }, { peaks: [20] }); assert.deepEqual(at(r), [20]); assert.match(r.notes.join(), /pas de repère « le rythme de la musique », posé sur « chaque pic du son »/); assert.deepEqual(at(go({ on: "beat" })), [10, 30]); assert.deepEqual(at(go({ on: "beat", fallbackPolicy: "skip" }, { peaks: [20] })), []);
  assert.deepEqual(at(go({ on: "scene_cut" }, undefined, undefined, true)), [6]);   // deux plans de 6 s
});
test("ordre des calques, intensite et contraste bornes, limite d'effets", () => {
  const run = (fx: FxRule[], evs: MEvent[], pilot = false) => applyMontage(recipe(p => { p.cut.on = false; p.fx = fx; if (pilot) p.auto = { ...defaultAuto(), pilot }; }), { segs: [{ s: 0, e: 170, speed: 1, zoom: 1, anim: false, tr: "cut", trd: 0.4 }], fxs: [{ kind: "vig", s: 0, e: 5, a: 0.5 }], txts: [], aspect: "9:16", layout: "blur", kb: { on: true, scale: 100 } }, { events: evs, duration: 170, champion: "", maxTotal: 180, maxSegs: 30, labelOf: () => "", fxDef: k => (isFx(k) ? FXD[k] : null) });
  const r = run([{ kind: "grain", on: "whole" }, { kind: "bw", on: "kill", a: 9, b: 9, priority: 1 }, { kind: "bars", on: "whole", priority: 9 }], [M(20), M(10)]);
  assert.deepEqual(r.state.fxs.map(f => f.kind), ["vig", "grain", "bw", "bw", "bars"]); assert.deepEqual([r.state.fxs[2].a, r.state.fxs[2].b], [1, 1.6]); assert.ok(r.state.fxs[2].s < r.state.fxs[3].s); assert.equal(r.state.fxs[1].b, undefined);
  const many = Array.from({ length: 160 }, (_, i) => M(1 + i)); const k = run([{ kind: "punch", on: "kill" }], many); assert.equal(k.stats.fx, 50); assert.ok(k.crowded! > 0);
  const stack: FxRule[] = ["punch", "shake", "impact", "bw", "glitch", "mblur"].map(kind => ({ kind, on: "kill", len: 1 })); assert.equal(run(stack, [M(10)]).stats.fx, 6); const p = run(stack, [M(10)], true); assert.deepEqual([p.stats.fx, p.crowded], [3, 3]); assert.deepEqual(p.state.fxs.slice(1).map(f => f.kind), ["punch", "shake", "bw"]);
  const back = sanitizePreset(JSON.parse(JSON.stringify(recipe(x => { x.fx = [{ kind: "bw", on: "beat", b: 1.3 }]; x.auto = { ...defaultAuto(), pilot: true }; }))))!; assert.deepEqual([back.fx, back.auto!.pilot], [[{ kind: "bw", on: "beat", b: 1.3 }], true]); assert.ok(!("pilot" in sanitizePreset({ ...back, auto: { ...defaultAuto() } })!.auto!));
});
test("choix automatique : contenu, favoris compatibles, partie entiere, video verticale, recette creee", () => {
  const F = (evs: MEvent[], o = {}) => factsOf(inf(o), evs), pick = (evs: MEvent[], o = {}, l = listPresets()) => pickPreset(l, F(evs, o)).preset.id;
  assert.equal(pick([M(10, "multikill", "3"), M(12)]), "b:penta"); assert.ok(["b:short", "b:noir"].includes(pick([M(10), M(30)]))); assert.equal(pick(Array.from({ length: 14 }, (_, i) => M(60 + i * 90, i % 3 ? "kill" : "dragon")), { duration: 1800 }), "b:resume");
  const fav = (id: string) => listPresets().map(p => ({ ...p, isFavorite: p.id === id })); assert.equal(pick([M(10), M(30)], {}, fav("b:tiktok")), "b:tiktok"); assert.equal(pick([M(10, "death")], {}, fav("b:penta")), "b:noir");   // un favori sans rapport ne passe pas devant
  assert.notEqual(pick([M(10)], { width: 1080, height: 1920 }), "b:resume");
  const t = pickPreset(BUILTIN.filter(p => p.id === "b:penta"), F([M(10, "death")])); assert.deepEqual([t.preset.name, t.preset.cut.kinds.includes("death"), t.preset.auto!.pilot], ["Sur mesure", true, true]); assert.match(t.why, /recette créée/);
  assert.equal(pickPreset([], F([])).preset.auto!.fallback, "auto"); assert.ok(scorePreset(BUILTIN.find(p => p.id === "b:beat")!, F([M(1)])).score < scorePreset({ ...BUILTIN.find(p => p.id === "b:beat")!, music: { path: "a", name: "a", dur: 9, vol: 1 } }, F([M(1)])).score);
});
test("automatique de bout en bout : preset choisi, rapport, cache refait si un favori change", async () => {
  mem.clear(); const a = await autoAssemble(C([M(10), M(30)]), AUTO_ID, D({ signals: async () => ({ peaks: [10.2, 30.1] }) }));
  assert.notEqual(a.preset.id, AUTO_ID); assert.equal(a.report![0].topic, "preset"); assert.match(texts(a), /choisi/); assert.match(texts(a), /Ouverture en fondu/); assert.equal(a.state.loud, -14);
  assert.ok(a.state.fxs.some(f => f.kind === "fadein" && f.s === 0) && a.state.fxs.some(f => (f.kind === "fadeout" || f.kind === "dip") && Math.abs(f.e - a.stats.total) < 1e-6));
  const b = await autoAssemble(C([M(10), M(30)]), AUTO_ID, D()); assert.equal(b.cached, true); assert.deepEqual(b.report, a.report);
  setFavorite("b:tiktok", true); const c = await autoAssemble(C([M(10), M(30)]), AUTO_ID, D()); assert.deepEqual([c.preset.id, c.cached], ["b:tiktok", undefined]); assert.match(texts(c), /favoris/);
});
test("sans pilote, un preset d'avant donne exactement le meme montage, sans aucune mesure", async () => {
  mem.clear(); let asked = 0; const d = D({ signals: async () => { asked++; return {}; }, beats: async () => { asked++; return []; } });
  const p = await autoAssemble(C([M(10), M(30)]), "b:short", d); assert.equal(asked, 0); assert.equal(p.state.loud, 0); assert.deepEqual([...new Set(p.state.fxs.map(f => f.kind))], ["punch"]);
  const direct = applyMontage(BUILTIN[0], { segs: [{ s: 0, e: 60, speed: 1, zoom: 1, anim: false, tr: "fade", trd: 0.4 }], fxs: [], txts: [], caps: [], look: "none", loud: 0, aspect: "9:16", layout: "blur", kb: { on: true, scale: 100 } }, { events: [M(10), M(30)], duration: 60, champion: "Ahri", maxTotal: 180, maxSegs: 30, labelOf: e => e.kind, fxDef: k => (isFx(k) ? FXD[k] : null) });
  assert.deepEqual(p.state.segs, direct.state.segs); assert.deepEqual(p.state.fxs, direct.state.fxs);
});
test("pilote : une mesure en panne ne bloque rien ; recette de l'utilisateur jamais modifiee", async () => {
  mem.clear(); const src = recipe(p => { p.auto = { ...defaultAuto(), pilot: true }; p.music = { path: "m.mp3", name: "m", dur: 100, vol: 0.5 }; p.fx = [{ kind: "punch", on: "beat" }]; }), before = JSON.stringify(src);
  const err = console.error; console.error = () => {}; const r = await autoAssemble(C([M(10), M(30)]), src, D({ signals: async () => { throw new Error("x"); }, beats: async () => { throw new Error("y"); } })); console.error = err;
  assert.match(texts(r), /Son et plans non mesurés/); assert.match(texts(r), /Musique non analysée/); assert.equal(r.state.fxs.filter(f => f.kind === "punch").length, 2); assert.equal(JSON.stringify(src), before);
  const silent = await autoAssemble(C([M(10)], { video: "s.mp4" }), src, D({ probe: async () => inf({ audio: false }) })); assert.equal(silent.state.loud, 0);
});
test("pilote : aucun moment connu, passages choisis d'apres le son ; sinon video gardee", async () => {
  mem.clear(); const r = await autoAssemble(C([]), AUTO_ID, D({ signals: async () => ({ peaks: [20, 45] }) })); assert.match(texts(r), /pics du son/); assert.deepEqual(r.state.segs.map(s => [s.s, s.e]), [[17.5, 22], [42.5, 47]]);
  mem.clear(); const w = await autoAssemble(C([]), AUTO_ID, D()); assert.equal(w.state.segs.length, 1); assert.equal(w.state.segs[0].s, 0);
});
test("rythme : marges resserrees quand il y a trop de moments ; image jamais etiree", () => {
  const evs = Array.from({ length: 9 }, (_, i) => M(20 + i * 30)), out: string[] = [], src = recipe(p => { p.cut.target = 45; p.auto = { ...defaultAuto(), pilot: true }; }), say = (_t: string, x: string) => out.push(x);
  const p = adaptPreset(src, factsOf(inf({ duration: 400 }), evs), evs, say, k => (isFx(k) ? FXD[k] : null)); assert.equal(p.cut.auto, false); assert.ok(p.cut.pre < 6); assert.match(out.join("\n"), /marges resserrées/); assert.equal(src.cut.auto, true);
  assert.ok(planCut(p.cut, evs, 400, [0, 400], 180, 30).moments > planCut(src.cut, evs, 400, [0, 400], 180, 30).moments);
  const wide = recipe(x => { x.format = { on: true, aspect: "16:9", layout: "center" }; }); assert.equal(adaptPreset(wide, factsOf(inf({ width: 1080, height: 1920 }), []), [], say, () => null).format.layout, "blur"); assert.equal(adaptPreset(wide, factsOf(inf(), []), [], say, () => null).format.layout, "center"); assert.equal(adaptPreset(recipe(() => {}), factsOf(inf({ width: 1080, height: 1920 }), []), [], say, () => null).format.layout, "center");
});
test("coupes : plans vides, bords noirs, plans courts, creux du son ; un moment n'est jamais perdu", () => {
  const out: string[] = [], say = (_t: string, x: string) => out.push(x), env: [number, number[]][] = [[0, Array.from({ length: 1200 }, (_, i) => (i === 76 || i === 270 ? -50 : -20))]];   // calme a 3,8 s et 13,5 s
  assert.deepEqual(refineSpans([[0, 5], [10, 20], [30, 40]], { black: [[0, 4.9], [30, 32]], freeze: [[17.5, 25]] }, [15, 36], 60, say), [[10, 17.5], [32, 40]]); assert.match(out.join("\n"), /1 plan noir ou figé écarté/);
  assert.deepEqual(refineSpans([[4, 13]], { env }, [8], 60, say).map(x => x.map(y => Math.round(y * 100) / 100)), [[3.8, 13.5]]); assert.deepEqual(refineSpans([[4, 13]], {}, [8], 60, say), [[4, 13]]);
  const [s] = refineSpans([[10, 10.6]], {}, [10.3], 60, say); assert.ok(Math.abs(s[1] - s[0] - 1.5) < 1e-9);
  const [k] = refineSpans([[10, 20]], { black: [[9, 14.9]] }, [15], 60, say); assert.ok(k[0] <= 15 && k[1] >= 15);
});
test("coupes calees sur la musique : 0,35 s au plus, jamais sur un moment", () => {
  const sg = (s: number, e: number): WSeg => ({ s, e, speed: 1, zoom: 1, anim: false, tr: "cut", trd: 0.4 }), a = [sg(0, 5.2), sg(20, 25), sg(40, 45)];
  assert.equal(alignToBeats(a, [5, 10.6], [2, 22], 60), 1); assert.equal(a[0].e, 5); assert.equal(a[1].e, 25); assert.equal(layoutOf(a).starts[1], 5);
  const b = [sg(0, 5.2), sg(20, 25)]; assert.equal(alignToBeats(b, [5], [4.8], 60), 0); assert.equal(b[0].e, 5.2); assert.equal(alignToBeats(b, [], [], 60), 0);
});
test("dernier controle : valeurs impossibles corrigees", () => {
  const st: MState = { segs: [{ s: -1, e: 5, speed: 1, zoom: 1, anim: false, tr: "cut", trd: 0.4 }, { s: NaN, e: 9, speed: 1, zoom: 1, anim: false, tr: "cut", trd: 0.4 }, { s: 8, e: 99, speed: 1, zoom: 1, anim: false, tr: "cut", trd: 0.4 }], fxs: [{ kind: "bw", s: -2, e: 3, a: 1 }, { kind: "bw", s: 50, e: 60, a: 1 }, { kind: "bw", s: NaN, e: 1, a: 1 }], txts: [], aspect: "9:16", layout: "blur", kb: { on: true, scale: 100 } };
  assert.ok(tidyPlan(st, 10) >= 5); assert.deepEqual(st.segs.map(s => [s.s, s.e]), [[0, 5], [8, 10]]); assert.deepEqual(st.fxs.map(f => [f.s, f.e]), [[0, 3]]); assert.equal(tidyPlan(st, 10), 0);
});
test("sort Flash : touche trouvee d'apres les sorts, lecture de l'ecran d'abord, appuis en recharge ecartes", () => {
  const g = { champion: "Ahri", loadout: { spell_d: "SummonerDot", spell_f: "SummonerFlash" }, inputs: [{ t: 5, k: "F" }, { t: 6, k: "F" }, { t: 50, k: "F" }, { t: 7, k: "D" }] };
  assert.deepEqual(flashTimes(g), [5]); assert.deepEqual(flashTimes(g, { casts: [{ t: 50.1, k: "F" }, { t: 51, k: "D" }], spans: [[40, 60]] }), [5, 50.1]); assert.deepEqual(flashTimes({ ...g, loadout: undefined }), []);
});
