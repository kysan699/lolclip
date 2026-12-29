import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Dictation, voiceSupported, type VoiceHost } from "../voice";

/** Faux moteur de reconnaissance. */
class Rec { static last: Rec; static throws = false; lang = ""; continuous = false; interimResults = false; maxAlternatives = 0; aborted = false; onstart: any; onend: any; onerror: any; onresult: any; constructor() { Rec.last = this; } start() { if (Rec.throws) throw new Error("x"); } stop() { this.onend?.(); } abort() { this.aborted = true; } say(...r: [string, boolean][]) { this.onresult({ resultIndex: 0, results: r.map(([t, f]) => ({ isFinal: f, 0: { transcript: t } })) }); } }
const G = globalThis as any; let log: string[], text: [string, string]; const host: VoiceHost = { onText: (f, i) => { text = [f, i]; }, onState: s => { log.push(s); }, onError: e => { log.push("!" + e.code); } };
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
beforeEach(() => { log = []; text = ["", ""]; G.webkitSpeechRecognition = Rec; delete G.SpeechRecognition; Rec.throws = false; });

test("dictée en direct, en français, puis arrêt : le mot en cours est gardé", () => {
  const d = new Dictation(host); assert.ok(voiceSupported()); d.start(); d.start(); const r = Rec.last; assert.equal(r.lang, "fr-FR"); assert.ok(r.continuous && r.interimResults);
  r.onstart(); r.say(["un zoom ", true], ["après chaque", false]); assert.deepEqual(text, ["un zoom", "après chaque"]); r.say(["un zoom ", true], ["après chaque kill", false]); d.stop(); assert.deepEqual(text, ["un zoom après chaque kill", ""]); assert.deepEqual(log, ["starting", "listening", "stopping", "off"]);
});
test("annuler efface la dictée et libère le micro ; plus aucun rappel ensuite", () => { const d = new Dictation(host); d.start(); const r = Rec.last; r.onstart(); r.say(["un zoom", false]); d.cancel(); assert.deepEqual(text, ["", ""]); assert.ok(r.aborted); assert.equal(r.onresult, null); assert.equal(d.state, "off"); d.start(); d.dispose(); assert.ok(Rec.last.aborted); });
test("pannes : micro refusé, absent, service bloqué, réseau, langue ; le texte acquis reste", () => {
  for (const [e, code] of [["not-allowed", "denied"], ["audio-capture", "no-mic"], ["service-not-allowed", "service"], ["network", "network"], ["language-not-supported", "language"], ["zzz", "unknown"]]) { log = []; const d = new Dictation(host); d.start(); Rec.last.onstart(); Rec.last.say(["flash", false]); Rec.last.onerror({ error: e }); assert.deepEqual(log.slice(-2), ["off", "!" + code]); assert.deepEqual(text, ["flash", ""]); assert.equal(d.state, "off"); }
});
test("moteur absent, qui plante, muet ou qui se ferme sans démarrer", async () => {
  delete G.webkitSpeechRecognition; assert.equal(voiceSupported(), false); new Dictation(host).start(); assert.deepEqual(log, ["!unsupported"]); G.webkitSpeechRecognition = Rec;
  log = []; Rec.throws = true; new Dictation(host).start(); assert.deepEqual(log, ["starting", "off", "!service"]); Rec.throws = false;
  log = []; new Dictation(host, { startMs: 10 }).start(); await wait(30); assert.deepEqual(log, ["starting", "off", "!timeout"]); assert.ok(Rec.last.aborted);
  log = []; new Dictation(host, { silenceMs: 10 }).start(); Rec.last.onstart(); await wait(30); assert.equal(log.at(-1), "!silence");
  log = []; new Dictation(host).start(); Rec.last.onend(); assert.equal(log.at(-1), "!service");
});
