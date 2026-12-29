import { mem, disk } from "./storage";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { allPresets, blankPreset, BUILTIN, sanitizePreset } from "../montage";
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
