import { mem, disk } from "./storage";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FXD, isFx } from "../effects";
import { applyMontage, blankPreset, sanitizePreset, type FxDefLite, type FxRule, type MEvent } from "../montage";
import { anchorIssues, compilePrompt, describeRules, EXAMPLES, removeRule, ruleId, validateDraft, type Catalog } from "../promptpreset";
import { createPreset, getPreset, listPresets, savePreset, setFavorite } from "../presetstore";
import { autoAssemble, presetVersion, type Deps } from "../autoassemble";

const F: Record<string, [number, number, number, number]> = { punch: [0.7, 0.18, 0.04, 0.5], zin: [2.5, 0.3, 0.05, 0.8], zout: [2.5, 0.3, 0.05, 0.8], shake: [0.6, 0.012, 0.004, 0.04], flash: [0.3, 0.9, 0.2, 1], dip: [1, 1, 0.3, 1], vig: [3, 0.7, 0.1, 1], bars: [3, 2.33, 1.6, 3.6], glitch: [0.4, 0.012, 0.004, 0.04] };
const fx = (k: string): FxDefLite | null => (F[k] ? { len: F[k][0], a: F[k][1], lo: F[k][2], hi: F[k][3] } : null), cat: Catalog = { fx, trans: k => ["fade", "hblur", "fadeblack"].includes(k) };
const C = (s: string) => compilePrompt(s, cat), rules = (s: string) => C(s).preset.fx.map(r => `${r.kind}>${r.on}${r.offsetMs !== undefined ? "@" + r.offsetMs : ""}`);
beforeEach(() => { mem.clear(); disk.full = false; });

