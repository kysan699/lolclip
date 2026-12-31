/* Lancers REELS de sorts : fonctions PURES, sans DOM (testees sous Node).
   Le recorder note chaque APPUI sur Q W E R D F, qu'il ait lance le sort ou non (recharge, sort pas appris, mana, spam).
   Ici on retire les appuis qui ne peuvent pas etre un lancer :
   - double appui quasi simultane (< 0,25 s) ;
   - sort pas encore appris (rang 0, si les rangs ont ete enregistres) ;
   - appui pendant la recharge : delai ecoule depuis le dernier lancer < recharge du sort.
   La recharge vient de Data Dragon. Avec les rangs et la hate de competence enregistres (parties recentes) le calcul est exact ;
   sinon on prend la plus courte recharge du sort avec une grande marge (on prefere garder un doute que supprimer un vrai lancer).
   Les reactivations (Sylas E2, Lee Sin Q2…) restent des phases du meme lancer, comme dans spells.ts.
   Trois sources supplementaires, de la plus sure a la moins sure :
   - les circonstances notees par le recorder (Ctrl enfonce = montee de niveau du sort ; chat ouvert = texte tape) ;
   - l'etat du joueur : mort (vie a 0 confirmee par un evenement de mort) ;
   - la LECTURE DES SORTS a l'ecran (screen.ts), automatique : la recharge qui apparait = un lancer (et son heure exacte),
     un appui sans recharge = sans effet. */
import { recastOf } from "./spells";

/** 0 = tout afficher, 1 = equilibre (conseille), 2 = strict. */
export type CastMode = 0 | 1 | 2;
/** Rangs des sorts (0 = pas appris) et hate de competence releves pendant la partie (`haste` < 0 : hate non fournie par le jeu). */
export interface SkillSnap { t: number; q: number; w: number; e: number; r: number; haste: number; /** Attaques par seconde (absente ou 0 : inconnue). */ aspd?: number }
/** Bits de `InputEv.x` (voir models.rs). */
export const IN_CTRL = 1, IN_CHAT = 2;
/** Verdict de la lecture des icones pour un appui : `cast` = l'icone s'est assombrie (lancer confirme), `cooldown` = l'icone etait deja assombrie,
 *  `none` = icone prete et rien ne s'est passe (mana, etourdissement, sort a charges…). `at` = instant du lancer lu a l'ecran. */
export interface HudVerdict { kind: "cast" | "cooldown" | "none"; at?: number; why?: string; ph?: number }
export interface CastEnv {
  /** Champion (id Data Dragon). */
  champ: string;
  /** Recharge par rang (s) de Q, W, E, R, telle que Data Dragon la donne. Absente (hors ligne) : valeurs generiques prudentes. */
  cd?: Partial<Record<"Q" | "W" | "E" | "R", number[]>>;
  /** Sorts d'invocateur de D et F (ex. SummonerFlash). */
  summ?: { D?: string; F?: string };
  /** Rangs releves (tries par temps) : parties enregistrees avec cette version ou plus recente. */
  skills?: readonly SkillSnap[];
  /** Periodes pendant lesquelles le joueur est mort (`deadSpans`). */
  dead?: readonly (readonly [number, number])[];
  /** Verdicts de la lecture des icones, indices alignes sur `inputs` (absent : touche non verifiable a l'ecran). */
  hud?: readonly (HudVerdict | undefined)[];
}
export interface CastRes {
  /** Vrai lancer (ou appui non concerne par le filtre : A, clic droit, objets). */
  keep: boolean;
  /** Phase du sort (0 = lancement, 1 = reactivation…), comme `assignPhases`. */
  ph: number;
  /** Motif quand l'appui est ecarte. */
  why?: string;
  /** Instant reel du lancer quand l'ecran l'a donne (peut suivre l'appui de quelques dixiemes : lancer avec clic). */
  at?: number;
}
export interface CastOpts { mode: CastMode; /** Appuis que l'utilisateur a decide de garder malgre le filtre (indice dans `inputs`). */ force?: (i: number) => boolean }

/** Recharge de base (s) des sorts d'invocateur ; inconnu = 10 s. Smite a des charges : valeur basse volontairement. */
export const SUMM_CD: Record<string, number> = {
  SummonerFlash: 300, SummonerHaste: 240, SummonerHeal: 240, SummonerBarrier: 180, SummonerExhaust: 210, SummonerDot: 180,
  SummonerBoost: 210, SummonerTeleport: 360, SummonerSmite: 4, SummonerMana: 240, SummonerSnowball: 80,
};
export const DOUBLE_TAP = 0.25;

