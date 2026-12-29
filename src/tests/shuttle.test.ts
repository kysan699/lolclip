import test from "node:test";
import assert from "node:assert/strict";
import { nextRate, Shuttle } from "../shuttle";

/* Horloge et requestAnimationFrame simules : `run(ms)` avance le temps par images de `frame` ms. */
let now = 0, id = 0; const raf = new Map<number, () => void>();
Object.assign(globalThis, { requestAnimationFrame: (f: () => void) => { raf.set(++id, f); return id; }, cancelAnimationFrame: (i: number) => void raf.delete(i) });
Object.defineProperty(globalThis, "performance", { value: { now: () => now }, configurable: true });

/** Hote factice. `lag` : duree d'un seek (ms) pendant laquelle time() garde l'ancienne position. */
function host(t = 10, end = 60, lag = 0) {
  const h = { t, on: false, speed: 1, seeks: [] as number[], rates: [] as number[], maxFlight: 0, dues: [] as { at: number; t: number }[] };
  const s = new Shuttle({
    time: () => h.t, end: () => end, playing: () => h.on, onRate: r => h.rates.push(r),
    seek: x => { h.seeks.push(x); if (!lag) { h.t = x; return; } h.dues.push({ at: now + lag, t: x }); h.maxFlight = Math.max(h.maxFlight, h.dues.length); },
    play: r => { h.on = true; h.speed = r; }, pause: () => { h.on = false; h.dues = []; },
  });
  const run = (ms: number, frame = 16) => {
    for (const stop = now + ms; now < stop;) {
      const d = Math.min(frame, stop - now); now += d;
      if (h.on) { h.t += d / 1000 * h.speed; if (h.t >= end) { h.t = end; h.on = false; } }
      while (h.dues.length && h.dues[0].at <= now) h.t = h.dues.shift()!.t;
      const l = [...raf.values()]; raf.clear(); l.forEach(f => f());
    }
  };
  raf.clear(); return { h, s, run };
}
const near = (a: number, b: number, e = 0.05) => assert.ok(Math.abs(a - b) <= e, `${a} au lieu de ${b}`);

test("nextRate : 1, 2, 4 puis plafond ; sens oppose = 1x ; pause = 1x", () => {
  assert.deepEqual([0, 1, 2, 4, -1, -4].map(r => nextRate(r, 1)), [1, 2, 4, 4, 1, 1]);
  assert.deepEqual([0, -1, -2, -4, 1, 4].map(r => nextRate(r, -1)), [-1, -2, -4, -4, -1, -1]);
});
test("L : lecture 1x, 2x, 4x ; une lecture deja lancee passe a 2x", () => {
  const { h, s, run } = host(); s.press(1); assert.equal(h.speed, 1); assert.equal(h.on, true); s.press(1); s.press(1); s.press(1);
  assert.equal(s.rate, 4); assert.deepEqual(h.rates, [1, 2, 4]); run(1000); near(h.t, 14, 0.1); assert.equal(h.seeks.length, 0); s.dispose();
  const b = host(); b.h.on = true; b.s.press(1); assert.equal(b.s.rate, 2); b.s.dispose();
});
test("J : recule selon le temps reel, meme si les images sont lentes", () => {
  for (const frame of [16, 50, 200]) { const { h, s, run } = host(30); s.press(-1); assert.equal(h.on, false); s.press(-1); run(2000, frame); near(h.t, 26, 0.01); assert.equal(s.rate, -2); s.dispose(); }
});
test("arriere : un hote lent ne recoit jamais deux seeks a la fois et garde la bonne vitesse", () => {
  const { h, s, run } = host(30, 60, 100); s.press(-1); run(3000); assert.equal(h.maxFlight, 1); assert.ok(h.seeks.length < 35, `${h.seeks.length} seeks`); near(h.t, 27, 0.2); s.dispose();   // retard : un seek + une image
  const z = host(0.5, 60, 100); z.s.press(-1); z.run(1500); assert.equal(z.h.t, 0, "le dernier seek arrive"); assert.equal(z.s.rate, 0);
});
test("arriere : arret a 0 ; J a 0 ne fait rien ; L repart", () => {
  const { h, s, run } = host(1); s.press(-1); s.press(-1); s.press(-1); run(1000);
  assert.equal(h.t, 0); assert.equal(s.rate, 0); assert.equal(h.rates.at(-1), 0); assert.equal(raf.size, 0);
  const n = h.seeks.length; s.press(-1); run(200); assert.equal(s.rate, 0); assert.equal(h.seeks.length, n); s.press(1); assert.equal(s.rate, 1); s.dispose();
});
test("avant : arret a la fin, L a la fin ne relance pas depuis le debut", () => {
  const { h, s, run } = host(58); s.press(1); s.press(1); run(3000); near(h.t, 60); assert.equal(h.on, false); assert.equal(s.rate, 0); assert.equal(h.rates.at(-1), 0); assert.equal(raf.size, 0);
  s.press(1); assert.equal(h.on, false); assert.equal(s.rate, 0); s.press(-1); assert.equal(s.rate, -1); s.dispose();
});
test("changement de sens : 1x dans l'autre sens", () => {
  const { h, s, run } = host(30); s.press(1); s.press(1); s.press(-1); assert.equal(s.rate, -1); assert.equal(h.on, false); run(1000); near(h.t, 29, 0.05);
  const n = h.seeks.length; s.press(1); assert.equal(s.rate, 1); run(500); assert.equal(h.seeks.length, n); near(h.t, 29.5, 0.05); s.dispose();
});
test("stop : pause, vrai seulement si une navette autre que 1x tournait", () => {
  const { h, s, run } = host(30); assert.equal(s.stop(), false); s.press(1); assert.equal(s.stop(), false); assert.equal(h.on, false);
  s.press(1); s.press(1); assert.equal(s.stop(), true); s.press(-1); assert.equal(s.stop(), true); assert.equal(s.rate, 0); assert.equal(raf.size, 0); const n = h.seeks.length; run(300); assert.equal(h.seeks.length, n);
});
test("lecture arretee ou relancee par ailleurs : la vitesse ne reste pas bloquee", () => {
  const { h, s, run } = host(30); s.press(1); s.press(1); run(100); h.on = false; assert.equal(s.rate, 0); run(20); assert.equal(h.rates.at(-1), 0); s.press(1); assert.equal(s.rate, 1); s.stop();
  s.press(-1); run(100); h.on = true; assert.equal(s.rate, 0); const n = h.seeks.length; run(100); assert.equal(h.on, true, "la lecture lancee par le bouton continue"); assert.equal(h.seeks.length, n); assert.equal(h.rates.at(-1), 0);
});
test("dispose : plus rien ne bouge, plus aucune touche", () => {
  const { h, s, run } = host(30); s.press(-1); run(100); s.dispose(); const n = h.seeks.length, r = h.rates.length; run(500); s.press(1); assert.equal(h.seeks.length, n); assert.equal(h.rates.length, r); assert.equal(h.on, false); assert.equal(s.rate, 0); assert.equal(raf.size, 0);
  const f = host(30); f.s.press(1); f.s.dispose(); assert.equal(f.h.on, false);
});
