import test from "node:test";
import assert from "node:assert/strict";
import { carve, clampZone, dragZone, insertSegs, layout, MIN_SRC, nearestEdge, nudgeBy, opOf, opVal, pasteTimes, pickSegs, removeRange, setZone, slipBy, snapCut, splitAt, stepSize, trimHead, trimTail, type ESeg } from "../edit";

const sg = (s: number, e: number, speed = 1, tr = "cut", trd = 0.4, x: Partial<ESeg> = {}): ESeg => ({ s, e, speed, tr, trd, ...x });
const near = (a: number, b: number, m = "") => assert.ok(Math.abs(a - b) < 1e-5, `${m} ${a} != ${b}`);
const tot = (s: readonly ESeg[]) => layout(s).total;
/** Image source visible en T (la sequence entrante gagne pendant une transition), ou null si noir. */
const seen = (segs: readonly ESeg[], T: number): number | null => { const l = layout(segs); let i = 0; l.starts.forEach((x, k) => { if (T >= x - 1e-6) i = k; }); return segs[i].off ? null : segs[i].s + (T - l.starts[i]) * segs[i].speed; };
const ok = <T extends object>(r: T | { err: string } | null): T => { assert.ok(r && !("err" in r), JSON.stringify(r)); return r as T; };
const valid = (segs: readonly ESeg[]) => segs.forEach(x => assert.ok(x.s >= -1e-6 && x.e - x.s >= MIN_SRC - 1e-6, JSON.stringify(x)));
/** 5 + 4 (x2) + 8 (x0,5) s avec fondus de 0,5 et 1 s : total 15,5. */
const M = () => [sg(10, 15, 1, "fade"), sg(20, 28, 2, "fade", 0.5), sg(40, 44, 0.5, "slideleft", 1)];

