/* Dictee vocale : reconnaissance du navigateur (Web Speech API) avec transcription en direct. Le moteur de l'application (WebView2) peut l'exposer sans
   la faire marcher : chaque panne connue, et l'absence de reponse, donne un message clair et la solution de secours (dictee de Windows, Windows + H).
   Aucun DOM : l'ecran fournit les rappels. Le micro n'est jamais ouvert sans un clic, et toujours libere par stop, cancel ou dispose. */
export type VoiceState = "off" | "starting" | "listening" | "stopping";
export type VoiceError = "unsupported" | "denied" | "no-mic" | "service" | "network" | "language" | "silence" | "timeout" | "unknown";
export interface VoiceFail { code: VoiceError; text: string; /** Proposer la dictee de Windows (Windows + H) dans le champ de texte. */ fallback: boolean }
export interface VoiceHost {
  /** `final` : texte acquis depuis le debut de la dictee ; `interim` : suite provisoire, affichee en attendant. */ onText(final: string, interim: string): void;
  onState(s: VoiceState): void; onError(f: VoiceFail): void;
}
interface Rec {
  lang: string; continuous: boolean; interimResults: boolean; maxAlternatives: number; start(): void; stop(): void; abort(): void;
  onstart: (() => void) | null; onend: (() => void) | null; onerror: ((e: { error?: string }) => void) | null; onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
}
type RecCtor = new () => Rec;
const HELP = " Tu peux aussi écrire, ou dicter avec Windows.";
export const VOICE_FAILS: Record<VoiceError, VoiceFail> = {
  unsupported: { code: "unsupported", fallback: true, text: "La dictée intégrée n'existe pas dans ce moteur." + HELP },
  denied: { code: "denied", fallback: false, text: "Accès au micro refusé. Autorise-le dans Windows : Paramètres > Confidentialité et sécurité > Microphone, puis réessaie." },
  "no-mic": { code: "no-mic", fallback: false, text: "Aucun micro trouvé. Branche-en un, puis réessaie." },
  service: { code: "service", fallback: true, text: "La dictée intégrée est bloquée dans l'application." + HELP },
  network: { code: "network", fallback: true, text: "La dictée intégrée ne répond pas (elle a besoin d'Internet)." + HELP },
  language: { code: "language", fallback: true, text: "Cette langue n'est pas disponible dans la dictée intégrée." + HELP },
  silence: { code: "silence", fallback: true, text: "Je n'ai rien entendu. Vérifie le micro choisi dans Windows, puis réessaie." },
  timeout: { code: "timeout", fallback: true, text: "La dictée intégrée ne démarre pas." + HELP },
  unknown: { code: "unknown", fallback: true, text: "La dictée intégrée s'est arrêtée." + HELP },
};
const CODES: Record<string, VoiceError> = { "not-allowed": "denied", "service-not-allowed": "service", "audio-capture": "no-mic", network: "network", "language-not-supported": "language", "no-speech": "silence", "bad-grammar": "unknown" };
const engine = (): RecCtor | null => { const w = globalThis as unknown as { SpeechRecognition?: RecCtor; webkitSpeechRecognition?: RecCtor }; return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null; };
export const voiceSupported = () => !!engine();
const tidy = (s: string) => s.replace(/\s+/g, " ").trim();

export class Dictation {
  state: VoiceState = "off";
  private rec: Rec | null = null; private timer: ReturnType<typeof setTimeout> | undefined; private final = ""; private interim = "";
  constructor(private h: VoiceHost, private o: { lang?: string; startMs?: number; silenceMs?: number } = {}) {}
  private set(s: VoiceState) { if (this.state !== s) { this.state = s; this.h.onState(s); } }
  private arm(ms: number, code: VoiceError) { clearTimeout(this.timer); this.timer = setTimeout(() => this.fail(code), ms); }
  /** Coupe le moteur sans plus ecouter ses rappels. */
  private drop() { clearTimeout(this.timer); const r = this.rec; this.rec = null; if (r) { r.onstart = r.onend = r.onerror = r.onresult = null; try { r.abort(); } catch { /* deja arrete */ } } }
  private fail(code: VoiceError) { this.keep(); this.drop(); this.set("off"); this.h.onError(VOICE_FAILS[code]); }
  /** Une panne ou un arret ne perd pas ce qui etait deja affiche. */
  private keep() { if (this.interim) { this.final = tidy(`${this.final} ${this.interim}`); this.interim = ""; this.h.onText(this.final, ""); } }

  start() {
    if (this.state !== "off") return;
    const C = engine(); this.final = this.interim = ""; if (!C) return this.h.onError(VOICE_FAILS.unsupported);
    this.set("starting"); this.arm(this.o.startMs ?? 15000, "timeout");   // large : la question d'autorisation du micro peut etre affichee
    try {
      const r = (this.rec = new C()); r.lang = this.o.lang ?? "fr-FR"; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
      r.onstart = () => { this.set("listening"); this.arm(this.o.silenceMs ?? 12000, "silence"); };
      r.onresult = e => {
        clearTimeout(this.timer); let f = "", i = "";
        for (let n = 0; n < e.results.length; n++) { const x = e.results[n]; if (x.isFinal) f += " " + x[0].transcript; else i += " " + x[0].transcript; }
        this.final = tidy(f); this.interim = tidy(i); this.h.onText(this.final, this.interim);
      };
      r.onerror = e => { if (e.error === "aborted") return; this.fail(CODES[e.error ?? ""] ?? "unknown"); };
      r.onend = () => { const never = this.state === "starting"; this.keep(); this.drop(); this.set("off"); if (never) this.h.onError(VOICE_FAILS.service); };
      r.start();
    } catch { this.fail("service"); }
  }
  /** Fin de la dictee : le dernier mot en cours est garde. */
  stop() {
    if (this.state === "off" || this.state === "stopping") return;
    if (this.state === "starting" || !this.rec) { this.drop(); this.set("off"); return; }
    this.set("stopping"); clearTimeout(this.timer); this.timer = setTimeout(() => { this.keep(); this.drop(); this.set("off"); }, 2000);   // moteur muet : on n'attend pas sans fin
    try { this.rec.stop(); } catch { this.keep(); this.drop(); this.set("off"); }
  }
  /** Annule : rien de cette dictee n'est garde (l'ecran remet son texte d'avant). */
  cancel() { if (this.state === "off") return; this.final = this.interim = ""; this.drop(); this.h.onText("", ""); this.set("off"); }
  /** Fermeture de l'ecran : micro libere, plus aucun rappel. */
  dispose() { this.drop(); this.state = "off"; }
}
