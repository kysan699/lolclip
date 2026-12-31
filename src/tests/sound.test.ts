import test from "node:test";
import assert from "node:assert/strict";
import { catalogIssues, SWITCHES } from "../switches";
import { addSwitch, assign, chooseSound, cleanSound, gainFor, groupOf, rateFor, readSound, removeFile, removeSwitch, soundDefaults, validTarget } from "../soundprefs";
import { reducedMotion } from "../motion";
import { loudness, renderClick, renderHit, renderSwitch, renderTab } from "../sound";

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
/** Part de l'energie au-dessus de `hz` (transformee de Fourier directe). */
function above(d: Float32Array, hz: number): number {
  const N = 4096; let hi = 0, all = 0;
  for (let k = 1; k < N / 2; k++) { let a = 0, b = 0; for (let i = 0; i < Math.min(N, d.length); i++) { a += d[i] * Math.cos(2 * Math.PI * k * i / N); b += d[i] * Math.sin(2 * Math.PI * k * i / N); } const e = a * a + b * b; all += e; if (k * 48000 / N > hz) hi += e; }
  return hi / all;
}
test("clics d'interface : doux, sans aigus, sans attaque seche ni coupure ; switches intacts", () => {
  const old = renderHit({ body: 820, bodyMs: 14, bodyVol: 0.4, noise: 3400, noiseMs: 7, noiseVol: 0.3 }, 1, 5).map(x => x * 0.9), slope = (d: Float32Array) => d.reduce((m, x, i) => (i ? Math.max(m, Math.abs(x - d[i - 1])) : 0), 0), peak = (d: Float32Array) => d.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  for (const d of [0, 1, 2].map(renderClick).concat(renderTab())) {
    assert.ok(loudness(d) < loudness(old) * 0.55 && loudness(d) > 0.02); assert.ok(peak(d) < 0.3); assert.ok(slope(d) < slope(old) / 8, String(slope(d))); assert.ok(above(d, 2500) < 0.01, String(above(d, 2500))); assert.ok(Math.abs(d[0]) < 1e-3 && Math.abs(d[d.length - 1]) < 1e-3);
  }
  assert.notDeepEqual(renderClick(0), renderClick(1)); assert.deepEqual(renderClick(1), renderClick(1));
  const sum = renderSwitch(SWITCHES[0]).down[0].reduce((a, x) => a + Math.abs(x), 0); assert.ok(Math.abs(sum - 215.3236) < 0.01, String(sum));   // les sons de clavier ne changent pas
});
test("échelle : bornes strictes, une seule application par geste, réponse en retard ignorée", async () => {
  const G = globalThis as any, css: string[] = [], sent: number[] = []; let wait: (() => void)[] = [];
  G.window = G; G.matchMedia = () => ({ matches: true, addEventListener() {} });
  G.document = { documentElement: { dataset: {}, style: { setProperty: (k: string, v: string) => { if (k === "--z" && css.at(-1) !== v) css.push(v); }, removeProperty() {} } }, body: { classList: { toggle() {} } }, querySelector: () => null };
  G.__TAURI_INTERNALS__ = { invoke: async (_: string, a: { prefs: unknown }) => { const p = structuredClone(a.prefs) as { a11y: { scale: number } }; sent.push(p.a11y.scale); await new Promise<void>(r => wait.push(r)); return p; } };
  const m = await import("../prefs");
  assert.deepEqual([-5, 80, 84, 86, 160, 5000, Infinity, NaN, "120", null].map(m.clampScale), [80, 80, 80, 90, 160, 160, 100, 100, 100, 100]);
  assert.equal(await m.commitScale(100), null); assert.deepEqual([css, sent], [[], []]);   // rien ne change : ni redessin ni ecriture
  const a = m.commitScale(110), b = m.commitScale(999); wait.forEach(f => f()); wait = []; assert.deepEqual([await a, await b], [true, true]);
  assert.deepEqual(css, ["1.1", "1.6"]); assert.deepEqual(sent, [110, 160]); assert.equal(m.prefs.a11y.scale, 160);
  delete G.document;
});