/** Periodes de mort du joueur [debut, fin] : vie ~0 pendant au moins 2 echantillons ET un evenement de mort tout proche (l'Ange gardien met aussi la vie a 0 sans mort). */
export function deadSpans(hp: readonly { t: number; hp: number }[] | undefined, deaths: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  if (!hp || hp.length < 2) return out;
  let i = 0;
  while (i < hp.length) {
    if (!(hp[i].hp <= 0.02)) { i++; continue; }
    let j = i; while (j + 1 < hp.length && hp[j + 1].hp <= 0.02) j++;
    const a = hp[i].t, end = j + 1 < hp.length ? hp[j + 1].t : hp[j].t + 1;
    if (j > i && deaths.some(d => d >= a - 4 && d <= a + 4)) out.push([Math.max(0, a - 0.6), end + 0.3]);
    i = j + 1;
  }
  return out;
}
const isDead = (spans: CastEnv["dead"], t: number) => !!spans?.some(([a, b]) => t >= a && t <= b);
/** Part de la recharge que l'on exige entre deux lancers selon le mode, quand les rangs sont connus (calcul exact). */
const KNOWN = [0, 0.8, 0.95] as const;
/** Idem quand les rangs sont inconnus : la plus courte recharge du sort (hate de competence maximale supposee). */
const GUESS = [0, 0.55, 0.8] as const;
/** Sorts sans vraie recharge (< 1,5 s, bascules…) : seulement un petit ecart minimal. */
const SHORT = [0, 0.35, 0.6] as const;
/** Plus courte recharge supposee quand Data Dragon n'est pas disponible (hors ligne) : suffit a ecarter le spam rapide. */
const UNKNOWN_HASTE = 0.6;
const DEF_MIN: Record<string, number> = { Q: 3, W: 5, E: 5, R: 40 };

/** Rang d'un sort a l'instant t (dernier releve, avec 1,5 s de tolerance : le releve est echantillonne a 1 Hz). */
export function rankAt(skills: readonly SkillSnap[] | undefined, key: string, t: number): { rank: number; haste: number /* -1 = inconnue */ } | null {
  if (!skills?.length) return null;
  let cur: SkillSnap | null = null;
  for (const s of skills) { if (s.t <= t + 1.5) cur = s; else break; }
  if (!cur) return null;
  const rank = ({ Q: cur.q, W: cur.w, E: cur.e, R: cur.r } as Record<string, number>)[key];
  return typeof rank === "number" && Number.isFinite(rank) ? { rank, haste: Number.isFinite(cur.haste) && cur.haste >= 0 ? cur.haste : -1 } : null;
}

/** Ecart minimal (s) exige avant de pouvoir relancer `key` ; 0 = pas de contrainte. Retourne aussi un motif lisible. */
export function requiredGap(key: string, t: number, env: CastEnv, mode: CastMode): { need: number; why: string } {
  if (mode === 0) return { need: 0, why: "" };
  if (key === "D" || key === "F") {
    const id = env.summ?.[key], base = id ? SUMM_CD[id] ?? 10 : 10;
    return { need: base * GUESS[mode], why: "sort d'invocateur en recharge" };
  }
  const arr = (env.cd?.[key as "Q" | "W" | "E" | "R"] ?? []).filter(x => Number.isFinite(x) && x > 0);
  const known = rankAt(env.skills, key, t);
  if (known && known.rank > 0 && arr.length) {
    const base = arr[Math.min(known.rank, arr.length) - 1];
    // hate inconnue : on suppose jusqu'a ~65 de hate (recharge x0,6), pour ne jamais ecarter un vrai lancer
    return { need: base * (known.haste >= 0 ? 100 / (100 + known.haste) : UNKNOWN_HASTE) * KNOWN[mode], why: "sort en recharge" };
  }
  const min = arr.length ? Math.min(...arr) : DEF_MIN[key] ?? 5;
  if (min < 1.5) return { need: SHORT[mode], why: "appui trop rapproché" };
  return { need: min * GUESS[mode], why: "sort probablement en recharge" };
}

/** Instants ou le joueur a utilise le sort Flash. Lu a l'ecran quand c'est possible, sinon d'apres les touches. Vide si l'on ne sait pas sur quelle touche il est. */
export function flashTimes(g: { champion: string; inputs?: readonly { t: number; k: string; x?: number }[]; loadout?: { spell_d: string; spell_f: string } }, read?: { casts: readonly { t: number; k: string }[]; spans: readonly (readonly [number, number])[] } | null): number[] {
  const key = g.loadout?.spell_d === "SummonerFlash" ? "D" : g.loadout?.spell_f === "SummonerFlash" ? "F" : null; if (!key) return [];
  const seen = (read?.casts ?? []).filter(c => c.k === key).map(c => c.t), known = (t: number) => !!read?.spans.some(([a, b]) => t >= a && t <= b);
  const inputs = (g.inputs ?? []).filter(i => i.k === key && !known(i.t)), res = resolveCasts(inputs, { champ: g.champion, summ: { [key]: "SummonerFlash" } }, { mode: 1 });
  return [...seen, ...inputs.filter((_, i) => res[i].keep).map((x, i) => res[i]?.at ?? x.t)].sort((a, b) => a - b);
}

