import test from "node:test";
import assert from "node:assert/strict";
import { bufferBytes, cleanHl, HL_IDLE, hlDefaults, settledText, sourceOf, stateText, tagSummary, TRIGGERS } from "../highlights";
import { autoRecName, buildSpec, can, capDefaults, cleanPicks, clock, elapsedMs, IDLE, loadCap, meter, pickId, type Sources } from "../capture";

const S: Sources = { screens: [{ id: 7, idx: 0, name: "Écran 1" }], windows: [{ id: 42, title: "Notes", exe: "Notes.exe" }, { id: 43, title: "Autre", exe: "notes.exe" }], apps: [], window_capture: true };
test("choix mémorisé : bornes et contenu illisible", () => {
  for (const x of [null, "{", "4", "null"]) assert.deepEqual(loadCap(x), capDefaults());
  const p = loadCap(JSON.stringify({ video: "camera", screen: -2, exe: "C:\\x.exe", audio: [{ kind: "app", exe: "MechaKeys.exe", gain: 999 }, { kind: "app", exe: "mechakeys.EXE" }, { kind: "zzz" }, { kind: "app", exe: "a/b" }, { kind: "mic", gain: "x" }] }));
  assert.deepEqual(p, { video: "screen", exe: "", screen: 0, audio: [{ kind: "app", exe: "MechaKeys.exe", gain: 200 }, { kind: "mic", gain: 100 }], to_replays: true }); assert.deepEqual(loadCap(JSON.stringify({ audio: [] })).audio, []);
  assert.equal(cleanPicks(Array.from({ length: 9 }, (_, i) => ({ kind: "app", exe: `a${i}.exe` }))).length, 6); assert.equal(pickId({ kind: "app", exe: "MechaKeys.exe", gain: 1 }), "app:mechakeys.exe");
});
test("demande : écran, fenêtre retrouvée par son application, son seul, refus clairs", () => {
  const d = capDefaults(), ok = (x: ReturnType<typeof buildSpec>) => { assert.ok(typeof x !== "string", String(x)); return x as Exclude<typeof x, string>; };
  assert.deepEqual([ok(buildSpec(d, S, " A ")).id, ok(buildSpec(d, S, " A ")).name], [7, "A"]); assert.equal(ok(buildSpec({ ...d, video: "window", exe: "NOTES.exe" }, S, "")).id, 42); assert.equal(ok(buildSpec({ ...d, video: "window", exe: "notes.exe" }, S, "", 43)).id, 43);
  assert.equal(ok(buildSpec({ ...d, video: "none" }, S, "")).to_replays, false); assert.match(buildSpec({ ...d, video: "none", audio: [] }, S, "") as string, /son/); assert.match(buildSpec({ ...d, video: "window", exe: "x.exe" }, S, "") as string, /fenêtre/); assert.match(buildSpec({ ...d, video: "window", exe: "notes.exe" }, { ...S, window_capture: false }, "") as string, /écran/);
});
test("état, chrono sans la pause, niveaux", () => {
  assert.equal(elapsedMs({ ...IDLE, done_ms: 2000, since: 1000 }, 4000), 5000); assert.equal(elapsedMs({ ...IDLE, status: "paused", done_ms: 2000 }, 9e9), 2000); assert.deepEqual([clock(65_000), clock(3_725_000)], ["01:05", "1:02:05"]);
  assert.deepEqual(can("recording"), { start: false, pause: true, resume: false, stop: true }); assert.deepEqual(can("finishing"), { start: false, pause: false, resume: false, stop: false }); assert.deepEqual([meter(0), meter(1), meter(0.001)], [0, 1, 0]); assert.ok(meter(0.1) > 0.6); assert.equal(autoRecName(new Date(2026, 0, 5, 3, 7)), "Enregistrement 2026-01-05 03h07");
});

/* ---------- mode « Moments seulement » ---------- */
test("moments : réglages bornés, mêmes déclencheurs que Rust", async () => {
  assert.deepEqual(cleanHl(null), hlDefaults()); const h = cleanHl({ on: true, pre: 999, post: -4, cooldown: NaN, triggers: ["death", "zzz", "kill"], outcome: "x", key: " f12 " }); assert.deepEqual([h.pre, h.post, h.cooldown, h.triggers, h.outcome, h.key], [120, 0, 15, ["kill", "death"], "both", "F12"]); assert.equal(cleanHl({ key: "Entrée" }).key, ""); assert.equal(hlDefaults().pre, 30);
  const rs = (await import("node:fs")).readFileSync("src-tauri/src/highlight.rs", "utf8"), ids = [...rs.slice(rs.indexOf("pub const TRIGGERS"), rs.indexOf("const CLUTCH_HP")).matchAll(/\("(\w+)", Source::(\w+)\)/g)].map(m => [m[1], m[2].toLowerCase()]); assert.deepEqual(ids, TRIGGERS.map(t => [t.id, t.source]));
});
test("moments : source de chaque déclencheur, textes", () => {
  const h = hlDefaults(), live = { ...HL_IDLE, phase: "buffering" as const, api: true, key: true, buffer: 38.2, saved: 2 };
  assert.deepEqual([sourceOf("kill", h, HL_IDLE).ok, sourceOf("kill", h, live).ok, sourceOf("kill", h, { ...live, api: false }).ok, sourceOf("manual", { ...h, key: "" }, HL_IDLE).ok, sourceOf("inconnu", h, live).ok], [null, true, false, false, false]);
  assert.equal(stateText(live), "Buffer actif (38 s) · 2 moments"); assert.equal(stateText(HL_IDLE), ""); assert.equal(tagSummary([{ kind: "kill", t: 1 }, { kind: "multikill", t: 2 }, { kind: "kill", t: 3 }]), "Kill ×2, Multikill");
  assert.equal(settledText({ kept: ["a"], discarded: 0, waiting: 0, result: "Win", simulated: false }), "Victoire : 1 clip gardé"); assert.match(settledText({ kept: [], discarded: 3, waiting: 0, result: "Lose", simulated: false }), /3 effacés/); assert.match(settledText({ kept: [], discarded: 0, waiting: 0, result: null, simulated: false }), /aucun moment/); assert.ok(bufferBytes(h) > 50e6 && bufferBytes(h) < 120e6);
});
