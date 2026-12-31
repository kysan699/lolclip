import { mem, disk } from "./storage";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { allPresets, blankPreset, BUILTIN, sanitizePreset, shareable, type MontagePreset } from "../montage";
import { crc32, deflateRawSync } from "node:zlib";
import { presetVersion } from "../autoassemble";
import { decodePreset, encodePreset, findClash, MAX_CODE, type Decoded } from "../presetcode";
import { choosePreset, chosenPreset, createPreset, deletePreset, duplicatePreset, getPreset, listPresets, onPresets, savePreset, setFavorite, setOpenPreset } from "../presetstore";

beforeEach(() => { mem.clear(); disk.full = false; });

test("creer, modifier, supprimer : la liste de Montage suit", () => {
  const p = createPreset({ ...blankPreset("Mon preset") })!; assert.ok(p);
  assert.ok(allPresets().some(x => x.id === p.id));
  assert.equal(savePreset({ ...p, name: "Renommé" })!.id, p.id);
  assert.equal(allPresets().find(x => x.id === p.id)!.name, "Renommé");
  assert.equal(listPresets().length, BUILTIN.length + 1);
  assert.equal(deletePreset(p.id), true); assert.equal(getPreset(p.id), null); assert.equal(deletePreset(p.id), false);
});
test("favoris en premier, integres compris, jamais ecrits dans le preset", () => {
  const p = createPreset(blankPreset("Z"))!, last = BUILTIN[BUILTIN.length - 1].id;
  setFavorite(p.id, true); setFavorite(last, true);
  assert.deepEqual(listPresets().slice(0, 2).map(x => x.id).sort(), [p.id, last].sort());
  savePreset(getPreset(p.id)!); assert.ok(!mem.get("vmont")!.includes("isFavorite")); assert.equal(getPreset(p.id)!.isFavorite, true);
  setFavorite(last, false); assert.equal(getPreset(last)!.isFavorite, false);
});
test("supprimer oublie favori, ouverture automatique et choix du montage auto", () => {
  const p = createPreset(blankPreset("X"))!; setFavorite(p.id, true); choosePreset(p.id); setOpenPreset(p.id); assert.equal(chosenPreset().id, p.id);
  deletePreset(p.id);
  assert.equal(mem.get("vmont:auto"), undefined); assert.equal(chosenPreset().id, BUILTIN[0].id); assert.ok(!mem.get("vmont:fav")!.includes(p.id));
});
test("un preset integre n'est ni supprime ni ecrase", () => {
  assert.equal(deletePreset("b:short"), false);
  const c = savePreset({ ...getPreset("b:short")!, name: "Perso" })!; assert.notEqual(c.id, "b:short"); assert.equal(getPreset("b:short")!.name, "Short kills");
  assert.match(duplicatePreset("b:short")!.name, /copie/);
});
test("les abonnes sont prevenus, puis plus apres desabonnement", () => {
  let n = 0; const off = onPresets(() => n++); const p = createPreset(blankPreset("A"))!; setFavorite(p.id, true); savePreset(p); deletePreset(p.id); assert.equal(n, 4); off(); createPreset(blankPreset("B")); assert.equal(n, 4);
});
test("stockage refuse, recette invalide, limite de 40", () => {
  assert.equal(createPreset({ name: "" }), null); assert.equal(createPreset(null), null);
  const e = createPreset(blankPreset("E"))!; disk.full = true; assert.equal(createPreset(blankPreset("A")), null); assert.equal(savePreset({ ...e, name: "Autre" }), null); assert.equal(deletePreset(e.id), false); disk.full = false; assert.equal(getPreset(e.id)!.name, "E"); deletePreset(e.id);
  for (let i = 0; i < 40; i++) assert.ok(createPreset(blankPreset("P" + i))); assert.equal(createPreset(blankPreset("41")), null);
});
test("presets d'avant : relus a l'identique, sans recette ajoutee ; recette bornee", () => {
  const old = { ...blankPreset("Ancien") }; mem.set("vmont", JSON.stringify([old]));
  assert.deepEqual(allPresets().find(x => x.id === old.id), old);
  assert.equal(sanitizePreset(old)!.auto, undefined);
  const a = sanitizePreset({ ...old, auto: { fallback: "x", silence: { db: 5, min: 99 }, look: "zz", loud: -99, captions: 1 } })!.auto!;
  assert.deepEqual(a, { fallback: "auto", silence: { db: -10, min: 10 }, look: "none", loud: -30, captions: false });
});

