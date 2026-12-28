/* Lancers REELS de sorts : fonctions PURES, sans DOM (testees sous Node).
   Le recorder note chaque APPUI sur Q W E R D F, qu'il ait lance le sort ou non (recharge, sort pas appris, mana, spam).
   Ici on retire les appuis qui ne peuvent pas etre un lancer :
   - double appui quasi simultane (< 0,25 s) ;
   - sort pas encore appris (rang 0, si les rangs ont ete enregistres) ;
   - appui pendant la recharge : delai ecoule depuis le dernier lancer < recharge du sort.
   La recharge vient de Data Dragon. Avec les rangs et la hate de competence enregistres (parties recentes) le calcul est exact ;
   sinon on prend la plus courte recharge du sort avec une grande marge (on prefere garder un doute que supprimer un vrai lancer).
   Les reactivations (Sylas E2, Lee Sin Q2…) restent des phases du meme lancer, comme dans spells.ts. */
import { recastOf } from "./spells";

/** 0 = tout afficher, 1 = equilibre (conseille), 2 = strict. */
export type CastMode = 0 | 1 | 2;
/** Rangs des sorts (0 = pas appris) et hate de competence releves pendant la partie (`haste` < 0 : hate non fournie par le jeu). */
export interface SkillSnap { t: number; q: number; w: number; e: number; r: number; haste: number }
export interface CastEnv {
  /** Champion (id Data Dragon). */
  champ: string;
  /** Recharge par rang (s) de Q, W, E, R, telle que Data Dragon la donne. Absente (hors ligne) : valeurs generiques prudentes. */
  cd?: Partial<Record<"Q" | "W" | "E" | "R", number[]>>;
  /** Sorts d'invocateur de D et F (ex. SummonerFlash). */
  summ?: { D?: string; F?: string };
  /** Rangs releves (tries par temps) : parties enregistrees avec cette version ou plus recente. */
  skills?: readonly SkillSnap[];
}
export interface CastRes {
  /** Vrai lancer (ou appui non concerne par le filtre : A, clic droit, objets). */
  keep: boolean;
  /** Phase du sort (0 = lancement, 1 = reactivation…), comme `assignPhases`. */
  ph: number;
  /** Motif quand l'appui est ecarte. */
  why?: string;
}
export interface CastOpts { mode: CastMode; /** Appuis que l'utilisateur a decide de garder malgre le filtre (indice dans `inputs`). */ force?: (i: number) => boolean }

/** Recharge de base (s) des sorts d'invocateur ; inconnu = 10 s. Smite a des charges : valeur basse volontairement. */
export const SUMM_CD: Record<string, number> = {
  SummonerFlash: 300, SummonerHaste: 240, SummonerHeal: 240, SummonerBarrier: 180, SummonerExhaust: 210, SummonerDot: 180,
  SummonerBoost: 210, SummonerTeleport: 360, SummonerSmite: 4, SummonerMana: 240, SummonerSnowball: 80,
};
export const DOUBLE_TAP = 0.25;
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

/** Pour chaque appui : est-ce un vrai lancer, et quelle phase du sort. Ne modifie pas `inputs`. */
export function resolveCasts(inputs: readonly { t: number; k: string }[], env: CastEnv, opts: CastOpts): CastRes[] {
  const out: CastRes[] = inputs.map(() => ({ keep: true, ph: 0 }));
  const order = inputs.map((_, i) => i).filter(i => Number.isFinite(inputs[i].t)).sort((a, b) => inputs[a].t - inputs[b].t || a - b);
  const st = new Map<string, { last: number; ph: number }>();
  for (const i of order) {
    const { t, k } = inputs[i];
    if (k.length !== 1 || !"QWERDF".includes(k)) continue;
    const s = st.get(k) ?? { last: -Infinity, ph: 0 }, rc = "QWER".includes(k) ? recastOf(env.champ, k) : undefined, gap = t - s.last, forced = !!opts.force?.(i);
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