test("disposition : vitesses, transitions, sequence desactivee", () => {
  const l = layout(M()); assert.deepEqual(l.starts, [0, 4.5, 7.5]); assert.deepEqual(l.ends, [0, 5, 8.5, 15.5]);
  const o = M(); o[1].off = true; assert.equal(tot(o), 17);
});
test("scinder : total et images inchanges ; refus au bord", () => {
  for (const T of [2, 6.3, 12]) { const m = M(), r = ok(splitAt(m, T)); assert.equal(r.segs.length, 4); near(tot(r.segs), 15.5); near(layout(r.segs).starts[r.i], T); assert.equal(r.segs[r.i].tr, "cut"); for (let t = 0; t < 15.5; t += 0.13) near(seen(r.segs, t)!, seen(m, t)!, `T=${T} t=${t}`); }
  for (const T of [0.1, 4.7, 5.05, 15.45]) assert.equal(splitAt(M(), T), null);
  const r = ok(splitAt([sg(0, 5), sg(9, 14, 1, "fade", 1.5)], 3.5 + 1.5 + 0.3)); near(tot(r.segs), 8.5);   // la transition raccourcit, l'image reste calee
});
test("vider : la place reste, en noir", () => {
  const r = ok(removeRange([sg(0, 10)], 3, 5, false)); assert.deepEqual(r.segs.map(x => [x.s, x.e, !!x.off]), [[0, 3, false], [3, 5, true], [5, 10, false]]);
  const q = ok(removeRange(M(), 2, 11, false)); near(tot(q.segs), 15.5); valid(q.segs);
  for (let t = 0.01; t < 15.5; t += 0.11) { const a = seen(q.segs, t); if (t < 1.99 || t > 11.01) near(a!, seen(M(), t)!, `t=${t}`); else if (t > 2.01 && t < 10.99) assert.equal(a, null); }
});
test("extraire : une sequence, plusieurs, zone dans une transition", () => {
  const one = ok(removeRange([sg(0, 10, 2)], 1, 2, true)); assert.deepEqual(one.segs.map(x => [x.s, x.e]), [[0, 2], [4, 10]]); near(tot(one.segs), 4);
  for (const [a, b] of [[2, 11], [0, 6], [4.6, 7.7], [6, 15.5], [5, 8.5]]) {
    const r = ok(removeRange(M(), a, b, true)); near(tot(r.segs), 15.5 - (r.b - r.a), `${a}-${b}`); near(r.a, a); near(r.b, b); valid(r.segs);
    const l = layout(M()), mix = (t: number) => l.starts.some((x, i) => t >= x && t < l.ends[i]);   // pendant un fondu, les deux images sont visibles
    for (let t = 0.01; t < tot(r.segs); t += 0.09) if (t > r.a || !mix(t)) near(seen(r.segs, t)!, seen(M(), t < r.a - 1e-6 ? t : t + r.b - r.a)!, `${a}-${b} t=${t}`);
  }
});
test("refus : tout le montage, zone vide ; bord trop proche = bord de la sequence", () => {
  for (const c of [true, false]) { assert.deepEqual(removeRange(M(), 0, 15.5, c), { err: "all" }); assert.deepEqual(removeRange(M(), 3, 3, c), { err: "short" }); }
  assert.equal(snapCut([sg(0, 5), sg(5, 10)], 5.1), 5); assert.equal(snapCut([sg(0, 5), sg(5, 10)], 4.9), 5); assert.equal(snapCut([sg(0, 5), sg(5, 10)], 2), 2);
  assert.deepEqual(removeRange([sg(0, 10)], 3, 3.1, false), { err: "short" }); near(tot(ok(removeRange([sg(0, 10)], 3, 3.1, true)).segs), 9.9);
});
test("durees exactes sur 4 000 montages tires au hasard", () => {
  let x = 7; const rnd = (a: number, b: number) => { x = (x * 16807) % 2147483647; return a + (x / 2147483647) * (b - a); }; let done = 0;
  for (let k = 0; k < 4000; k++) {
    const segs = Array.from({ length: 1 + Math.floor(rnd(0, 5)) }, () => { const s = rnd(0, 50); return sg(s, s + rnd(0.3, 9), [0.25, 0.5, 1, 1.5, 2, 4][Math.floor(rnd(0, 6))], rnd(0, 1) < 0.3 ? "cut" : "fade", rnd(0.05, 1.5), rnd(0, 1) < 0.1 ? { off: true } : {}); });
    const T = tot(segs), a = rnd(0, T), b = rnd(a, T);
    for (const c of [true, false]) { const r = removeRange(segs, a, b, c); if ("err" in r) continue; done++; near(tot(r.segs), c ? T - (r.b - r.a) : T, `#${k}`); valid(r.segs); }
    const p = splitAt(segs, a); if (p) near(tot(p.segs), T, `split #${k}`);
    const h = trimHead(segs, a); if (h) { near(tot(h.segs), T - (h.b - h.a), `Q #${k}`); valid(h.segs); }
    const w = trimTail(segs, a); if (w) { near(tot(w.segs), T - (w.b - w.a), `W #${k}`); valid(w.segs); }
    const i = insertSegs(segs, a, [sg(0, 3), sg(5, 9, 2, "fade", 0.5)], 0.05); if (i) { near(i.by, 4.5, `ins #${k}`); near(layout(i.segs).starts[i.first], i.at); valid(i.segs); }
  }
  assert.ok(done > 5000, String(done));
});
test("ripple Q / W : la transition d'entree reste, le reste suit", () => {
  const q = ok(trimHead(M(), 6)); assert.equal(q.i, 1); near(q.a, 4.5); near(q.b, 6); assert.equal(q.segs[1].s, 23); assert.equal(q.segs[1].tr, "fade"); near(tot(q.segs), 14);
  const w = ok(trimTail(M(), 6)); near(w.segs[1].e, 23); near(tot(w.segs), 15.5 - 2.5); assert.equal(w.segs[2].tr, "slideleft");
  assert.equal(trimHead([sg(0, 5)], 4.9), null); assert.equal(trimHead([sg(0, 5)], 0), null); assert.equal(trimTail([sg(0, 5)], 0.1), null); assert.equal(trimTail([sg(0, 5)], 5), null);
});
test("coller : au bord, au milieu, en fin, transition conservee", () => {
  const base = [sg(0, 5), sg(10, 15)], n = [sg(30, 32)];
  let r = ok(insertSegs(base, 5.03, n, 0.05)); assert.deepEqual(r.segs.map(x => x.s), [0, 30, 10]); assert.deepEqual([r.at, r.from, r.by, r.first], [5, 5, 2, 1]);
  r = ok(insertSegs(base, 2, n, 0.05)); assert.deepEqual(r.segs.map(x => [x.s, x.e]), [[0, 2], [30, 32], [2, 5], [10, 15]]); assert.deepEqual([r.at, r.first], [2, 1]);
  r = ok(insertSegs(base, 0, n, 0.05)); assert.equal(r.first, 0); r = ok(insertSegs(base, 9.99, n, 0.05)); assert.equal(r.first, 2); near(r.at, 10);
  r = ok(insertSegs(M(), 4.7, n, 0.05)); assert.equal(r.first, 1); near(r.from, 4.5); near(r.by, 2); assert.equal(r.segs[2].tr, "fade"); near(tot(r.segs), 17.5);
  assert.equal(insertSegs(base, 1, [], 0.05), null); assert.equal(nearestEdge(M(), 7.9), 8.5); assert.equal(nearestEdge(M(), 1), 0);
});
test("copier : transitions entre voisines seulement ; ecarts relatifs", () => {
  const p = pickSegs(M(), [1, 2]); assert.deepEqual(p.map(x => [x.st, x.seg.tr]), [[4.5, "cut"], [7.5, "slideleft"]]); assert.equal(pickSegs(M(), [0, 2])[1].seg.tr, "cut");
  assert.deepEqual(pasteTimes([3, 4.5, 3], 10), [10, 11.5, 10]);
  assert.deepEqual(pasteTimes([1, 21, 0], 0, [0, 20], [30, 35]), [31, 36, 30]);   // chacun suit sa sequence, meme si elles etaient ecartees
  assert.deepEqual(pasteTimes([1], 0, [5], [2]), [0]);
});
test("elements : coupes aux bords, decales, texte d'un seul tenant", () => {
  assert.deepEqual(carve(0, 10, 3, 5, false, false), [{ s: 0, e: 3, cut: 0 }, { s: 5, e: 10, cut: 5 }]); assert.deepEqual(carve(0, 10, 3, 5, true, false), [{ s: 0, e: 8, cut: 0 }]);
  assert.deepEqual(carve(1, 10, 3, 5, true, true), [{ s: 1, e: 3, cut: 0 }, { s: 3, e: 8, cut: 4 }]); assert.deepEqual(carve(3, 5, 3, 5, true, true), []); assert.deepEqual(carve(2.95, 5, 3, 5, false, false), []);
  assert.deepEqual(carve(6, 7, 3, 5, true, false), [{ s: 4, e: 5, cut: 0 }]); assert.deepEqual(carve(6, 7, 3, 5, false, false), [{ s: 6, e: 7, cut: 0 }]); assert.deepEqual(carve(4, 7, 3, 5, true, true), [{ s: 3, e: 5, cut: 1 }]);
});
test("decaler : en bloc, jamais sous 0 ; contenu borne", () => {
  assert.equal(nudgeBy([0.05, 3], -0.2), -0.05); assert.equal(nudgeBy([1, 3], 0.2), 0.2); assert.equal(nudgeBy([0], -1), 0); assert.equal(nudgeBy([], 1), 0);
  assert.equal(slipBy([{ s: 1, e: 5 }], -3, 10), -1); assert.equal(slipBy([{ s: 1, e: 5 }, { s: 4, e: 9 }], 3, 10), 1); assert.equal(slipBy([{ s: 0, e: 10 }], 1, 10), 0);
});
test("zone : bords, inversion, bornes", () => {
  assert.deepEqual(setZone(null, "a", 3, 10), { a: 3, b: 10 }); assert.deepEqual(setZone(null, "b", 3, 10), { a: 0, b: 3 });
  assert.deepEqual(setZone({ a: 1, b: 4 }, "a", 6, 10), { a: 6, b: 10 }); assert.deepEqual(setZone({ a: 5, b: 8 }, "b", 2, 10), { a: 0, b: 2 }); assert.deepEqual(setZone({ a: 1, b: 4 }, "a", 2, 10), { a: 2, b: 4 });
  for (const t of [0, 10]) for (const e of ["a", "b"] as const) { const z = setZone(null, e, t, 10); assert.ok(z.a < z.b && z.b <= 10); }
  assert.deepEqual(clampZone({ a: 1, b: 20 }, 10), { a: 1, b: 10 }); assert.equal(clampZone({ a: 11, b: 20 }, 10), null); assert.equal(clampZone(null, 10), null); assert.equal(clampZone({ a: NaN, b: 2 }, 10), null);
  const d = dragZone({ a: 1, b: 4 }, "a", 9, 10); assert.ok(d.a < 4 && d.b === 4); assert.deepEqual(dragZone({ a: 1, b: 4 }, "b", 99, 10), { a: 1, b: 10 });
});
test("taille et opacite bornees", () => {
  assert.equal(stepSize("txt", 80, 1), 84); assert.equal(stepSize("txt", 219, 1), 220); assert.equal(stepSize("txt", 31, -1), 30); assert.equal(stepSize("stk", 890, 1), 900); assert.equal(stepSize("stk", 80, -1), 80); assert.equal(stepSize("ovl", 0.6, -1), 0.55); assert.equal(stepSize("ovl", 0.98, 1), 1);
  assert.equal(opVal(1), undefined); assert.equal(opVal(1.05), undefined); assert.equal(opVal(0.95), 0.95); assert.equal(opVal(-0.05), 0); assert.equal(opOf({}), 1); assert.equal(opOf({ op: NaN }), 1); assert.equal(opOf({ op: 0 }), 0);
});