/* ---------- code de preset (presetcode.ts) ---------- */
const ok = async (t: string) => { const d = await decodePreset(t); assert.ok(d.ok, d.ok ? "" : d.text); return d as Decoded; };
const why = async (t: string) => { const d = await decodePreset(t); return d.ok ? "ok" : d.code; };
const rich = (): MontagePreset => ({ ...blankPreset("Édit de l'été 🔥"), desc: "Zooms & flashs", cut: { ...blankPreset().cut, pre: 4.5, kinds: ["kill"] },
  fx: [{ kind: "flash", on: "kill", offsetMs: 2000, cooldownMs: 1500, priority: 7, fallbackPolicy: "skip" }, { kind: "shake", on: "multikill", len: 0.8, a: 0.5 }],
  auto: { fallback: "whole", silence: { db: -35, min: 0.8 }, look: "vif", loud: -14, captions: true } });

test("aller-retour exact : tous les presets integres et un preset complet", async () => {
  for (const p of [...BUILTIN, rich()]) {
    const code = await encodePreset(p), d = await ok(code);
    assert.equal(presetVersion(d.preset), presetVersion(shareable(p) as MontagePreset), p.name);
    assert.deepEqual([d.preset.name, d.preset.ico, d.preset.desc, d.notes, d.favorite], [p.name, p.ico, p.desc, [], false]);
    assert.match(code, /^LCP1![A-Za-z0-9+-]+![0-9A-Z]{7}$/); assert.ok(code.length < 700, `${p.name} : ${code.length}`);
  }
});
test("code fige : un code deja partage doit toujours se lire", async () => {
  // si ce test casse, les codes deja envoyes par les utilisateurs ne marchent plus : augmenter CODE_VERSION au lieu de changer BASE
  const d = await ok("LCP1!PY9BTsMwFESvEs0CNr9VCo1A-w5IrKm6cG1HteL4R7FDqSofgD17Vix6jlyIIyBTyupL82fmaU4YwScE1Vsw5nfjUmVs5W-nc5rP1ffnxxcIxkYNxotIH6ubqvUq7iMIekol3blgIniDznmPLWEYLXi9bDKhfQNvLhYwfpMgSABf3ARp22jTUwTf1XVN0CLeyCEUZdUUZRidjC4dwQ+EVnm-U7p7Fu-0EYzYuQGZ-hlxrzp7ZfSTT+4P5G0A18tHgiq3yVuCmpKUCddWMA578SUfnbdB2-I1O-DiviH07lKRCV6kuF9dW6plMuDFak3QakhOQgSncbI55x8!11AG48R"); assert.equal(presetVersion(d.preset), presetVersion(rich())); assert.equal(d.preset.name, "Édit de l'été 🔥");
});
test("ni musique, ni chemin du PC, ni identifiant ; l'etoile seulement sur demande", async () => {
  const p = { ...rich(), isFavorite: true, music: { path: "C:\\Users\\Moi\\son.mp3", name: "son.mp3", dur: 60, vol: 0.5 } };
  const d = await ok(await encodePreset(p)); assert.equal(d.preset.music, undefined); assert.equal(d.favorite, false); assert.notEqual(d.preset.id, p.id);
  assert.match(d.notes.join(), /musique/); assert.ok(!JSON.stringify(d).includes("Users"));
  assert.equal((await ok(await encodePreset(p, { favorite: true }))).favorite, true);
});
test("colle depuis une messagerie : texte autour, retours a la ligne, accents graves", async () => {
  const c = await encodePreset(rich());
  for (const t of [`Tiens : ${c} dis-moi !`, "```\n" + c + "\n```", c.replace(/(.{40})/g, "$1\r\n"), `  ${c.slice(0, 20)}\u200b${c.slice(20)}  `]) assert.equal((await ok(t)).preset.name, rich().name);
});
test("refus propre : vide, autre texte, coupe, abime, version future, trop long", async () => {
  const c = await encodePreset(rich());
  assert.equal(await why("  "), "vide"); assert.equal(await why("n'importe quoi"), "inconnu"); assert.equal(await why("LCP0!abc!0000000"), "inconnu");
  for (const n of [6, 30, c.length - 9, c.length - 1]) assert.equal(await why(c.slice(0, n)), "coupe", String(n));
  assert.equal(await why(c.replace("LCP1", "LCP2")), "recent");
  assert.equal(await why("x".repeat(40_000)), "long");
  for (let i = 5; i < c.length - 8; i += 7) assert.equal(await why(c.slice(0, i) + (c[i] === "A" ? "B" : "A") + c.slice(i + 1)), "abime", String(i));
  assert.equal(await why(c.toLowerCase()), "inconnu");
  assert.equal(await why("{\"cut\":"), "coupe"); assert.equal(await why("{\"a\":1}"), "inconnu");
});
/** Fabrique un code au controle juste, mais au contenu choisi. Ecrit sans presetcode.ts, expres. */
async function forge(body: unknown): Promise<string> {
  const h = "LCP1!" + deflateRawSync(Buffer.from(typeof body === "string" ? body : JSON.stringify(body))).toString("base64").replace(/=+$/, "").replace(/\//g, "-"); return `${h}!${crc32(h).toString(36).toUpperCase().padStart(7, "0")}`;
}
test("schema strict : types faux refuses, bornes et regles inconnues signalees", async () => {
  for (const r of [{}, { name: 5 }, { name: "a", cut: { pre: "6" } }, { name: "a", cut: [] }, { name: "a", fx: {} }, { name: "a", fx: [{ kind: 1, on: "kill" }] }, { name: "a", v: 9 }, { name: "a", cut: { kinds: [1] } }, { name: "a", fx: Array(41).fill({ kind: "flash", on: "kill" }) }]) assert.equal(await why(await forge({ r })), "invalide", JSON.stringify(r).slice(0, 60));
  for (const b of ["pas du json", "[]", "null", { r: 3 }]) assert.equal(await why(await forge(b)), "invalide");
  const d = await ok(await forge({ r: { name: "a", cut: { pre: 9999 }, zoom: { z1: 50 }, fx: [{ kind: "flash", on: "pentakill" }, { kind: "flash", on: "kill", offsetMs: 9e9 }] } }));
  assert.equal(d.preset.cut.pre, 60); assert.equal(d.preset.zoom.z1, 3); assert.deepEqual(d.preset.fx.map(f => f.on), ["kill"]);
  assert.match(d.notes.join(" "), /1 règle non reconnue/); assert.match(d.notes.join(" "), /2 valeurs hors limites/);
  const x = await ok(await forge('{"r":{"name":"a","__proto__":{"pollue":1},"constructor":{"prototype":{"pollue":1}}}}')); assert.equal(({} as Record<string, unknown>).pollue, undefined); assert.ok(!("pollue" in x.preset));
});
test("une bombe de decompression est arretee", async () => {
  const c = await forge({ r: { name: "a", desc: "a".repeat(3_000_000) } }); assert.ok(c.length < MAX_CODE); assert.equal(await why(c), "invalide");
});
test("l'ancien texte JSON reste accepte, sans sa musique", async () => {
  const p = rich(), d = await ok(JSON.stringify(shareable(p))); assert.equal(presetVersion(d.preset), presetVersion(p));
  const old = await ok(JSON.stringify({ name: "Vieux", format: { on: true }, cut: { on: true, pre: 3 } })); assert.equal(old.preset.cut.pre, 3); assert.equal(old.preset.cut.post, 3);
  assert.equal((await ok(JSON.stringify({ ...p, music: { path: "D:\\a.mp3", name: "a", dur: 3, vol: 1 } }))).preset.music, undefined);
});
test("collisions : recette deja la, nom pris, preset integre, remplacement", async () => {
  const p = createPreset(rich())!, inc = (await ok(await encodePreset(p))).preset;
  assert.deepEqual([findClash(inc, listPresets()).kind, findClash(inc, listPresets()).with?.id], ["same", p.id]);
  const other = { ...inc, cut: { ...inc.cut, pre: 9 } }, c = findClash({ ...other, name: "  édit de l'ÉTÉ 🔥 " }, listPresets());
  assert.deepEqual([c.kind, c.with?.id, c.canReplace], ["name", p.id, true]);
  assert.equal(findClash({ ...other, name: BUILTIN[0].name }, listPresets()).canReplace, false);
  assert.equal(findClash({ ...other, name: "Tout neuf" }, listPresets()).kind, "none");
  savePreset({ ...p, music: { path: "C:\\a.mp3", name: "a", dur: 3, vol: 1 } }); assert.equal(findClash(inc, listPresets()).kind, "same");   // ta musique ne change pas la recette
});
