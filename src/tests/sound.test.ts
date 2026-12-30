import test from "node:test";
import assert from "node:assert/strict";
import { catalogIssues, SWITCHES } from "../switches";
import { addSwitch, assign, chooseSound, cleanSound, gainFor, groupOf, rateFor, readSound, removeFile, removeSwitch, soundDefaults, validTarget } from "../soundprefs";
import { reducedMotion } from "../motion";

test("catalogue : lignes valides, erreurs signalées", () => {
  assert.deepEqual(catalogIssues(), []); assert.ok(SWITCHES.some(s => s.kind === "magnetique") && SWITCHES.some(s => /Cherry MX/.test(s.name)));
  const s = SWITCHES[0]; assert.equal(catalogIssues([s, s]).length, 1); assert.ok(catalogIssues([{ ...s, id: "Mon Switch" }, { ...s, id: "x1", down: { ...s.down, body: NaN } }, { ...s, id: "x2", big: 4 }]).length === 3);
});
test("préférences : bornes, contenu illisible, références absentes", () => {
  for (const x of [null, "{casse", "5", "[]", "{}"]) assert.deepEqual(readSound(x), soundDefaults());
  const p = cleanSound({ ui: { vol: 900 }, key: { on: true, vol: -5, vary: NaN, pitch: 99, sw: "absent" }, files: [{ id: "s_1", name: "a" }, { id: "s_1" }, { id: "../x" }], custom: [{ id: "u-a", name: " ", base: "zzz", maps: [{ target: "letters", down: ["s_1", "s_9"], up: 4 }, { target: "code:<b>" }] }, { id: "mx-red" }] });
  assert.deepEqual([p.ui.vol, p.key.vol, p.key.vary, p.key.pitch, p.key.sw, p.files.length, p.custom.length], [100, 0, 35, 12, SWITCHES[0].id, 1, 1]); assert.deepEqual(p.custom[0].maps, [{ target: "letters", down: ["s_1"], up: [] }]); assert.equal(p.custom[0].name, "Mon switch");
  assert.deepEqual(cleanSound(JSON.parse(JSON.stringify(p))), p); assert.equal(soundDefaults().key.on, false);
});
test("touche → son : touche exacte, groupe, toutes, switch de base ; muet et relâcher", () => {
  let p = cleanSound({ ...soundDefaults(), key: { ...soundDefaults().key, on: true }, files: ["s_1", "s_2", "s_3"].map(id => ({ id, name: id })) });
  assert.deepEqual(chooseSound(p, "KeyA", "down"), { sw: SWITCHES[0].id }); p = addSwitch(p, "Perso", "mx-blue"); const id = p.key.sw; assert.match(id, /^u-/); assert.deepEqual(chooseSound(p, "KeyA", "down"), { sw: "mx-blue" });
  p = assign(p, id, "letters", "down", ["s_1", "s_2"]); p = assign(p, id, "code:KeyA", "down", ["s_3"]); assert.deepEqual(chooseSound(p, "KeyA", "down"), { file: "s_3" }); assert.deepEqual([chooseSound(p, "KeyB", "down", 0), chooseSound(p, "KeyB", "down", 0.99)], [{ file: "s_1" }, { file: "s_2" }]);
  assert.equal(chooseSound(p, "KeyB", "up"), null); assert.deepEqual(chooseSound(p, "Space", "up"), { sw: "mx-blue" });
  assert.equal(chooseSound({ ...p, mute: true }, "KeyA", "down"), null); assert.equal(chooseSound({ ...p, key: { ...p.key, up: false } }, "Space", "up"), null);
  const q = removeFile(p, "s_3"); assert.deepEqual(chooseSound(q, "KeyA", "down"), { file: "s_1" }); assert.equal(removeSwitch(p, id).key.sw, "mx-blue"); assert.equal(assign(p, id, "nimporte", "down", ["s_1"]), p); assert.ok(!validTarget("code:") && validTarget("space"));
  assert.deepEqual(["KeyZ", "Numpad4", "Enter", "ShiftLeft", "ArrowUp", "F5", "Delete"].map(groupOf), ["letters", "digits", "enter", "mods", "arrows", "other", "back"]);
});
test("hauteur variable et volume", () => {
  const p = soundDefaults(); p.key.vary = 0; assert.equal(rateFor(p, 0.9), 1); p.key.vary = 100; assert.ok(rateFor(p, 0) < 0.9 && rateFor(p, 1) > 1.1 && rateFor(p, 1) < 1.13); p.key.vary = 0; p.key.pitch = 12; assert.equal(rateFor(p, 0.5), 2); assert.deepEqual([gainFor(0), gainFor(100), gainFor(500)], [0, 1, 1]);
});
test("animations réduites : réglage de l'app ou de Windows", () => {
  const G = globalThis as any, set = (calm: boolean, os: boolean) => { G.document = { body: { classList: { contains: (c: string) => calm && c === "a-calm" } } }; G.matchMedia = () => ({ matches: os }); G.window = G; };
  set(false, false); assert.equal(reducedMotion(), false); set(true, false); assert.equal(reducedMotion(), true); set(false, true); assert.equal(reducedMotion(), true); delete G.document;
});
