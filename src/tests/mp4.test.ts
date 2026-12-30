import { mem } from "./storage";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { bumpVideo, movePaths, mp4Html, newlyFailed, newlyReady, shown, videoUrl, type Mp4Item, type Mp4Status } from "../mp4";
import { autoAssemble, clipFingerprint, type Deps } from "../autoassemble";
import { blankPreset } from "../montage";
import { createPreset } from "../presetstore";

const it = (name: string, status: Mp4Status, o: Partial<Mp4Item> = {}): Mp4Item => ({ name, src: "D:\\R\\" + name, status, pct: null, text: "t", path: null, ...o });
beforeEach(() => { mem.clear(); (globalThis as any).window = globalThis; (globalThis as any).__TAURI_INTERNALS__ = { convertFileSrc: (p: string) => "asset://" + encodeURIComponent(p) }; });

test("bandeau : en cours puis échecs ; un fichier prêt n'encombre pas ; noms échappés", () => {
  assert.equal(mp4Html([]), ""); assert.equal(mp4Html([it("a.mkv", "pret")]), "");
  const l = [it("w.avi", "attente"), it("<b>.mkv", "erreur", { text: "Vidéo illisible" }), it("c.webm", "conversion", { pct: 0.42 })]; assert.deepEqual(shown(l).map(x => x.status), ["conversion", "erreur", "attente"]);
  const h = mp4Html(l); assert.match(h, /42 %/); assert.match(h, /&lt;b&gt;\.mkv/); assert.ok(!h.includes("<b>.mkv")); assert.match(h, /original n&#39;a pas été touché/); assert.match(mp4Html(l, 1), /et 2 autres/);
});
test("prévient une seule fois par fichier prêt ou en échec", () => {
  const a = [it("a.mkv", "conversion"), it("b.mkv", "erreur")], b = [it("a.mkv", "pret", { path: "D:\\R\\game_1.mp4" }), it("b.mkv", "erreur"), it("c.mkv", "erreur")];
  assert.deepEqual(newlyReady(a, b).map(x => x.name), ["a.mkv"]); assert.deepEqual(newlyReady(b, b), []); assert.deepEqual(newlyFailed(a, b).map(x => x.name), ["c.mkv"]);
});
test("vidéo convertie sous le même nom : adresse de lecture et empreinte nouvelles", () => {
  const p = "D:\\R\\game_1.mp4", u = videoUrl(p); assert.ok(!u.includes("?")); bumpVideo(p.toUpperCase()); assert.equal(videoUrl(p), u + "?r=1"); bumpVideo(p); assert.equal(videoUrl(p), u + "?r=2"); assert.ok(!videoUrl("D:\\R\\game_2.mp4").includes("?"));
  assert.notEqual(clipFingerprint(p, { size: 1, mtime: 1 }), clipFingerprint(p, { size: 1, mtime: 2 }));
});
test("médiathèque : un média converti suit son nouveau chemin, les autres restent", () => {
  const l = [it("a.mkv", "pret", { path: "D:\\R\\a.mp4" })], j = JSON.stringify([{ path: "d:\\r\\A.mkv" }, { path: "D:\\R\\b.mkv" }]);
  assert.deepEqual(JSON.parse(movePaths(j, l)).map((x: { path: string }) => x.path), ["D:\\R\\a.mp4", "D:\\R\\b.mkv"]); assert.equal(movePaths(j, []), j); assert.equal(movePaths("{casse", l), "{casse");
});
test("auto-montage : attend le MP4 normalisé, le monte, et n'utilise plus l'ancien plan", async () => {
  const pr = blankPreset("T"); pr.cut.on = false; const p = createPreset(pr)!; let mtime = 1, ready = "D:\\R\\a.mp4"; const probed: string[] = [];
  const d: Deps = { ready: async () => ready, probe: async v => { probed.push(v); return { size: 5, mtime, duration: 20, width: 1920, height: 1080, fps: 60, audio: true }; }, readEvents: async () => [], sound: async () => [], labelOf: () => "", fxDef: () => null, transOk: () => true, store: { get: k => mem.get(k) ?? null, set: (k, v) => { mem.set(k, v); } } };
  const clip = { id: "a", video: "D:\\R\\a.mkv", champion: "" }, a = await autoAssemble(clip, p.id, d); assert.deepEqual([a.video, probed[0], a.cached], [ready, ready, undefined]);
  const b = await autoAssemble(clip, p.id, d); assert.deepEqual([b.cached, b.video], [true, ready]);
  mtime = 2; assert.equal((await autoAssemble(clip, p.id, d)).cached, undefined);   // reconverti : le plan en cache ne sert plus
  d.ready = async () => { throw new Error("Vidéo illisible"); }; await assert.rejects(autoAssemble(clip, p.id, d), /illisible/);
});
