/* Compilateur « demande ecrite ou dictee » -> brouillon de preset. Entierement local et DETERMINISTE : des regles et des mots-cles, aucun service d'IA,
   aucune cle, aucun reseau. Meme phrase = meme preset. Ce qui n'est pas compris est signale dans `issues`, jamais devine en silence.
   Module PUR (teste sous Node). Rien n'entre dans presetstore.ts sans passer par `validateDraft`. */
import { blankPreset, defaultAuto, FX_SHORT, FX_TARGETS, RULE_BOUNDS, sanitizePreset, isAnchor, TARGETS, TR_MIXED, type FxDefLite, type FxRule, type FxTarget, type Look, type MontagePreset, type Target } from "./montage";

export interface Catalog { /** Null = effet inconnu. */ fx(kind: string): FxDefLite | null; trans(kind: string): boolean }
export interface Issue { level: "info" | "warn"; code: "vide" | "inconnu" | "ambigu" | "borne" | "non-gere" | "moments"; text: string }
export interface Draft {
  preset: MontagePreset; /** Identifiants des regles demandees (les autres sont des valeurs par defaut). */ asked: string[];
  issues: Issue[]; /** « mets-le en favori » */ favorite: boolean; /** Un nom etait donne dans la demande. */ named: boolean;
  /** Au moins une consigne a ete reconnue. Faux : rien a enregistrer. */ understood: boolean;
}
/** Une ligne de l'apercu. `id` se passe a `removeRule`. */
export interface RuleView { id: string; ico: string; title: string; detail: string; asked: boolean; /** Regle ancree sur un moment. */ anchor: boolean }