/** Pour chaque appui : est-ce un vrai lancer, et quelle phase du sort. Ne modifie pas `inputs`. */
export function resolveCasts(inputs: readonly { t: number; k: string; x?: number }[], env: CastEnv, opts: CastOpts): CastRes[] {
  const out: CastRes[] = inputs.map(() => ({ keep: true, ph: 0 }));
  const order = inputs.map((_, i) => i).filter(i => Number.isFinite(inputs[i].t)).sort((a, b) => inputs[a].t - inputs[b].t || a - b);
  const st = new Map<string, { last: number; ph: number }>();
  for (const i of order) {
    const { t, k } = inputs[i];
    if (k.length !== 1 || !"QWERDF".includes(k)) continue;
    const s = st.get(k) ?? { last: -Infinity, ph: 0 }, rc = "QWER".includes(k) ? recastOf(env.champ, k) : undefined, gap = t - s.last, forced = !!opts.force?.(i);
    const hv = opts.mode > 0 ? env.hud?.[i] : undefined;
    if (hv?.kind === "cast") { out[i] = { keep: true, ph: hv.ph ?? 0, at: hv.at }; st.set(k, { last: t, ph: hv.ph ?? 0 }); continue; }   // vu a l'ecran : fait foi
    if (opts.mode > 0 && !forced) {   // circonstances sures : jamais un lancer, quel que soit le reste
      const x = inputs[i].x ?? 0;
      if (x & IN_CTRL) { out[i] = { keep: false, ph: 0, why: "montée de niveau du sort (Ctrl)" }; continue; }
      if (x & IN_CHAT) { out[i] = { keep: false, ph: 0, why: "chat ouvert (texte tapé)" }; continue; }
      if (isDead(env.dead, t)) { out[i] = { keep: false, ph: 0, why: "tu étais mort" }; continue; }
      if (hv?.kind === "cooldown") { out[i] = { keep: false, ph: 0, why: hv.why ?? "sort en recharge (vu à l'écran)" }; continue; }
      if (hv?.kind === "none" && opts.mode === 2) { out[i] = { keep: false, ph: 0, why: "aucun effet à l'écran" }; continue; }
    }
    // reactivation du meme sort (phase suivante), uniquement si le lancer precedent a ete retenu
    if (rc && s.last > -Infinity && s.ph < rc.icons.length && gap >= 0 && gap <= rc.win && (opts.mode === 0 || gap >= DOUBLE_TAP || forced)) {
      out[i] = { keep: true, ph: s.ph + 1 }; st.set(k, { last: t, ph: s.ph + 1 }); continue;
    }
    if (opts.mode > 0 && !forced) {
      if (gap >= 0 && gap < DOUBLE_TAP) { out[i] = { keep: false, ph: 0, why: "double appui" }; continue; }
      const rk = "QWER".includes(k) ? rankAt(env.skills, k, t) : null;
      if (rk && rk.rank === 0) { out[i] = { keep: false, ph: 0, why: "sort pas encore appris" }; continue; }
      const { need, why } = requiredGap(k, t, env, opts.mode);
      if (gap >= 0 && gap < need) { out[i] = { keep: false, ph: 0, why: `${why} (${gap.toFixed(1)} s après le précédent)` }; continue; }
    }
    out[i] = { keep: true, ph: 0 }; st.set(k, { last: t, ph: 0 });
  }
  return out;
}

/** Ecart minimal entre deux auto-attaques quand la vitesse d'attaque n'a pas ete enregistree (2,5 attaques/s, le plafond habituel du jeu). */
const AA_MIN = 0.4;
/** Touche d'auto-attaque (« A ») : motif d'exclusion par indice. On martele cette touche : un seul appui par attaque possible est garde. */
export function dropAttacks(inputs: readonly { t: number; k: string; x?: number }[], env: Pick<CastEnv, "skills" | "dead">, opts: CastOpts): Map<number, string> {
  const out = new Map<number, string>(); if (opts.mode === 0) return out;
  let last = -Infinity, si = 0, aspd = 0;
  const idx = inputs.map((_, i) => i).filter(i => inputs[i].k === "A" && Number.isFinite(inputs[i].t)).sort((a, b) => inputs[a].t - inputs[b].t);
  for (const i of idx) {
    const { t, x = 0 } = inputs[i], sk = env.skills ?? [];
    while (si < sk.length && sk[si].t <= t + 1.5) aspd = sk[si++].aspd ?? 0;
    if (!opts.force?.(i)) {
      if (x & IN_CTRL) { out.set(i, "Ctrl enfoncé"); continue; }
      if (x & IN_CHAT) { out.set(i, "chat ouvert (texte tapé)"); continue; }
      if (isDead(env.dead, t)) { out.set(i, "tu étais mort"); continue; }
      if (t - last < (aspd > 0 ? 0.85 / aspd : AA_MIN)) { out.set(i, "attaque précédente en cours"); continue; }
    }
    last = t;
  }
  return out;
}
