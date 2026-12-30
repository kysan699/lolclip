/* Micro-animations : changement d'onglet et indicateur du menu. (agent `da`)
   Tout passe par l'API Web Animations, sur `transform` et `opacity` : la position finale est posee d'abord, l'animation ne fait que la rejoindre.
   Rien ne reste donc sur la page ensuite (ni classe ni `transform`), et une animation interrompue laisse toujours l'ecran juste. */
/** Vrai si l'utilisateur a demande moins d'animations, dans l'application ou dans Windows. */
export const reducedMotion = () => document.body.classList.contains("a-calm") || !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

const IND_MS = 220, PAGE_MS = 180, SLIDE = 10;
let ind: HTMLElement | null = null, indAnim: Animation | null = null, pageAnim: Animation | null = null, edWatch: MutationObserver | null = null;
let at = { y: 0, h: 0 };   // place finale de l'indicateur (px du menu, donc independants de l'echelle)

/** Cree l'indicateur, et ne le replace que si le menu a vraiment bouge : taille, echelle, ordre, onglets masques. */
function setup(side: HTMLElement): HTMLElement {
  if (ind?.parentElement === side) return ind;
  ind = document.createElement("i"); ind.className = "navind"; ind.setAttribute("aria-hidden", "true"); side.prepend(ind);
  const place = () => moveInd(side, false), tabs = side.querySelectorAll<HTMLElement>(".nav[data-p]");
  if (window.ResizeObserver) { const ro = new ResizeObserver(place); [side, side.querySelector(".brand"), ...tabs].forEach(e => e && ro.observe(e)); }
  const mo = new MutationObserver(place); mo.observe(side, { childList: true }); tabs.forEach(t => mo.observe(t, { attributes: true, attributeFilter: ["hidden"] }));
  return ind;
}
/** Rectangle affiche en ce moment, meme en plein mouvement : point de depart d'un changement rapide. */
function shown(el: HTMLElement) {
  if (indAnim?.playState !== "running") return at;
  const m = new DOMMatrixReadOnly(getComputedStyle(el).transform); return { y: m.m42, h: at.h * m.m22 };
}
function moveInd(side: HTMLElement, animate: boolean) {
  const el = ind!, tab = side.querySelector<HTMLElement>(".nav.on[data-p]:not([hidden])"), was = el.hidden;
  if (!tab) { indAnim?.cancel(); el.hidden = true; return; }
  const y = tab.offsetTop, h = tab.offsetHeight; if (!h) return;   // menu pas encore affiche
  if (!was && y === at.y && h === at.h) return;                     // deja en place, ou deja en route vers cet onglet
  const from = shown(el); indAnim?.cancel(); indAnim = null;
  el.hidden = false; at = { y, h }; el.style.height = `${h}px`; el.style.transform = `translateY(${y}px)`;
  if (!animate || was || !from.h || reducedMotion() || !el.animate) return;
  const f = (top: number, height: number) => `translateY(${top}px) scaleY(${height / h})`, top = Math.min(from.y, y), end = Math.max(from.y + from.h, y + h);
  indAnim = el.animate([{ transform: f(from.y, from.h), easing: "ease-out" }, { transform: f(top, end - top), offset: 0.4, easing: "cubic-bezier(.2,.7,.2,1)" }, { transform: f(y, h) }], IND_MS);
}
function enterPage(pg: HTMLElement, dir: number) {
  const from = pageAnim?.playState === "running" ? Number(getComputedStyle(pg).opacity) : 0;   // changements rapides : on repart de l'opacite actuelle, sans clignoter
  pageAnim?.cancel(); edWatch?.disconnect(); pageAnim = null;
  if (reducedMotion() || !pg.animate || pg.classList.contains("ed-mode")) return;
  const a = pageAnim = pg.animate([{ opacity: from, transform: `translateY(${dir * SLIDE}px)` }, { opacity: 1, transform: "none" }], { duration: PAGE_MS, easing: "cubic-bezier(.2,.7,.2,1)" });
  // l'editeur s'ouvre pendant l'entree : on arrete net, il mesure l'ecran et utilise des elements en position fixe
  const w = edWatch = new MutationObserver(() => { if (pg.classList.contains("ed-mode")) a.cancel(); }); w.observe(pg, { attributes: true, attributeFilter: ["class"] });
  a.onfinish = a.oncancel = () => w.disconnect();
}
/** Page changee. `from` / `to` : cles du menu (`data-p`), null au premier affichage. */
export function pageChanged(from: string | null, to: string) {
  const side = document.querySelector<HTMLElement>(".side"), pg = document.getElementById("page"); if (!side) return;
  setup(side); moveInd(side, from !== null);
  const tabs = [...side.querySelectorAll<HTMLElement>(".nav[data-p]")], idx = (k: string) => tabs.findIndex(t => t.dataset.p === k), tab = tabs[idx(to)];
  if (tab && side.scrollHeight > side.clientHeight) tab.scrollIntoView({ block: "nearest" });   // petite fenetre : l'onglet ouvert au clavier reste visible
  if (pg && from !== null) enterPage(pg, idx(to) >= idx(from) ? -1 : 1);   // le contenu glisse dans le meme sens que l'indicateur
}