/* ---------- lecture du texte ---------- */
/** Minuscules sans accents, caractere pour caractere : les positions restent celles du texte d'origine. */
const plain = (s: string) => [...s.normalize("NFC")].map(c => { const f = c.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(); return c.length === 1 && f.length === 1 ? f : c.length === 1 ? c : " ".repeat(c.length); }).join("").replace(/[’`]/g, "'");
const WORDS: Record<string, number> = { un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10, douze: 12, quinze: 15, vingt: 20, trente: 30, quarante: 40, "quarante-cinq": 45, "quarante cinq": 45, cinquante: 50, soixante: 60 };
const NUM = `(?:\\d+(?:[.,]\\d+)?|(?:une )?demi(?:e)?|quarante[- ]cinq|${Object.keys(WORDS).filter(w => !/cinq$/.test(w) || w === "cinq").sort((a, b) => b.length - a.length).join("|")})`;
const TIME = `(${NUM})[- ]?(ms|millisecondes?|s|secs?|secondes?|min|mins|minutes?)(?![a-z])`;
const value = (w: string) => (/demi/.test(w) ? 0.5 : WORDS[w] ?? Number(w.replace(",", ".")));
const secs = (n: string, u: string) => value(n) * (/^(ms|milli)/.test(u) ? 0.001 : /^min/.test(u) ? 60 : 1);
const LINK = /,(?!\d)|\bet\b|\bpuis\b|\bensuite\b|\bavec\b/g;

type FxKey = string;   // effet du catalogue, ou "slow" | "ramp" | "dyn" (zoom dynamique du plan) | "spot"
const FX: [FxKey, RegExp][] = [
  ["ramp", /speed ?ramp\w*|rampes? de vitesse|acceler\w+ puis (?:un |au )?ralenti\w*/g], ["slow", /ralenti\w*|slow[- ]?mo(?:tion)?\b|slow\b/g],
  ["bw", /noirs? et blancs?|desatur\w+|sans couleurs?/g], ["grain", /grains?(?: de pellicule)?|pellicule|vieux films?/g], ["chroma", /aberrations?(?: chromatiques?)?(?: legere)?|decalages? (?:des|de) couleurs?/g], ["impact", /(?:effets?|coups?) d'impacts?/g],
  ["fadein", /ouvertures? en fondu|fondus? d'ouverture|fade[- ]?in/g], ["fadeout", /fermetures? en fondu|fondus? de (?:fermeture|sortie)/g],
  ["zout", /zooms? arriere\w*|dezoom\w*/g], ["dyn", /zooms? dynamiques?/g], ["zin", /zooms? (?:tres )?(?:lents?|progressifs?|doux|avant|en avant)(?: progressifs?)?/g],
  ["punch", /zoom punch|punch(?:es)?(?: zoom)?|zooms?\b|zoomer?\b|zoome\b/g], ["mblur", /flous? de mouvements?|motion blur|flous?\b/g],
  ["bars", /bandes? (?:noires?|cinema)|letterbox/g], ["vig", /vignett\w*(?: cinema)?|vignetage/g], ["dip", /fondus? (?:au |en )?noir|fade[- ]?out|ecran noir/g],
  ["flash", /(?<!\bsorts? )flash\w*(?: blancs?)?(?! d'invocateur)|flaches?\b|eclairs?\b/g], ["shake", /(?:camera )?shake|trembl\w+|secou\w+|vibration\w*/g], ["glitch", /gli?t?ch\w*/g], ["spot", /spot ?lights?|projecteurs?/g],
];
const AT: [FxTarget | "strong", RegExp][] = [
  ["multikill", /(?:multi|doubles?|triples?|quadra|penta)[- ]?(?:kills?|quilles?|kils?|frags?)|\bpentas?\b|\bquadras?\b/g],
  ["kill", /\bkills?\b|\bkilles?\b|\bquilles?\b|\bkils?\b|\bfrags?\b|\beliminations?\b|\bje tue\b|(?<=\bchaque )qu'ils?\b/g],
  ["death", /\bmorts?\b|\bje meurs\b|\bdeaths?\b/g], ["assist", /\bassists?\b|\bassistances?\b/g],
  ["objective", /\bobjectifs?\b|\bdragons?\b|\bdrakes?\b|\bbarons?\b|\bnash\w*|\bherauts?\b|\bheralds?\b|\btours?\b|\btourelles?\b|\binhib\w*/g],
  ["beat", /\b(?:sur le |au |en |le )?(?:rythme|tempo|beats?)(?: de (?:la|ma) musique)?\b/g], ["peak_audio", /\bpics? (?:du|de) sons?\b|\bpics? (?:audio|sonores?)\b|\bsons? forts?\b/g], ["scene_cut", /\bchangements? de plans?\b|\bcoupes?\b(?= de plan|$)/g], ["flash", /\bsorts? flash\b|\bflash d'invocateur\b/g], ["impact", /\bimpacts?\b/g],
  ["strong", /\bmoments? forts?\b|\btemps forts?\b|\bhighlights?\b/g],
  ["whole", /\b(?:sur |pendant |tout au long de )?(?:toute la video|tout le (?:montage|clip)|toute la duree)\b|\ben permanence\b|\bdu debut a la fin\b/g],
  ["start", /\bau (?:tout )?debut\b|\ben intro\w*/g], ["end", /\ba la (?:toute )?fin\b|\ben outro\b|\bpour finir\b/g],
];
/** Ancrage naturel d'un effet quand la demande n'en donne pas. */
const HOME: Record<string, FxTarget> = { vig: "whole", bars: "whole", grain: "whole", chroma: "whole", dip: "end", fadein: "start", fadeout: "end" };
const PCT = new Set(["punch", "impact", "zin", "zout", "flash", "dip", "vig", "bw", "grain"]);   // effets dont l'intensite se dit en pourcentage
const SKIP = new Set(("passe passent utilise utiliser bascule lance cale calee cales cree creer creez moi fais faire fait genere generer generez un une le la les l des de du d a au aux en et ou puis ensuite avec sans pour par sur sous dans qui que quoi se sa son ses mon ma mes ton ta tes je tu il on nous vous veux voudrais aimerais peux peut stp plait svp merci alors aussi encore tout tous toute toutes chaque quand lorsque des moment moments fois effet effets preset presets montage montages video videos clip clips partie parties jeu lol league legends ajoute ajouter ajoutes ajoutez rajoute mets met mettre mettez pose poser applique appliquer place placer apres avant pendant durant juste chaque leger legere legers petit petite petits gros grosse gros grand grande fort forte forts puissant puissante intense intenses doux douce subtil subtile rapide rapides court courte long longue lent lente bien tres peu plus moins trop max maximum minimum environ garde garder gardes conserve conserver uniquement seulement ne pas ni y ait soit est sont ce cet cette ca c'est s'il si lui elle style type genre duree dure totale secondes seconde minute minutes nouveau nouvelle video format image ecran impact action actions moment blanc blanche plan plans entre deux un personnage champion resume mais quelqu'un quelqu jusqu fasse nouvelle donne toujours seule seul maximal minimal environ after each every before with and the add create make on in").split(" "));

interface Tok { s: number; e: number; fx?: FxKey; at?: FxTarget | "strong" }
interface Clause { es: Tok[]; ts: Tok[]; pre: boolean; closed?: boolean }

/** Transforme une demande en brouillon. Ne lance jamais d'erreur ; `understood` est faux si rien n'a ete reconnu. */
export function compilePrompt(text: string, cat: Catalog): Draft {
  const src = text.slice(0, 1200).normalize("NFC"), p = blankPreset("Preset généré"), issues: Issue[] = [], asked = new Set<string>();
  let t = plain(src), favorite = false, named = false, cutSet = false, periodic = false;
  const warn = (code: Issue["code"], msg: string, level: Issue["level"] = "warn") => { if (!issues.some(i => i.text === msg)) issues.push({ level, code, text: msg }); };
  const blank = (s: number, e: number) => { t = t.slice(0, s) + " ".repeat(e - s) + t.slice(e); };
  /** Cherche un motif, efface ce qui est reconnu et retourne le resultat (null si absent). */
  const eat = (re: RegExp): RegExpExecArray | null => { const m = re.exec(t); if (m) blank(m.index, m.index + m[0].length); return m; };
  const auto = () => (p.auto ??= defaultAuto()), neg = (i: number) => /(?:\bsans|\bpas de|\bpas d'|\baucune?|\bni|\bretire\w*|\benleve\w*)\s+(?:(?:de|les?|la|des) )?$/.test(t.slice(Math.max(0, i - 24), i));

  t = t.replace(/\bafter\b/g, "apres").replace(/\bbefore\b/g, "avant ");
  // « 1 minute 30 », « une minute et demie » -> « 90 s », sur la meme longueur
  t = t.replace(new RegExp(`(${NUM}) ?(?:minutes?|mins?|mn) ?(?:et )?(demie?|\\d{1,2}|dix|quinze|vingt|trente|quarante|quarante[- ]cinq|cinquante)(?: ?s(?:ec\\w*)?)?(?![\\w%])(?! (?:avant|apres))`, "g"), (m, a, b) => `${Math.round(value(a) * 60 + (/^demi/.test(b) ? 30 : value(b)))} s`.padEnd(m.length).slice(0, m.length));

  t = t.replace(/\b(rythme|tempo|beats?) de (?:la |ma |notre )?musique\b/g, (m, w) => w.padEnd(m.length));
  // nom, favori, titre : lus avant tout, leur texte libre ne doit pas etre pris pour une consigne
  const nm = /(?:\bqui s'(?:appelle|intitule)|\b(?:nomme|appelle|appele|intitule)e?(?:[- ]l[ea])?)\s*:?\s+(?:["«“]\s*([^"»”]+?)\s*["»”]|([^"«“.,;\n]+?)(?=\s*(?:$|[.,;\n]|\bet\b|\bpuis\b|\bavec\b|\bqui\b)))/.exec(t);
  if (nm) { const at = nm.index + nm[0].lastIndexOf(nm[1] ?? nm[2]), n = src.slice(at, at + (nm[1] ?? nm[2]).length).trim().slice(0, 60); if (n) { p.name = n; named = true; } blank(nm.index, nm.index + nm[0].length); }
  if (eat(/(?:\bet\s+)?(?:\b(?:mets?|ajoutes?|marques?)(?:[- ]l[ea])?\s+)?\b(?:en|aux|dans (?:les|mes))\s+favoris?\b/)) favorite = true;
  const cap = eat(/\b(sans |pas de )?(?:des |les |de )?(?:sous[- ]?titres?|legendes?)\b/); if (cap && !cap[1]) { auto().captions = true; asked.add("captions"); warn("ambigu", "Les sous-titres affichent le nom du moment (« Double kill »), pas ce que tu dis dans la vidéo.", "info"); }
  const ti = /\btitre\s*:?\s*["«“]\s*([^"»”]+?)\s*["»”]/.exec(t);
  if (ti) { const at = ti.index + ti[0].lastIndexOf(ti[1]); p.title = { on: true, text: src.slice(at, at + ti[1].length).slice(0, 80), dur: 3 }; asked.add("title"); blank(ti.index, ti.index + ti[0].length); }
  else { const m = eat(/\b(sans |pas de )?(?:un |le |mon )?titres?\b(?!\s*de)/); if (m && !m[1]) { p.title.on = true; asked.add("title"); } }

  // plan de secours : contient des noms de moments, donc lu avant les regles
  let policy: FxRule["fallbackPolicy"];
  const none = "(?:s'il n'y a (?:pas|aucun|aucune)|si aucune?|si pas|sans aucun|sinon)[^,.;]*?[, ]\\s*";
  if (eat(new RegExp(none + "[^,.;]*?\\bau debut\\b"))) policy = "start";
  else if (eat(new RegExp(none + "[^,.;]*?\\bgarde\\w* (?:toute )?la video(?: entiere)?"))) { auto().fallback = "whole"; asked.add("fallback"); }
  else if (eat(new RegExp(none + "(?:ne (?:fais|monte|mets?)\\w* )?rien\\b"))) { auto().fallback = "stop"; asked.add("fallback"); }
  if (eat(/\b(?:coupe\w*|enleve\w*|retire\w*|supprime\w*) les (?:silences?|blancs?)(?: s'il n'y a (?:pas|aucun)[^,.;]*| si aucun[^,.;]*)?/)) { auto().fallback = "silence"; asked.add("fallback"); }

  // recette generale
  const te = eat(/\b(\w+)(?: punch| blancs?)? (?:en|comme|pour les|pour la) transitions?\b/);
  if (te) {
    const k = /^flash|^flach/.test(te[1]) ? "fadewhite" : /^zoom/.test(te[1]) ? "zoomin" : /^fondu/.test(te[1]) ? "fade" : /^flou/.test(te[1]) ? "hblur" : /^pixel/.test(te[1]) ? "pixelize" : null; asked.add("trans");
    if (k) p.trans.kind = k; else warn("non-gere", `« ${te[1]} » n'existe pas en transition : fondu utilisé.`);
  }
  const tr = te ? null : eat(/\b(sans |pas de |aucune )?(?:des |de |les )?transitions?\b(?:\s+(?:en|de|type|par|avec|style|au|a|des|un|une))*(?:\s+(vari\w+|melang\w+|altern\w+|fondus? (?:au |en )?noir|noires?|fondus?(?: enchaines?)?|flash(?: blancs?)?|blanc\w*|whip(?: pan)?|floue?s?|glisse?\w*|balaya\w*|cercles?|zooms?|pixel\w*|rapides?|franches?|lentes?|douces?))?/);
  if (tr) {
    asked.add("trans"); const k = tr[2] ?? "";
    if (tr[1] || /^franche/.test(k)) p.trans.on = false;
    else {
      p.trans.kind = /^(vari|melang|altern)/.test(k) ? TR_MIXED : /noir/.test(k) ? "fadeblack" : /^(flash|blanc)/.test(k) ? "fadewhite" : /^(whip|flou|rapide)/.test(k) ? "hblur" : /^gliss/.test(k) ? "slideleft" : /^bala/.test(k) ? "wipeleft" : /^cercle/.test(k) ? "circleopen" : /^zoom/.test(k) ? "zoomin" : /^pixel/.test(k) ? "pixelize" : "fade";
      p.trans.dur = /^rapide/.test(k) ? 0.25 : /^(lente|douce)/.test(k) ? 0.8 : 0.4;
    }
  }
  const look = (re: RegExp, l: Look) => { const m = eat(re); if (m) { auto().look = l; asked.add("look"); } };
  // « noir et blanc sur chaque mort » est un effet ; « en noir et blanc » seul est un rendu de toute la video
  if (!/\bnoirs? et blancs?\s+(?:a|au|aux|sur|pendant|apres|avant|quand|lors|des)\b(?!\s+(?:la )?(?:toute|tout)\b)/.test(t) && !/\b(?:a|sur|apres|avant|quand|pendant)\s+(?:chaque|chacun\w*|les?|mes|la|un|je)\s[^.;!?,]{0,40}?,?\s*(?:passe\w*|mets?|met|bascule\w*|un|du|en)?\s*(?:en |au |un )?noirs? et blancs?\b/.test(t)) look(/\b(?:en )?noir et blanc\b/, "nb");
  for (const [w, l] of [["vi(?:f|fs|ve|ves)|satur\\w+", "vif"], ["cinema\\w*", "cinema"], ["chaud\\w*", "chaud"], ["froid\\w*", "froid"]] as [string, Look][]) look(new RegExp(`\\b(?:couleurs?|rendu|look|style|ambiance|filtre|teintes?)\\s+(?:plus |tres |bien )?(?:${w})\\b`), l);
  if (eat(/\b(?:normalis\w+|egalis\w+|augmente\w*|monte\w*)\s+(?:le |du |mon )?(?:volume|son|audio)\b|\b(?:volume|son) (?:normalise|plus fort|fort)\b/)) { auto().loud = -14; asked.add("loud"); }
  const act = eat(/\b(sans |masque\w* |cache\w* |pas de )?(?:affich\w+ |montr\w+ |avec )?(?:la |les |mes |l')?(?:frise(?: d'actions?)?|overlay(?: d'actions?)?|(?<=(?:affich\w+|montr\w+|avec|masque\w*|cache\w*|sans) (?:la |les |mes |l')?)(?:sorts|touches|actions))\b/);
  if (act) { p.actions = { on: true, visible: !act[1], scale: 100 }; asked.add("actions"); }
  for (const [re, aspect, layout] of [[/\b9 ?[:/x] ?16\b|\bneuf seize\b|\bvertical\w*|\btik ?toks?\b|\bshorts?\b|\breels?\b/, "9:16", "blur"], [/\b16 ?[:/x] ?9\b|\bseize neuf\w*|\bhorizontal\w*|\bpaysage\b|\byoutube\b/, "16:9", "center"], [/\b1 ?: ?1\b|\bcarree?\b/, "1:1", "blur"], [/\b4 ?[:/] ?5\b|\bportrait\b|\binstagram\b/, "4:5", "blur"]] as [RegExp, string, "blur" | "center"][]) {
    while (eat(re)) if (!asked.has("format")) { p.format = { on: true, aspect, layout }; asked.add("format"); } else if (p.format.aspect !== aspect) warn("ambigu", `Plusieurs formats demandés : ${p.format.aspect} gardé.`);
  }
  if (eat(/\b(?:fond|arriere[- ]plan) floue?\b/)) { p.format.layout = "blur"; asked.add("format"); }
  if (eat(/\bdeux zones\b|\bsplit(?: screen)?\b|\bface ?cam\b/)) { p.format.layout = "split"; asked.add("format"); }
  if (eat(/\b(?:pilote|mode) auto\w*\b|\bpilote\b|\badapte\w*(?:[- ]toi)?(?: tout)?(?: a (?:la|chaque) video)?\b/)) { auto().pilot = true; asked.add("pilot"); }
  if (eat(/\bexport\w*(?: (?:auto\w*|direct\w*|ensuite|a la fin|tout seul|la video))*/)) { p.export = true; asked.add("export"); }
  if (eat(/\b(?:de la |une? |avec |mets? )*(?:musique|bande[- ]son)\b/)) warn("non-gere", "La musique se choisit à la main : bouton « Modifier », étape 10.");
  const un = eat(/\b(?:emojis?|stickers?|bruitages?|effets? sonores?|voix off|voix|textes?)\b/); if (un) warn("non-gere", `« ${un[0].trim()} » : un preset ne sait pas encore le faire.`);

  // marges et durees : seulement si la phrase parle de decoupe, sinon « 1 s avant et 1 s apres » decrirait un effet
  const mg = new RegExp(`${TIME}\\s+avant\\s*(?:,|et)?\\s*${TIME}\\s+apres`).exec(t);
  if (mg && !FX.some(([, re]) => { re.lastIndex = 0; return re.test(t.slice(Math.max(0, t.lastIndexOf(".", mg.index)), mg.index)); })) {
    p.cut.auto = false; p.cut.pre = secs(mg[1], mg[2]); p.cut.post = secs(mg[3], mg[4]); asked.add("cut"); cutSet = true; blank(mg.index, mg.index + mg[0].length);
  }
  const cd = eat(new RegExp(`(?:\\b(?:au )?max(?:imum)?\\s+|\\bau plus\\s+|\\bpas plus d')?(?:(?:une?|1)\\s+(?:seule )?fois\\s+)?\\btoutes? les\\s+${TIME}(\\s+(?:au )?max(?:imum)?|\\s+au plus)?`))
    ?? eat(new RegExp(`\\b(?:cooldown|delai|ecart|espace\\w*|pause)\\s+(?:minimum |minimal |mini |d'au moins |de |d')*${TIME}`));
  let cool: number | undefined;
  if (cd) { const i = cd.findIndex((x, n) => n > 0 && x !== undefined && /^(ms|milli|s|sec|min)/.test(x)); cool = Math.round(secs(cd[i - 1], cd[i]) * 1000); periodic = /toutes? les/.test(cd[0]) && !/max|au plus|pas plus|fois/.test(cd[0]); }
  const dm = eat(new RegExp(`\\b(?:videos?|montages?|clips?|dure\\w*|moins de|environ|fasse|max(?:imum)?)\\s*(?:totale? |finale? )?(?:de |d'|max(?:imum)? |fasse )*(?:moins de |environ )?${TIME}(?:\\s+max(?:imum)?)?`)) ?? eat(new RegExp(`${TIME}\\s+(?:max(?:imum)?|au total|en tout)\\b`));
  if (dm) { const v = secs(dm[1], dm[2]), c = Math.min(180, Math.max(5, Math.round(v))); p.cut.target = c; asked.add("cut"); if (c !== Math.round(v)) warn("borne", `Durée visée ramenée à ${c} s (de 5 à 180 s).`); }
  const pr = eat(/\bpriorit(?:e|aires?)\b(?:\s+(?:(?:tres )?(haute|elevee|maximale|basse|faible)|(?:de |a )?(\d+)))?/);
  const priority = pr ? (pr[2] ? Math.min(10, Number(pr[2])) : /basse|faible/.test(pr[1] ?? "") ? 2 : 8) : undefined;

  // regles ancrees : phrase par phrase
  const rules: FxRule[] = [], speedK = new Set<Target>(), zoomK = new Set<Target>(), spotK = new Set<Target>(), wantCut = new Set<Target>(), loose = new Set<Target>(), used = new Set<Target>();
  let last: Tok[] = [], penta = false; const times = new Set<string>();   // durees deja utilisees
  const inWin = (s: string) => {   // reglages dits a cote d'un effet
    const out: { a?: number; pct?: number; len?: number } = {}, pc = /(\d+(?:[.,]\d+)?) ?(?:%|pour ?cents?)/.exec(s), x = /(?:x ?([1-4](?:[.,]\d+)?)|([1-4](?:[.,]\d+)?) ?x)\b/.exec(s), du = new RegExp(TIME).exec(s);
    if (pc) out.pct = Number(pc[1].replace(",", ".")) / 100; else if (x) out.pct = value(x[1] ?? x[2]) - 1;
    if (du) { out.len = secs(du[1], du[2]); times.add(du[0]); }
    if (/\b(gros|grosse|forte?s?|puissante?s?|intenses?|violente?s?|grande?s?|enorme)\b/.test(s)) out.a = 1; else if (/\b(leger\w*|petite?s?|doux|douce|subtile?s?|faibles?|discret\w*)\b/.test(s)) out.a = -1;
    if (out.len === undefined && /\b(rapides?|brefs?|breve|courte?s?)\b/.test(s)) out.len = -1; else if (out.len === undefined && /\b(longs?|longue|lente?s?)\b/.test(s)) out.len = -2;
    return out;
  };
  for (const sent of splitSentences(t)) {
    const S = t.slice(sent[0], sent[1]), toks: Tok[] = [], taken = new Array<boolean>(S.length).fill(false);
    const scan = (list: [string, RegExp][], key: "fx" | "at") => { for (const [k, re] of list) for (const m of S.matchAll(re)) { const s = m.index, e = s + m[0].length; if (taken.slice(s, e).some(Boolean)) continue; taken.fill(true, s, e); toks.push({ s, e, [key]: k } as Tok); if (/penta|quadra|triple|double/.test(m[0]) && key === "at") penta = true; } };
    scan(FX, "fx"); scan(AT as [string, RegExp][], "at"); toks.sort((a, b) => a.s - b.s);
    if (!toks.length) continue;
    const link = (s: string) => { LINK.lastIndex = 0; return LINK.test(s); }, rel = (i: number) => /(?:apres|avant|sur|pendant|a|lors de|quand|des que)\s+(?:(?:chaque|chacun\w*(?: de)?|les?|mes|tes|la|un|une|tous|de)\s+)*$/.test(S.slice(0, toks[i].s)) || ["whole", "start", "end"].includes(toks[i].at ?? "");
    // propositions : « effets + moments » ou « moments + effets »
    const cl: Clause[] = []; let c: Clause = { es: [], ts: [], pre: false };
    const open = () => { if (c.es.length || c.ts.length) cl.push(c); c = { es: [], ts: [], pre: false }; };
    toks.forEach((k, i) => {
      const gap = S.slice(i ? toks[i - 1].e : 0, k.s);
      if (k.fx) { if (c.closed || (c.es.length && c.ts.length && !c.pre)) open(); c.es.push(k); return; }
      const nextFx = toks.slice(i + 1).find(x => x.fx) !== undefined && !!toks[i + 1]?.fx;
      if (c.es.length && link(gap) && rel(i) && nextFx) { open(); c.pre = true; c.ts.push(k); return; }                      // « …, apres chaque mort un flash »
      if (c.es.length && c.pre && !link(gap)) { const e = c.es.pop()!; open(); c.es.push(e); c.ts.push(k); c.closed = true; return; }   // « apres chaque kill un zoom et un flash sur les multikills »
      if (!c.es.length && !c.ts.length) c.pre = true;
      c.ts.push(k);
    });
    open();
    const mine: FxRule[] = [];
    for (const k of toks) {   // « garde mes multikills au ralenti » : le moment choisit aussi la decoupe
      const sel = /\b(?:garde\w*|conserv\w*|seulement|uniquement|que|montages? (?:de|avec)|compil\w*(?: de)?|best[- ]?of(?: de)?)\s+(?:(?:que|seulement|uniquement|tous|toutes|mes|les|des)\s+)*$/.test(S.slice(0, k.s));
      if (sel && k.at) for (const y of k.at === "strong" ? ["kill", "multikill"] as Target[] : TARGETS.some(z => z[0] === k.at) ? [k.at as Target] : []) wantCut.add(y);
    }
    cl.forEach((x, n) => {
      if (!x.es.length) { for (const k of x.ts) if (k.at === "strong") { loose.add("kill"); loose.add("multikill"); } else if (TARGETS.some(y => y[0] === k.at)) loose.add(k.at as Target); return; }
      let ts = x.ts, inherited = false;
      if (!ts.length && cl[n + 1]?.pre && cl[n + 1].ts.length) ts = cl[n + 1].ts;
      if (!ts.length) { ts = (n > 0 ? cl[n - 1].ts : []); if (!ts.length) ts = last; inherited = true; }
      if (ts.length && !inherited) last = ts;
      // decalage : « 2 s apres chaque kill », « avant chaque kill », « apres chaque kill »
      const anchorTok = x.ts[0], area = anchorTok ? S.slice(x.pre ? 0 : x.es[x.es.length - 1].e, anchorTok.s) : "", om = new RegExp(`(pendant |durant |de |d')?${TIME}\\s+(apres|avant)\\b(?!.*\\b(?:apres|avant)\\b)`).exec(area);
      const dir = /\b(apres|avant)\b(?!.*\b(?:apres|avant)\b)/.exec(area)?.[1]; let offset: number | undefined, offText = "";
      if (om && !om[1]) { times.add(new RegExp(TIME).exec(om[0])![0]); offset = Math.round(secs(om[2], om[3]) * 1000) * (om[4] === "avant" ? -1 : 1); offText = om[0]; } else if (dir === "apres") offset = 0;
      let chain: { end: number } | null = null;
      x.es.forEach((k, i) => {
        const prevEnd = Math.max(0, ...toks.filter(y => y.e <= k.s).map(y => y.e)), nextStart = Math.min(S.length, ...toks.filter(y => y.s >= k.e).map(y => y.s));
        const L0 = S.slice(prevEnd, k.s), R0 = S.slice(k.e, nextStart); LINK.lastIndex = 0; let cutL = 0; for (const m of L0.matchAll(LINK)) cutL = m.index + m[0].length; const r1 = R0.search(new RegExp(LINK.source));
        const w = inWin((L0.slice(cutL) + " | " + (r1 >= 0 ? R0.slice(0, r1) : R0)).replace(offText || "\u0000", " ")), def = cat.fx(k.fx!);
        if (neg(sent[0] + k.s)) return;
        const many = /\b(deux|trois|quatre|plusieurs|[2-9])\s+(?:\w+\s+)?$/.exec(L0.slice(cutL)); if (many) warn("non-gere", `« ${many[1]} » : un seul effet « ${fxLabel(k.fx!)} » est posé par moment.`);
        if (w.len === undefined && !x.pre && x.ts.length) {   // « un zoom sur les kills pendant 2 s »
          const lt = x.ts[x.ts.length - 1], after = new RegExp(`^\\s*(?:de|d'|pendant|durant)\\s*${TIME}(?!\\s+(?:avant|apres))`).exec(S.slice(lt.e));
          if (after) { w.len = secs(after[1], after[2]); times.add(new RegExp(TIME).exec(after[0])![0]); }
        }
        const seq = i > 0 && /\b(puis|ensuite|suivi)\b/.test(S.slice(x.es[i - 1].e, k.s));
        let to: (FxTarget | "strong")[] = ts.map(y => y.at!);
        const own = inherited && HOME[k.fx!]; if (own) to = [own];
        if (!to.length) { to = [HOME[k.fx!] ?? "kill"]; if (!HOME[k.fx!]) warn("ambigu", `Moment non précisé pour « ${fxLabel(k.fx!)} » : j'ai choisi chaque kill.`); }
        const at = [...new Set(to.flatMap(y => (y === "strong" ? (["kill", "multikill"] as FxTarget[]) : [y])))], tg = at.filter(y => TARGETS.some(z => z[0] === y)) as Target[];
        tg.forEach(y => used.add(y));
        if (k.fx === "slow" || k.fx === "ramp") {
          if (!tg.length) { warn("non-gere", "Le ralenti se pose sur un moment (kill, mort…), pas sur toute la vidéo."); return; }
          p.speed.on = true; if (k.fx === "ramp") p.speed.mode = "ramp"; else if (w.pct !== undefined && w.pct > 0) p.speed.factor = [0.25, 0.5, 0.75].reduce((a, b) => (Math.abs(b - w.pct!) < Math.abs(a - w.pct!) ? b : a)); else if (w.a === 1) p.speed.factor = 0.25; else if (w.a === -1) p.speed.factor = 0.75;
          tg.forEach(y => speedK.add(y)); asked.add("speed"); return;
        }
        if (k.fx === "dyn") { p.zoom.on = true; if (w.pct) p.zoom.z1 = Math.min(3, Math.max(1.05, 1 + w.pct)); tg.forEach(y => zoomK.add(y)); asked.add("zoom"); return; }
        if (k.fx === "spot") { p.spot.on = true; tg.forEach(y => spotK.add(y)); asked.add("spot"); return; }
        if (!def) { warn("inconnu", `Effet indisponible : ${fxLabel(k.fx!)}.`); return; }
        const name = fxLabel(k.fx!), base: Partial<FxRule> = {};
        if (w.pct !== undefined && PCT.has(k.fx!)) { base.a = Math.min(def.hi, Math.max(def.lo, w.pct)); if (Math.abs(base.a - w.pct) > 1e-6) warn("borne", `${name} : intensité ramenée à ${Math.round(base.a * 100)} % (de ${Math.round(def.lo * 100)} à ${Math.round(def.hi * 100)} %).`); }
        else if (w.a) base.a = round3(w.a > 0 ? def.a + (def.hi - def.a) / 2 : def.a - (def.a - def.lo) / 2);
        if (w.len !== undefined) { const v = w.len === -1 ? def.len * 0.6 : w.len === -2 ? def.len * 1.8 : w.len; base.len = round3(Math.min(RULE_BOUNDS.len[1], Math.max(RULE_BOUNDS.len[0], v))); if (w.len > 0 && Math.abs(base.len - v) > 1e-6) warn("borne", `${name} : durée ramenée à ${fr(base.len)} s (de 0,3 à 30 s).`); }
        const len = base.len ?? def.len; let off = offset ?? (dir === "avant" ? -Math.round(len * 1000) : undefined);
        if (seq && chain) off = chain.end;
        chain = { end: (off ?? 0) + Math.round(len * 1000) };
        if (off !== undefined) { const b = Math.min(RULE_BOUNDS.offsetMs[1], Math.max(RULE_BOUNDS.offsetMs[0], off)); if (b !== off) warn("borne", `${name} : décalage ramené à ${fr(b / 1000)} s (10 s maximum).`); off = b; }
        for (const on of at) {
          const anchored = isAnchor(on), r: FxRule = { kind: k.fx!, on, ...base, ...(anchored && off !== undefined ? { offsetMs: off } : {}), ...(anchored ? { fallbackPolicy: policy ?? "skip" } : {}) };
          if (rules.some(q => q.kind === r.kind && q.on === r.on && q.offsetMs === r.offsetMs)) continue;
          rules.push(r); mine.push(r);
        }
      });
    });
  }
  const anchored = rules.filter(r => isAnchor(r.on));
  if (cool !== undefined) {
    const v = Math.min(RULE_BOUNDS.cooldownMs[1], Math.max(500, cool)); anchored.forEach(r => (r.cooldownMs = v));
    if (!anchored.length) warn("ambigu", "Délai entre deux effets ignoré : aucun effet posé sur un moment.");
    else if (periodic) warn("ambigu", `Un preset suit tes moments, pas une horloge : « toutes les ${fr(v / 1000)} s » est compris comme un délai minimum entre deux effets.`);
  }
  if (priority !== undefined) rules.forEach(r => (r.priority = priority));
  // un multikill contient aussi un kill : sans cela, le meme effet serait pose deux fois presque au meme endroit
  for (const r of anchored) if (r.on === "multikill" && r.priority === undefined && anchored.some(q => q.kind === r.kind && q.on === "kill")) r.priority = 6;
  if (penta) warn("ambigu", "Double, triple, quadra et penta ne sont pas distingués : la règle vaut pour tous tes multikills.", "info");
  p.fx = rules.slice(0, 12); if (rules.length > 12) warn("borne", "12 effets au maximum : les suivants sont ignorés.");
  p.fx.forEach(r => asked.add(ruleId(r)));
  const order = (s: Set<Target>) => TARGETS.map(x => x[0]).filter(k => s.has(k));
  if (p.speed.on) p.speed.kinds = order(speedK); p.zoom.kinds = order(zoomK); p.spot.kinds = order(spotK);

  // duree dite seule : « …, 30 secondes »
  for (const m of t.matchAll(new RegExp(TIME, "g"))) {
    if (times.has(m[0])) continue; const v = secs(m[1], m[2]);
    if (v >= 5 && v <= 180 && !asked.has("cut")) { p.cut.target = Math.round(v); asked.add("cut"); warn("ambigu", `« ${m[0].trim()} » compris comme la durée visée du montage.`, "info"); }
    else warn("inconnu", `Durée non utilisée : « ${m[0].trim()} ».`);
  }

  // decoupe : moments demandes, sinon ceux des effets
  if (!wantCut.size && !used.size) loose.forEach(k => wantCut.add(k)); else if (!wantCut.size) loose.forEach(k => used.add(k));   // moment cite a cote des effets : garde aussi
  const pickOnly = wantCut.size > 0;
  if (pickOnly) { p.cut.kinds = order(wantCut); asked.add("cut"); cutSet = true; }
  else { const k = new Set(used); if (!k.size || k.has("kill") || k.has("multikill")) { k.add("kill"); k.add("multikill"); } p.cut.kinds = order(k); }
  if (pickOnly) for (const u of used) if (!p.cut.kinds.includes(u) && !(u === "kill" && p.cut.kinds.includes("multikill")) && !(u === "multikill" && p.cut.kinds.includes("kill"))) warn("ambigu", `Tu gardes seulement : ${labels(p.cut.kinds)}. Un effet posé sur « ${labels([u])} » n'apparaîtra que si ce moment tombe dans un passage gardé.`);
  if (asked.has("fallback") && p.auto?.fallback === "silence" && !cutSet && !used.size) p.cut.on = false;   // « coupe les silences », rien d'autre

  const understood = asked.size > 0;
  if (!src.trim()) warn("vide", "Écris ou dicte ta demande.");
  else if (!understood) warn("inconnu", "Je n'ai reconnu aucune consigne. Essaie : « un zoom et un flash après chaque kill, format vertical, 30 secondes max ».");
  else {   // mots qui n'ont servi a rien
    let rest = t; for (const [, re] of [...FX, ...AT] as [string, RegExp][]) rest = rest.replace(re, m => " ".repeat(m.length)); rest = rest.replace(new RegExp(TIME, "g"), " ").replace(/\d+(?:[.,]\d+)? ?%?/g, " ");
    const odd = [...new Set((rest.match(/[a-z][a-z']*/g) ?? []).map(w => w.replace(/^(?:[cdjlmnst]|qu)'/, "")).filter(w => w.length > 3 && !SKIP.has(w)))];
    if (odd.length) warn("inconnu", `Pas compris, donc ignoré : ${odd.slice(0, 6).map(w => `« ${w} »`).join(", ")}${odd.length > 6 ? "…" : ""}.`);
  }
  if (!named) p.name = suggestName(p);
  p.ico = "✨"; p.desc = src.trim() ? `Demande : ${src.trim().replace(/\s+/g, " ")}`.slice(0, 200) : "";
  const v = validateDraft(p, cat);
  return { preset: v.preset ?? p, asked: [...asked], issues: [...issues, ...v.issues], favorite, named, understood: understood && !!v.preset };
}
/** Phrases [debut, fin[ : un point entre deux chiffres est une virgule decimale. */
function splitSentences(t: string): [number, number][] { const out: [number, number][] = []; let a = 0; for (const m of t.matchAll(/[;!?\n]|\.(?!\d)/g)) { out.push([a, m.index]); a = m.index + 1; } out.push([a, t.length]); return out.filter(([s, e]) => t.slice(s, e).trim()); }
const round3 = (x: number) => Math.round(x * 1000) / 1000, fr = (x: number) => String(round3(x)).replace(".", ",");
const EXTRA: Record<string, string> = { slow: "Ralenti", ramp: "Speed ramp", dyn: "Zoom dynamique", spot: "Spotlight" };
export const fxLabel = (k: string) => EXTRA[k] ?? (k === "punch" ? "Zoom punch" : FX_SHORT[k] ?? k);
const labels = (k: readonly Target[]) => k.map(x => TARGETS.find(t => t[0] === x)![1].toLowerCase()).join(", ");
/** Nom propose : effets puis moments. */
export function suggestName(p: MontagePreset): string {
  const fx = [...new Set(p.fx.map(f => fxLabel(f.kind)))]; if (p.speed.on) fx.push(EXTRA[p.speed.mode === "ramp" ? "ramp" : "slow"]); if (p.zoom.on) fx.push(EXTRA.dyn); if (p.spot.on) fx.push(EXTRA.spot);
  const on = [...new Set([...p.fx.map(f => f.on), ...(p.speed.on ? p.speed.kinds : [])])].filter(k => TARGETS.some(t => t[0] === k)) as Target[], ks = on.length ? on : p.cut.on ? p.cut.kinds : [];
  const w = ks.length ? TARGETS.filter(t => ks.includes(t[0])).map(t => t[1]).join(" + ") : "Montage";
  return (fx.length ? `${fx.slice(0, 3).join(" + ")} · ${w}` : `${w} · ${p.format.aspect}`).slice(0, 60);
}