test("« zoom et flash après chaque kill » : deux règles ancrées, complètes, sans avertissement", () => {
  const d = C("Crée un preset qui ajoute un zoom et un flash après chaque kill");
  assert.deepEqual(d.preset.fx, [{ kind: "punch", on: "kill", offsetMs: 0, fallbackPolicy: "skip" }, { kind: "flash", on: "kill", offsetMs: 0, fallbackPolicy: "skip" }]);
  assert.ok(d.understood); assert.deepEqual(d.issues, []); assert.equal(d.preset.name, "Zoom punch + Flash · Kills"); assert.ok(d.preset.cut.kinds.includes("kill"));
  assert.deepEqual(C("CREE UN PRESET QUI AJOUTE UN ZOOM ET UN FLASH APRES CHAQUE QUILLE").preset.fx, d.preset.fx);   // dictee sans accents ni « kill »
  assert.deepEqual(d.preset.fx, C("Crée un preset qui ajoute un zoom et un flash après chaque kill").preset.fx);
});
test("qui va avec quoi : ordre, virgules, plusieurs moments, négation", () => {
  assert.deepEqual(rules("Après chaque kill, un zoom et un flash sur les multikills"), ["punch>kill@0", "flash>multikill"]);
  assert.deepEqual(rules("après chaque kill un zoom, après chaque mort un flash et à la fin un fondu au noir"), ["punch>kill@0", "flash>death@0", "dip>end"]);
  assert.deepEqual(rules("un tremblement sur chaque kill et chaque mort"), ["shake>kill", "shake>death"]);
  assert.deepEqual(rules("zoom, flash, glitch après chaque kill"), ["punch>kill@0", "flash>kill@0", "glitch>kill@0"]);
  assert.deepEqual(rules("un zoom après chaque kill mais pas de flash"), ["punch>kill@0"]); assert.deepEqual(rules("une vignette et un flash sur chaque dragon"), ["vig>objective", "flash>objective"]);
  assert.deepEqual(rules("un flash sur chaque kill et une vignette"), ["flash>kill", "vig>whole"]);
});
test("décalage, durée, intensité, délai, priorité, plan B", () => {
  const r = C("un gros zoom de 40 % pendant 1 seconde et un flash 0,5 s après chaque kill, au maximum une fois toutes les 10 secondes, priorité haute").preset.fx;
  assert.deepEqual([r[0].a, r[0].len, r[0].offsetMs, r[0].cooldownMs, r[0].priority], [0.4, 1, 500, 10000, 8]); assert.equal(r[1].len, undefined); assert.equal(r[1].offsetMs, 500);
  assert.equal(C("un flash une seconde avant chaque dragon").preset.fx[0].offsetMs, -1000); assert.equal(C("un flash de 0,5 s après chaque kill").preset.fx[0].len, 0.5); assert.equal(C("un flash de 0,5 s après chaque kill").preset.fx[0].offsetMs, 0);
  assert.equal(C("un zoom puis un flash après chaque kill").preset.fx[1].offsetMs, 700);
  assert.equal(C("un flash sur chaque kill, s'il n'y a pas de kill mets-le au début").preset.fx[0].fallbackPolicy, "start");
  assert.equal(C("un ralenti sur chaque kill, s'il n'y a aucun kill garde la vidéo").preset.auto!.fallback, "whole");
});
test("recette générale : format, durée, découpe, transitions, couleur, son", () => {
  const p = C("Garde mes multikills au ralenti avec un tremblement, 30 secondes max, format TikTok").preset;
  assert.deepEqual([p.cut.kinds, p.cut.target, p.format.aspect, p.speed.on, p.speed.kinds, p.fx.map(f => f.on)], [["multikill"], 30, "9:16", true, ["multikill"], ["multikill"]]);
  const q = C("Résumé YouTube de mes kills et objectifs, transitions en fondu au noir, volume normalisé, noir et blanc, garde 5 secondes avant et 2 secondes après").preset;
  assert.deepEqual([q.format.aspect, q.trans.kind, q.auto!.loud, q.auto!.look, q.cut.auto, q.cut.pre, q.cut.post], ["16:9", "fadeblack", -14, "nb", false, 5, 2]);
  assert.equal(C("un flash sur chaque kill sans transition").preset.trans.on, false); assert.equal(C("un flash sur chaque kill, 40 secondes").preset.cut.target, 40);
});
test("phrases naturelles", () => {
  assert.deepEqual(rules("ajoute un flash quand je meurs"), ["flash>death"]); assert.deepEqual(rules("zoom sur les kills flash sur les morts"), ["punch>kill", "flash>death"]); assert.deepEqual(rules("add a zoom and a flash after every kill"), ["punch>kill@0", "flash>kill@0"]);
  assert.equal(C("montage de 1 minute 30 avec mes kills").preset.cut.target, 90); assert.equal(C("un zoom sur les kills de 0.5 seconde").preset.fx[0].len, 0.5);
  const s = C("des sous-titres sur mes kills").preset; assert.deepEqual([s.auto!.captions, s.title.on], [true, false]);
  const g = C("speed ramp sur les kills et glitch en transition"); assert.deepEqual([g.preset.speed.mode, g.preset.trans.on, g.preset.fx.length, g.issues[0].code], ["ramp", true, 0, "non-gere"]);
  const m = C("un flash à chaque kill, et garde aussi mes morts").preset; assert.ok(m.cut.kinds.includes("death")); assert.equal(C("sans flash").understood, false); assert.equal(C("un preset qui s'appelle le Boss avec un flash sur les kills").preset.name, "le Boss");
  assert.deepEqual(C("un flash à chaque kill et un zoom sur chaque mort").preset.cut.kinds, ["kill", "multikill", "death"]);
  const t = performance.now(); for (const x of ["si aucun ", "toutes les ", "12 s avant, ", "\" « ", "zoom et ", "video de "]) C(x.repeat(150)); assert.ok(performance.now() - t < 1500);   // aucune phrase ne bloque l'application
});
test("nom et favori dits dans la demande", () => {
  const d = C("un flash sur mes kills, nomme-le « Mes Pentas » et mets-le en favori"); assert.deepEqual([d.preset.name, d.named, d.favorite], ["Mes Pentas", true, true]);
  assert.deepEqual([C("appelle-le Rage et mets un shake sur mes kills").preset.name, C("un flash sur mes kills").named], ["Rage", false]); assert.equal(C("un preset nommé Épée qui met un flash sur mes kills").preset.name, "Épée");
});
test("avertit au lieu de deviner : ambigu, hors bornes, non géré, incompris, vide", () => {
  const w = (s: string) => C(s).issues.map(i => i.code); assert.deepEqual(w("un zoom"), ["ambigu"]); assert.deepEqual(w("un zoom de 200 % après chaque kill"), ["borne"]); assert.equal(C("un zoom de 200 % après chaque kill").preset.fx[0].a, 0.5);
  assert.deepEqual(w("un zoom après chaque kill avec de la musique"), ["non-gere"]); assert.match(C("un zoom après chaque kill et un dinosaure").issues[0].text, /dinosaure/); assert.ok(w("un flash toutes les 5 secondes").includes("ambigu"));
  for (const s of ["", "   ", "bonjour ça va", "?!…", "🔥🔥"]) assert.equal(C(s).understood, false, s);
  for (const s of [...EXAMPLES, "<img src=x onerror=alert(1)> flash kill", "kill ".repeat(500), "zoom ".repeat(300), "\u0000 après après kill flash 999999999 secondes", "e\u0301clair après chaque kill"]) { const d = C(s); assert.deepEqual(sanitizePreset(d.preset), d.preset); assert.ok(d.preset.fx.length <= 12); }
  for (const s of EXAMPLES) assert.deepEqual(C(s).issues.filter(i => i.level === "warn"), [], s);
});
test("validation stricte : bornes, types, effet et transition inconnus, anchorEvent accepté", () => {
  const raw = { ...blankPreset("X"), trans: { on: true, kind: "zzz", dur: 0.4 }, fx: [{ kind: "flash", anchorEvent: "death", a: 99, len: 900, offsetMs: 1e9, cooldownMs: -5, priority: 7.6, fallbackPolicy: "boom" }, { kind: "bombe", on: "kill" }, { kind: "flash", on: "kill", offsetMs: "1", cooldownMs: NaN }] };
  const v = validateDraft(raw, cat); assert.deepEqual(v.preset!.fx, [{ kind: "flash", on: "death", a: 1, len: 30, offsetMs: 10000, cooldownMs: 0, priority: 8 }, { kind: "flash", on: "kill" }]); assert.equal(v.preset!.trans.kind, "fade"); assert.equal(v.issues.length, 2);
  for (const bad of [null, 5, "x", {}, { name: "" }]) assert.equal(validateDraft(bad, cat).preset, null);
});
test("vidéo sans le moment demandé : prévenu", () => {
  const p = C("un flash après chaque kill").preset; assert.equal(anchorIssues(p, { kill: 3 }).length, 0); assert.equal(anchorIssues(p, { death: 1 })[0].level, "warn"); assert.equal(anchorIssues(p, null)[0].level, "info");
});
test("aperçu : règles demandées d'abord, chacune retirable", () => {
  const d = C("un zoom et un flash après chaque kill, format carré"), v = describeRules(d.preset, d.asked, cat); assert.deepEqual(v.filter(x => x.asked).map(x => x.title), ["Zoom punch juste après chaque kill", "Flash juste après chaque kill", "Format 1:1"]); assert.ok(v.some(x => !x.asked));
  assert.equal(new Set(v.map(x => x.id)).size, v.length); for (const r of v) assert.ok(!describeRules(removeRule(d.preset, r.id), [], cat).some(x => x.id === r.id), r.id);
});

