/* REGISTRE CENTRAL des raccourcis : une ligne = la touche, son libelle dans l'aide et la palette, et l'action qui sera branchee par `bindKeys`.
   Aucune touche n'est codee ailleurs : l'editeur et le lecteur donnent seulement l'action de chaque identifiant. Module PUR (teste sous Node).
   Ecriture : « Ctrl+Maj+K », alternatives separees par « · ». Ctrl vaut Cmd sur Mac. Les lettres suivent le clavier (AZERTY ou QWERTY). */
import { parseKeys, type Cmd } from "./cmd";

export interface Shortcut { id: string; group: string; label: string; keys: string; kw?: string; /** L'action se repete tant que la touche est maintenue. */ repeat?: boolean }
const S = (group: string, rows: [id: string, keys: string, label: string, kw?: string, repeat?: 1][]): Shortcut[] => rows.map(([id, keys, label, kw, r]) => ({ id, group, label, keys, ...(kw ? { kw } : {}), ...(r ? { repeat: true } : {}) }));

export const EDITOR_KEYS: Shortcut[] = [
  ...S("Outils", [
    ["e.sel", "V", "Outil Sélection"], ["e.rz", "C", "Outil Lame : coupe là où tu cliques", "rasoir cutter"],
    ["e.cut", "Ctrl+K", "Couper la sélection à la tête de lecture", "scinder diviser rasoir"], ["e.cutall", "Ctrl+Maj+K", "Couper toutes les pistes à la tête de lecture", "scinder"],
    ["e.snap", "S", "Aimant : activer / couper", "magnetisme snapping"],
  ]),
  ...S("Sélection", [
    ["e.all", "Ctrl+A", "Tout sélectionner"], ["e.desel", "Ctrl+D · Ctrl+Maj+A · Échap", "Désélectionner"],
  ]),
  ...S("Zone", [
    ["z.in", "I", "Début de la zone ici", "in entree"], ["z.out", "O", "Fin de la zone ici", "out sortie"], ["z.sel", "X", "Zone = la sélection", "marquer clip"],
    ["z.clr", "Alt+X · Ctrl+Maj+X", "Effacer la zone", "in out"], ["z.goin", "Maj+I", "Aller au début de la zone"], ["z.goout", "Maj+O", "Aller à la fin de la zone"],
    ["z.lift", "Ctrl+Suppr", "Vider la zone (la place reste)", "prelever lift noir"], ["z.ext", "Alt+Suppr", "Extraire la zone et refermer", "ripple extraction"],
  ]),
  ...S("Montage", [
    ["e.copy", "Ctrl+C", "Copier"], ["e.cutc", "Ctrl+X", "Couper (presse-papiers)"], ["e.paste", "Ctrl+V", "Coller à la tête de lecture"], ["e.dup", "Ctrl+Maj+D", "Dupliquer la sélection (ou Alt + glisser)"],
    ["e.rpl", "Q", "Ripple : retirer du début du clip à la tête de lecture", "rogner gauche trim"], ["e.rpr", "W", "Ripple : retirer de la tête de lecture à la fin du clip", "rogner droite trim"],
    ["e.nl", "Alt+←", "Décaler la sélection d'une image à gauche", "nudge", 1], ["e.nr", "Alt+→", "Décaler la sélection d'une image à droite", "nudge", 1],
    ["e.nl5", "Alt+Maj+←", "Décaler la sélection de 5 images à gauche", "nudge", 1], ["e.nr5", "Alt+Maj+→", "Décaler la sélection de 5 images à droite", "nudge", 1],
    ["e.del", "Suppr", "Supprimer la sélection"], ["e.rip", "Maj+Suppr", "Supprimer et fermer le trou (ripple)"], ["e.off", "Maj+E", "Activer / désactiver la sélection", "visibilite calque"],
    ["e.undo", "Ctrl+Z", "Annuler", "", 1], ["e.redo", "Ctrl+Maj+Z · Ctrl+Y", "Rétablir", "", 1],
    ["e.mark", "M", "Poser un marqueur"], ["e.aa", "A", "Ajouter une auto-attaque (épée)", "aa attaque frise"],
  ]),
  ...S("Texte et calques", [
    ["s.big", "Alt+↑", "Agrandir le texte ou le calque", "taille police", 1], ["s.small", "Alt+↓", "Réduire le texte ou le calque", "taille police", 1],
    ["s.opup", "Alt+Maj+↑", "Opacité +5 %", "transparence", 1], ["s.opdn", "Alt+Maj+↓", "Opacité −5 %", "transparence", 1],
  ]),
  ...S("Lecture", [
    ["n.play", "Espace · K", "Lecture / pause"], ["n.j", "J", "Lecture arrière (encore : plus vite)", "shuttle reculer"], ["n.l", "L", "Lecture avant (encore : plus vite)", "shuttle avancer accelerer"],
    ["n.fb", "← · ,", "Image précédente", "", 1], ["n.ff", "→ · ; · .", "Image suivante", "", 1], ["n.fb5", "Maj+←", "Reculer de 5 images", "", 1], ["n.ff5", "Maj+→", "Avancer de 5 images", "", 1],
    ["n.b1", "Ctrl+Maj+←", "Reculer de 1 s", "", 1], ["n.f1", "Ctrl+Maj+→", "Avancer de 1 s", "", 1], ["n.b5", "Ctrl+←", "Reculer de 5 s", "", 1], ["n.f5", "Ctrl+→", "Avancer de 5 s", "", 1],
    ["n.pc", "↑", "Coupe précédente", "edit", 1], ["n.nc", "↓", "Coupe suivante", "edit", 1], ["n.home", "Home", "Aller au début du montage"], ["n.end", "End", "Aller à la fin du montage"],
    ["n.fs", "F", "Plein écran de l'aperçu"],
  ]),
  ...S("Timeline", [["n.zi", "+ · =", "Zoom avant", "", 1], ["n.zo", "- · _", "Zoom arrière", "", 1], ["n.zf", "Maj+Z", "Tout voir"]]),
  ...S("Projet", [["p.exp", "Ctrl+E", "Exporter la vidéo", "rendu mp4 short"], ["p.ver", "Ctrl+S", "Enregistrer une version", "sauvegarde snapshot"]]),
];
export const REPLAY_KEYS: Shortcut[] = [
  ...S("Lecteur", [
    ["r.play", "Espace · K", "Lecture / pause"], ["r.j", "J", "Lecture arrière (encore : plus vite)", "shuttle reculer"], ["r.l", "L", "Lecture avant (encore : plus vite)", "shuttle avancer accelerer"],
    ["r.b5", "←", "Reculer de 5 s", "", 1], ["r.f5", "→", "Avancer de 5 s", "", 1], ["r.b30", "Ctrl+←", "Reculer de 30 s", "", 1], ["r.f30", "Ctrl+→", "Avancer de 30 s", "", 1],
    ["r.b1", "Ctrl+Maj+←", "Reculer de 1 s", "", 1], ["r.f1", "Ctrl+Maj+→", "Avancer de 1 s", "", 1], ["r.fb", "Maj+← · ,", "Image précédente", "", 1], ["r.ff", "Maj+→ · ; · .", "Image suivante", "", 1],
    ["r.vu", "↑", "Volume +", "", 1], ["r.vd", "↓", "Volume −", "", 1], ["r.mute", "M", "Muet"], ["r.fs", "F", "Plein écran"],
  ]),
  ...S("Clip", [
    ["r.in", "I", "Définir le début ici"], ["r.out", "O", "Définir la fin ici"], ["r.clr", "X", "Effacer le début et la fin", "supprimer selection reinitialiser"], ["r.prev", "P", "Aperçu de la sélection"],
    ["r.exp", "E", "Créer le clip", "exporter couper"], ["r.exped", "Maj+E", "Créer le clip et l'éditer", "exporter editeur 9:16 short"], ["r.q", "Q", "Ajouter la sélection à la file"],
  ]),
  ...S("Moments forts", [["r.nx", "N", "Moment fort suivant"], ["r.pv", "B", "Moment fort précédent"]]),
  ...S("Vue", [["r.lp", "V", "Vue précise : afficher / masquer", "loupe image precision"]]),
];
/** Decrits ici pour l'aide et les conflits ; geres par main.ts et cmd.ts. */
export const APP_KEYS: Shortcut[] = [
  ...S("Application", [["a.pal", "Ctrl+Maj+P", "Palette : retrouver n'importe quelle action"], ["a.keys", "?", "Cette aide"],
    ["p.1", "Alt+1", "1re page du menu (Alt+2, 3… : les suivantes)"]]),
  ...S("Liste des parties", [["g.fav", "F", "Favori"], ["g.ren", "F2", "Renommer"], ["g.del", "Suppr", "Supprimer"]]),
];
const ALL = [...EDITOR_KEYS, ...REPLAY_KEYS, ...APP_KEYS];
export const shortcut = (id: string): Shortcut | undefined => ALL.find(s => s.id === id);

