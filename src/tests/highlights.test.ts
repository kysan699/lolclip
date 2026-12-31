import test from "node:test";
import assert from "node:assert/strict";
import { bufferBytes, cleanHl, HL_IDLE, hlDefaults, settledText, sourceOf, stateText, tagSummary, TRIGGERS } from "../highlights";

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