/* ---------- validation ---------- */
/** Derniere porte avant l'enregistrement, quelle que soit l'origine du brouillon : schema et bornes (sanitizePreset), puis effets et transitions reellement disponibles.
 *  `preset` est null si le brouillon est inutilisable. */
export function validateDraft(raw: unknown, cat: Catalog): { preset: MontagePreset | null; issues: Issue[] } {
  const issues: Issue[] = [], p = sanitizePreset(raw); if (!p) return { preset: null, issues: [{ level: "warn", code: "vide", text: "Donne un nom au preset." }] };
  p.fx = p.fx.filter(r => {
    const d = cat.fx(r.kind); if (!d) { issues.push({ level: "warn", code: "inconnu", text: `Effet indisponible retiré : ${r.kind}.` }); return false; }
    if (r.a !== undefined) r.a = Math.min(d.hi, Math.max(d.lo, r.a));
    return true;
  });
  if (p.trans.on && p.trans.kind !== TR_MIXED && !cat.trans(p.trans.kind)) { issues.push({ level: "warn", code: "inconnu", text: `Transition indisponible : fondu utilisé.` }); p.trans.kind = "fade"; }
  return { preset: p, issues };
}
/** Moments attendus par le preset mais absents de la video choisie. `have` null : aucune donnee, la lecture se fera a l'ecran. */
export function anchorIssues(p: MontagePreset, have: Partial<Record<Target, number>> | null): Issue[] {
  const need = new Set<Target>(p.fx.map(f => f.on).filter((k): k is Target => TARGETS.some(t => t[0] === k))); if (p.speed.on) p.speed.kinds.forEach(k => need.add(k)); if (p.cut.on && !need.size) p.cut.kinds.forEach(k => need.add(k));
  if (!need.size) return [];
  if (!have) return [{ level: "info", code: "moments", text: "Cette vidéo n'a pas de données de partie : les moments seront lus à l'écran pendant le montage (clips de 10 minutes maximum)." }];
  const miss = TARGETS.map(t => t[0]).filter(k => need.has(k) && !have[k]);
  return miss.length ? [{ level: "warn", code: "moments", text: `Aucun moment de ce type dans la vidéo choisie : ${labels(miss)}. Ces effets n'y apparaîtront pas.` }] : [];
}

