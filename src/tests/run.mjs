// Lance tous les *.test.ts du dossier : regroupes par esbuild (fourni avec vite), executes par le lanceur de tests de Node.
import { build } from "esbuild";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const here = import.meta.dirname, out = mkdtempSync(join(tmpdir(), "lolclip-tests-"));
const files = readdirSync(here).filter(f => f.endsWith(".test.ts"));
await build({ entryPoints: files.map(f => join(here, f)), outdir: out, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", logLevel: "error" });
process.exit(spawnSync(process.execPath, ["--test", ...files.map(f => join(out, f.replace(/\.ts$/, ".mjs")))], { stdio: "inherit" }).status ?? 1);