/* moteur : les nouveaux champs d'ancrage */
const ev = (t: number, kind = "kill"): MEvent => ({ kind, video_time: t, mine: true });
const run = (r: FxRule[], events: MEvent[]) => { const p = blankPreset("T"); p.cut.on = false; p.trans.on = false; p.fx = r; return applyMontage(p, { segs: [{ s: 0, e: 60, speed: 1, zoom: 1, anim: false, tr: "cut", trd: 0.4 }], fxs: [], txts: [], aspect: "9:16", layout: "blur", kb: { on: true, scale: 100 } }, { events, duration: 60, champion: "", maxTotal: 180, maxSegs: 30, labelOf: () => "", fxDef: fx }); };
const at = (r: ReturnType<typeof run>) => r.state.fxs.map(f => +f.s.toFixed(2));
test("moteur : décalage, délai, priorité, plan B ; règle d'avant inchangée", () => {
  const k = [ev(10), ev(13), ev(30)], flash = (o: Partial<FxRule>): FxRule => ({ kind: "flash", on: "kill", ...o });
  assert.deepEqual(at(run([flash({})], k)), [9.95, 12.95, 29.95]); assert.deepEqual(at(run([flash({ offsetMs: 0 })], k)), [10, 13, 30]); assert.deepEqual(at(run([flash({ offsetMs: -1000 })], k)), [9, 12, 29]);
  assert.deepEqual(at(run([flash({ offsetMs: 0, cooldownMs: 5000 })], k)), [10, 30]); assert.deepEqual(at(run([flash({ offsetMs: 5000 })], [ev(58)])), []);   // hors du montage
  const two = [flash({ offsetMs: 0 }), { kind: "flash", on: "multikill", offsetMs: 0, a: 1 } as FxRule], evs = [ev(10), ev(10.1, "multikill")]; assert.equal(run(two, evs).state.fxs.length, 1);   // deux flashs colles : un seul (securite visuelle)
  two[1].priority = 6; assert.deepEqual(run(two, evs).state.fxs.map(f => f.a), [1]);
  assert.deepEqual(at(run([flash({ fallbackPolicy: "start" })], [])), [0]); const none = run([flash({ fallbackPolicy: "skip" })], []); assert.equal(none.state.fxs.length, 0); assert.match(none.notes[0], /Kills/); assert.deepEqual(run([flash({})], []).notes, []);
});
test("enregistré : visible dans la liste commune, favori en tête, nouvelle empreinte à chaque changement, utilisable par l'auto-montage", async () => {
  const d = C("un zoom et un flash après chaque kill, mets-le en favori"), p = createPreset(d.preset)!; setFavorite(p.id, d.favorite);
  assert.equal(listPresets()[0].id, p.id); assert.equal(getPreset(p.id)!.isFavorite, true); assert.deepEqual(getPreset(p.id)!.fx, d.preset.fx);
  const v0 = presetVersion(getPreset(p.id)!), c = structuredClone(p); c.fx[0].cooldownMs = 3000; savePreset(c); assert.notEqual(presetVersion(getPreset(p.id)!), v0); savePreset({ ...p, name: "Autre nom" }); assert.equal(presetVersion(getPreset(p.id)!), v0);
  const deps: Deps = { probe: async () => ({ size: 1, mtime: 1, duration: 60, width: 1920, height: 1080, fps: 60, audio: true }), readEvents: async () => [], sound: async () => [], labelOf: () => "Kill", fxDef: fx, transOk: () => true, store: { get: k => mem.get(k) ?? null, set: (k, v) => { mem.set(k, v); } } };
  const clip = { id: "c", video: "c.mp4", champion: "Sylas", events: [ev(20)] }, a = await autoAssemble(clip, p.id, deps); assert.deepEqual(a.state.fxs.map(f => f.kind), ["punch", "flash"]);
  assert.equal((await autoAssemble(clip, p.id, deps)).cached, true); savePreset(c); assert.equal((await autoAssemble(clip, p.id, deps)).cached, undefined);
  assert.equal(ruleId(d.preset.fx[0]), "fx:punch:kill:0");
});
test("nouveaux effets et repères : noir et blanc local ou global, rythme, pics du son, sort Flash, pilote", () => {
  const all = { fx: (k: string) => (isFx(k) ? FXD[k] : null), trans: () => true }, L = (t: string) => { const d = compilePrompt(t, all); return [d.preset.fx.map(f => `${f.kind}@${f.on}`).join(), d.preset.auto?.look ?? "none", !!d.preset.auto?.pilot, d.issues.filter(i => i.level === "warn").length]; };
  assert.deepEqual(L("noir et blanc sur chaque mort pendant 2 secondes et un zoom sur chaque kill"), ["bw@death,punch@kill", "none", false, 0]); assert.deepEqual(L("à chaque mort, passe en noir et blanc"), ["bw@death", "none", false, 0]);
  assert.deepEqual(L("tout en noir et blanc, format vertical"), ["", "nb", false, 0]); assert.deepEqual(L("un zoom punch sur le rythme de la musique et un flash sur chaque multikill"), ["punch@beat,flash@multikill", "none", false, 0]);
  assert.deepEqual(L("un coup d'impact sur chaque pic du son, pilote auto"), ["impact@peak_audio", "none", true, 0]); assert.deepEqual(L("un tremblement quand j'utilise mon sort flash"), ["shake@flash", "none", false, 0]);
  assert.deepEqual(L("grain de pellicule, aberration chromatique, ouverture en fondu et fermeture en fondu"), ["grain@whole,chroma@whole,fadein@start,fadeout@end", "none", false, 0]);
});