/* ---------- apercu ---------- */
export const ruleId = (r: FxRule) => `fx:${r.kind}:${r.on}:${r.offsetMs ?? ""}`;
const whenText = (r: FxRule): string => {
  const w = FX_TARGETS.find(t => t[0] === r.on)?.[1] ?? r.on; if (r.on === "whole" || r.on === "start" || r.on === "end") return w;
  if (r.offsetMs === undefined) return `sur ${w}`; if (r.offsetMs === 0) return `juste après ${w}`;
  return `${fr(Math.abs(r.offsetMs) / 1000)} s ${r.offsetMs < 0 ? "avant" : "après"} ${w}`;
};
/** Regles du preset en clair, celles qui ont ete demandees d'abord. */
export function describeRules(p: MontagePreset, asked: readonly string[], cat: Catalog): RuleView[] {
  const out: RuleView[] = [], add = (id: string, ico: string, title: string, detail: string, anchor = false) => out.push({ id, ico, title, detail, asked: asked.includes(id), anchor });
  for (const r of p.fx) {
    const d = cat.fx(r.kind), a = r.a ?? d?.a, x = [`${fr(r.len ?? d?.len ?? 0.6)} s`]; if (r.on === "whole") x.length = 0;
    if (a !== undefined && PCT.has(r.kind)) x.push(`intensité ${Math.round(a * 100)} %`);
    if (r.cooldownMs) x.push(`au plus une fois toutes les ${fr(r.cooldownMs / 1000)} s`); if (r.priority !== undefined) x.push(`priorité ${r.priority}/10`);
    if (r.fallbackPolicy === "start") x.push("au début si aucun moment");
    add(ruleId(r), "🎯", `${fxLabel(r.kind)} ${whenText(r)}`, x.join(" · "), true);
  }
  if (p.speed.on) add("speed", "🐢", `${EXTRA[p.speed.mode === "ramp" ? "ramp" : "slow"]} : ${labels(p.speed.kinds)}`, p.speed.mode === "ramp" ? "accélère, puis impact au ralenti" : `vitesse ×${fr(p.speed.factor)}`, true);
  if (p.zoom.on) add("zoom", "🔎", `Zoom dynamique : ${p.zoom.kinds.length ? labels(p.zoom.kinds) : "tous les plans"}`, `jusqu'à ${Math.round(p.zoom.z1 * 100)} %`);
  if (p.spot.on) add("spot", "🔦", `Spotlight : ${p.spot.kinds.length ? labels(p.spot.kinds) : "tous les plans"}`, "assombrit autour de ton champion");
  if (p.cut.on) add("cut", "✂️", `Garde tes ${labels(p.cut.kinds)}`, `${p.cut.auto ? "marges automatiques" : `${fr(p.cut.pre)} s avant, ${fr(p.cut.post)} s après`}${p.cut.target ? ` · ${p.cut.target} s maximum` : ""}`);
  if (p.format.on) add("format", "📐", `Format ${p.format.aspect}`, { blur: "fond flouté", center: "image centrée", split: "deux zones" }[p.format.layout]);
  if (p.trans.on) add("trans", "🔀", "Transitions entre les plans", `${p.trans.kind === TR_MIXED ? "variées" : TR_NAMES[p.trans.kind] ?? p.trans.kind} · ${fr(p.trans.dur)} s`); else if (asked.includes("trans")) add("trans", "🔀", "Coupes franches", "aucune transition");
  if (p.actions.on) add("actions", "⌨️", p.actions.visible ? "Affiche la frise d'actions" : "Masque la frise d'actions", "");
  if (p.title.on) add("title", "🅰️", "Titre au début", `« ${p.title.text} » · ${fr(p.title.dur)} s`);
  if (p.auto?.look && p.auto.look !== "none") add("look", "🎨", "Rendu couleur", { vif: "vif", cinema: "cinéma", chaud: "chaud", froid: "froid", nb: "noir et blanc" }[p.auto.look] + " · toute la vidéo");
  if (p.auto?.pilot) add("pilot", "🤖", "Pilote automatique", "adapte marges, rythme, effets et son à chaque vidéo");
  if (p.auto?.loud) add("loud", "🔊", "Volume normalisé", `${p.auto.loud} LUFS`);
  if (p.auto?.captions) add("captions", "💬", "Sous-titres des moments", "« Double kill », « Dragon »…");
  if (p.auto && p.auto.fallback !== "auto") add("fallback", "🛟", "Si aucun moment", { whole: "garde la vidéo", silence: "coupe les silences", stop: "ne monte rien" }[p.auto.fallback]);
  if (p.export) add("export", "📤", "Exporte ensuite", "");
  return [...out.filter(r => r.asked), ...out.filter(r => !r.asked)];
}
const TR_NAMES: Record<string, string> = { fade: "fondu", fadewhite: "flash blanc", hblur: "whip pan", fadeblack: "fondu au noir", slideleft: "glissement", wipeleft: "balayage", circleopen: "cercle", zoomin: "zoom", pixelize: "pixels" };
/** Retire une regle de l'apercu. Retourne une copie. */
export function removeRule(p0: MontagePreset, id: string): MontagePreset {
  const p = structuredClone(p0);
  if (id.startsWith("fx:")) p.fx = p.fx.filter(r => ruleId(r) !== id);
  else if (id === "speed" || id === "zoom" || id === "spot" || id === "cut" || id === "format" || id === "trans" || id === "actions" || id === "title") p[id].on = false;
  else if (id === "export") p.export = false;
  else if (p.auto) { if (id === "look") p.auto.look = "none"; else if (id === "loud") p.auto.loud = 0; else if (id === "pilot") delete p.auto.pilot; else if (id === "captions") p.auto.captions = false; else if (id === "fallback") p.auto.fallback = "auto"; }
  return p;
}
/** Exemples cliquables. */
export const EXAMPLES = ["Un zoom et un flash après chaque kill", "Garde mes multikills au ralenti avec un tremblement, 30 secondes max, format TikTok", "Mes morts en noir et blanc avec un zoom lent et un fondu au noir à la fin", "Résumé YouTube : kills et objectifs, transitions en fondu, volume normalisé"];