/** Branche les actions sur une table. Un identifiant sans action est signale (oubli) et n'est pas enregistre. `when` : condition d'affichage et d'execution. */
export function bindKeys(table: readonly Shortcut[], run: Record<string, () => void | boolean>, when: Record<string, () => boolean> = {}): Cmd[] {
  const lost = [...table.filter(s => !run[s.id]).map(s => s.id), ...Object.keys(run).filter(id => !table.some(s => s.id === id))];
  if (lost.length) console.error("[raccourcis] identifiants sans correspondance :", lost.join(", "));
  return table.filter(s => run[s.id]).map(s => ({ ...s, run: run[s.id], ...(when[s.id] ? { when: when[s.id] } : {}) }));
}
export const isMac = () => typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
/** Touches telles qu'on les lit : « Ctrl+Maj+K », ou « ⇧⌘K » sur Mac. */
export const keyText = (keys: string, mac = isMac()) => !mac ? keys : keys.split(" · ").map(k => {
  const p = k.length > 1 ? k.split("+") : [k], key = p.pop()!, m = (x: string) => p.includes(x);
  return (m("Alt") ? "⌥" : "") + (m("Maj") ? "⇧" : "") + (m("Ctrl") ? "⌘" : "") + ({ Suppr: "⌫", "Échap": "esc" }[key] ?? key);
}).join(" · ");
/** Texte d'infobulle avec le raccourci a jour : withKeys("e.rz", "Lame") = « Lame (C) ». */
export function withKeys(id: string, text: string): string { const s = shortcut(id); return s ? `${text} (${keyText(s.keys)})` : text; }
export const combosOf = (s: Shortcut) => parseKeys(s.keys);
