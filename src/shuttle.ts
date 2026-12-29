/* Navette J / K / L : vitesses de lecture avant et arriere. Module sans DOM : `requestAnimationFrame` et `performance` sont lus a l'usage (remplacables dans les tests). */
/** Vitesse suivante. `cur` : 0 = pause, 1 = lecture normale, negatif = arriere. Meme sens : 1, 2, 4 ; sens oppose : repart a 1x dans l'autre sens. */
export function nextRate(cur: number, dir: 1 | -1): number { const a = cur * dir; return dir * (a <= 0 || a < 1 ? 1 : a < 2 ? 2 : 4); }
export interface ShuttleHost {
  /** Position actuelle (s), bornes comprises entre 0 et `end()`. */ time(): number; end(): number;
  seek(t: number): void;
  /** Lecture avant a `rate` fois la vitesse normale. */ play(rate: number): void;
  pause(): void; /** Vrai si la lecture avant tourne. */ playing(): boolean;
  /** Affichage : vitesse en cours (0 = arret). */ onRate?(rate: number): void;
}
const EPS = 0.01, WAIT = 250;   // fin de video (s) ; attente maximale d'un seek pas encore visible chez l'hote (ms)
/** Une instance par lecteur. En arriere, un navigateur ne sait pas lire : la position recule image par image (requestAnimationFrame). */
export class Shuttle {
  private r = 0; private raf = 0; private last = 0; private dead = false;
  /** L'hote a bien pris l'etat demande (lecture en avant, pause en arriere) : un changement ensuite vient d'ailleurs. */ private seen = false;
  /** Arriere : position voulue ; dernier seek envoye, son heure et la position d'avant. */ private pos = 0; private asked = -1; private askedAt = 0; private from = 0;
  constructor(private h: ShuttleHost) {}
  /** Vitesse en cours. 0 si la lecture a ete arretee ou reprise par ailleurs (bouton, fin de la video). */
  get rate(): number { return this.lost() ? 0 : this.r; }
  private lost() { return this.r !== 0 && this.seen && this.h.playing() !== this.r > 0; }
  private end() { const e = this.h.end(); return e > 0 ? e : Infinity; }
  private set(r: number) { if (r === this.r) return; this.r = r; this.h.onRate?.(r); }
  private halt() { cancelAnimationFrame(this.raf); this.raf = 0; }
  /** J = -1, L = 1. */ press(dir: 1 | -1) {
    if (this.dead) return;
    if (this.lost()) { this.halt(); this.set(0); }
    const cur = this.r || (this.h.playing() ? 1 : 0), r = nextRate(cur, dir), t = this.h.time();
    if (dir > 0 ? t >= this.end() - EPS : t <= 0) { this.halt(); this.h.pause(); this.set(0); return; }   // deja au bout
    if (r === this.r) return;
    const turn = this.r * r <= 0; this.last = performance.now();
    if (r > 0) { this.h.play(r); this.seen = this.h.playing(); }
    else if (turn) { this.h.pause(); this.seen = !this.h.playing(); this.pos = t; this.asked = -1; }
    this.set(r);
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }
  private tick = () => {
    this.raf = 0; if (this.dead || !this.r) return;
    const now = performance.now(), dt = Math.max(0, now - this.last), on = this.h.playing();
    if (this.lost()) { this.set(0); return; }   // arrete ou relance par ailleurs : on ne touche a rien
    if (this.r > 0) {
      if (on) this.seen = true; else if (dt > 1000) { this.set(0); return; }   // la lecture n'a jamais demarre
      if (this.h.time() >= this.end() - EPS) { this.h.pause(); this.set(0); return; }
    } else {
      if (!on) this.seen = true;
      this.last = now; this.pos = Math.max(0, this.pos - Math.min(dt, 1000) / 1000 * -this.r);   // temps reel ; borne si la fenetre etait en veille
      // Un seul seek a la fois : tant que l'hote n'a pas bouge depuis le precedent, on attend (la position voulue continue de reculer).
      const at = this.h.time(), busy = this.asked >= 0 && now - this.askedAt < WAIT && at === this.from && at !== this.asked;
      if (this.pos <= 0) { this.h.pause(); this.h.seek(0); this.set(0); return; }   // le seek en dernier : l'hote peut oublier un seek en attente a la pause
      if (!busy) { this.asked = this.pos; this.askedAt = now; this.from = at; this.h.seek(this.pos); }
    }
    if (this.r && !this.dead && !this.raf) this.raf = requestAnimationFrame(this.tick);
  };
  /** Pause, retour a la vitesse normale. Vrai si une navette etait en cours (vitesse autre que 0 ou 1). */
  stop(): boolean { const r = this.rate; this.halt(); if (!this.dead) this.h.pause(); this.set(0); return r !== 0 && r !== 1; }
  /** A appeler quand le lecteur se ferme : coupe la boucle et la lecture lancee par la navette, sans rappeler `onRate` (l'affichage n'existe peut-etre plus). */
  dispose() { if (this.dead) return; const r = this.rate; this.halt(); this.r = 0; this.dead = true; if (r) this.h.pause(); }
}
