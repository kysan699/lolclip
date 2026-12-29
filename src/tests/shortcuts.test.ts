import test from "node:test";
import assert from "node:assert/strict";
import { eventCombo, findConflicts, keepsKey, parseKeys } from "../cmd";
import { APP_KEYS, bindKeys, EDITOR_KEYS, keyText, REPLAY_KEYS, withKeys } from "../shortcuts";
import { helpGroups } from "../keyhelp";

const ev = (key: string, m = "", code = "") => eventCombo({ key, code, ctrlKey: m.includes("c"), metaKey: m.includes("m"), shiftKey: m.includes("s"), altKey: m.includes("a") });
const find = (combo: string) => EDITOR_KEYS.find(s => parseKeys(s.keys).includes(combo))?.id;
test("aucun conflit dans l'editeur ni dans le lecteur, identifiants uniques, tout est lisible", () => {
  const app = APP_KEYS.filter(s => /^[ap]\./.test(s.id)).map(s => ({ scope: "app", ...s }));
  assert.deepEqual(findConflicts([...app, ...EDITOR_KEYS.map(s => ({ scope: "editor", ...s })), ...REPLAY_KEYS.map(s => ({ scope: "replay", ...s }))]), []);
  const all = [...EDITOR_KEYS, ...REPLAY_KEYS, ...APP_KEYS]; assert.equal(new Set(all.map(s => s.id)).size, all.length);
  for (const s of all) assert.equal(parseKeys(s.keys).length, s.keys.split(" · ").length, s.keys);
});
test("touches reelles -> commandes (Ctrl ou Cmd, AZERTY, Mac)", () => {
  assert.equal(find(ev("k", "c")), "e.cut"); assert.equal(find(ev("K", "ms")), "e.cutall"); assert.equal(find(ev("c")), "e.rz"); assert.equal(find(ev("c", "c")), "e.copy");
  assert.equal(find(ev("Delete", "s")), "e.rip"); assert.equal(find(ev("Backspace")), "e.del"); assert.equal(find(ev("ArrowUp", "as")), "s.opup"); assert.equal(find(ev("≈", "a", "KeyX")), "z.clr");
  assert.equal(find(ev(".", "s")), "n.ff"); assert.equal(find(ev("+", "s")), "n.zi"); assert.equal(find(ev(" ")), "n.play"); assert.equal(find(ev("p")), undefined);
  assert.equal(ev("Shift", "s"), ""); assert.equal(eventCombo({ key: "e", code: "", ctrlKey: true, altKey: true, metaKey: false, shiftKey: false }, true), "");
});
test("la saisie garde ses touches ; un curseur ne garde que les siennes", () => {
  const input = { tagName: "INPUT", type: "text" }, range = { tagName: "INPUT", type: "range" };
  for (const c of [":c", "ctrl:c", "ctrl:z", ":delete"]) { assert.ok(keepsKey(input, c)); assert.ok(keepsKey({ tagName: "TEXTAREA" }, c)); assert.ok(keepsKey({ isContentEditable: true }, c)); assert.ok(!keepsKey({ tagName: "BUTTON" }, c)); }
  assert.ok(keepsKey(range, ":arrowleft")); assert.ok(!keepsKey(range, ":v")); assert.ok(!keepsKey(range, "ctrl:z")); assert.ok(keepsKey({ tagName: "DIV", role: "separator" }, ":arrowup"));
});
test("bindKeys branche les actions et signale les oublis", () => {
  const log: string[] = [], old = console.error; console.error = (...a) => { log.push(a.join(" ")); };
  const l = bindKeys(EDITOR_KEYS.slice(0, 2), { "e.sel": () => {}, inconnu: () => {} }); console.error = old;
  assert.deepEqual(l.map(c => c.id), ["e.sel"]); assert.match(log[0], /e\.rz.*inconnu/);
});
test("affichage : Windows, Mac, infobulle, recherche dans l'aide", () => {
  assert.equal(keyText("Ctrl+Maj+K · Suppr · +", false), "Ctrl+Maj+K · Suppr · +"); assert.equal(keyText("Ctrl+Maj+K · Alt+Suppr · +", true), "⇧⌘K · ⌥⌫ · +");
  assert.match(withKeys("e.rz", "Lame"), /^Lame \(.*C.*\)$/); assert.equal(withKeys("zzz", "X"), "X");
  assert.deepEqual(helpGroups(EDITOR_KEYS, "opacite").flatMap(g => g[1].map(s => s.id)), ["s.opup", "s.opdn"]); assert.ok(helpGroups(EDITOR_KEYS, "ctrl+k").length === 1);
});
