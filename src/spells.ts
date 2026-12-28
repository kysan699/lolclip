/* Sorts a plusieurs phases (Sylas E1/E2, Lee Sin Q1/Q2…) : fonctions PURES, sans DOM (testees sous Node).
   Riot n'indique pas quelle phase d'un sort a ete lancee : on la DEDUIT des touches enregistrees. Une nouvelle pression de la meme touche,
   moins de `win` secondes apres la precedente, est la reactivation du sort ; sinon c'est un nouveau lancement (phase 1).
   Les delais sont des ORDRES DE GRANDEUR (ils varient selon les patchs) : l'utilisateur peut corriger une action au clic droit. */

export interface Recast {
  /** Touche du sort (Q, W, E ou R). */
  key: "Q" | "W" | "E" | "R";
  /** Delai maximal (s) entre deux pressions pour que la seconde soit une reactivation. */
  win: number;
  /** Fichiers d'icone Data Dragon (`img/spell/`) de la phase 2, 3, 4… : plusieurs candidats par phase, le premier qui charge est retenu. */
  icons: string[][];
}

/** Table par champion (id Data Dragon en minuscules). Une entree fausse ou absente est SANS DANGER : l'icone de base reste affichee. */
export const RECASTS: Record<string, Recast[]> = {
  sylas: [{ key: "E", win: 3.5, icons: [["SylasE2.png"]] }],
  leesin: [
    { key: "Q", win: 3, icons: [["BlindMonkQTwo.png"]] },
    { key: "W", win: 3, icons: [["BlindMonkWTwo.png"]] },
    { key: "E", win: 4, icons: [["BlindMonkETwo.png"]] },
  ],
  akali: [{ key: "E", win: 3, icons: [["AkaliEb.png"]] }, { key: "R", win: 10, icons: [["AkaliRb.png"]] }],
  camille: [{ key: "Q", win: 3.5, icons: [["CamilleQ2.png"]] }, { key: "E", win: 2, icons: [["CamilleEDash2.png"]] }],
  zed: [{ key: "W", win: 5, icons: [["ZedW2.png"]] }],
  aatrox: [{ key: "Q", win: 4, icons: [["AatroxQ2.png"], ["AatroxQ3.png"]] }],
  yone: [{ key: "E", win: 6, icons: [["YoneE2.png"]] }],
  vex: [{ key: "R", win: 12, icons: [["VexR2.png"]] }],
  swain: [{ key: "E", win: 4, icons: [["SwainE2.png"]] }],
  lissandra: [{ key: "E", win: 4, icons: [["LissandraE2.png"]] }],
  leblanc: [{ key: "W", win: 4, icons: [["LeblancSlideM.png"]] }],
  gragas: [{ key: "Q", win: 4, icons: [["GragasQToggle.png"]] }],
  thresh: [{ key: "Q", win: 2.5, icons: [["ThreshQInternal.png"]] }],
  ziggs: [{ key: "W", win: 4, icons: [["ZiggsWToggle.png"]] }],
  lux: [{ key: "E", win: 5, icons: [["LuxLightstrikeToggle.png"]] }],
  draven: [{ key: "R", win: 6, icons: [["DravenRDoublecast.png"]] }],
  jhin: [{ key: "R", win: 10, icons: [["JhinRShot.png"], ["JhinRShot.png"], ["JhinRShot.png"]] }],
  quinn: [{ key: "R", win: 2, icons: [["QuinnRFinale.png"]] }],
};

/** Normalise un nom de champion (« Lee Sin », « LeBlanc », « Kha'Zix ») en cle de table. */
export const champId = (name: string | undefined | null) => (name ?? "").toLowerCase().replace(/[^a-z]/g, "");

export const recastOf = (champ: string | undefined | null, key: string): Recast | undefined =>
  RECASTS[champId(champ)]?.find(r => r.key === key);

/** Nombre de phases d'un sort (1 = sort simple). */
export const phaseCount = (r: Recast | undefined) => (r ? r.icons.length + 1 : 1);

/** Phase (0 = lancement, 1 = 1re reactivation…) de chaque touche enregistree, dans l'ordre fourni (tri par temps). Les touches sans sort a phases valent 0. */
export function assignPhases(inputs: readonly { t: number; k: string }[], champ: string | undefined | null): number[] {
  const out: number[] = new Array(inputs.length).fill(0), st = new Map<string, { n: number; t: number }>();
  for (let i = 0; i < inputs.length; i++) {
    const e = inputs[i], r = recastOf(champ, e.k);
    if (!r || !Number.isFinite(e.t)) continue;
    const s = st.get(e.k), max = r.icons.length;
    const ph = s && s.n < max && e.t - s.t >= 0 && e.t - s.t <= r.win ? s.n + 1 : 0;
    out[i] = ph; st.set(e.k, { n: ph, t: e.t });
  }
  return out;
}

/** Adresses candidates de l'icone de la phase `ph` (>= 1) : Data Dragon d'abord, puis le depot CommunityDragon (nom devine : `champion_e2.png`). */
export function iconCandidates(champ: string, key: string, ph: number, ddBase: string): string[] {
  const r = recastOf(champ, key); if (!r || ph < 1 || ph > r.icons.length) return [];
  const c = champId(champ), dd = ddBase ? r.icons[ph - 1].map(f => `${ddBase}/img/spell/${f}`) : [];
  return [...dd, `https://raw.communitydragon.org/latest/game/assets/characters/${c}/hud/icons2d/${c}_${key.toLowerCase()}${ph + 1}.png`];
}
/** Libelle de la touche : « E » (phase 1), « E2 » (reactivation)… */
export const phaseLabel = (key: string, ph: number) => (ph > 0 ? `${key}${ph + 1}` : key);
