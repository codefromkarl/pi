#!/usr/bin/env node
/**
 * CLI entry point for the refactored coding agent.
 * Fast-path for --version to avoid loading the heavy module graph
 * (pi-ai, pi-tui, highlight.js, jiti — ~2.3s of imports).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Fast-path: --version only needs the version string, skip the heavy import chain.
// This brings pi --version from ~2.6s to ~0.1s.
const _argv = process.argv.slice(2);
if (_argv.includes("--version") || _argv.includes("-v") || _argv.includes("-V")) {
	const pkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf-8"));
	console.log(pkg.version);
	process.exit(0);
}

// Normal path: dynamically import to allow the --version fast-path above to work.
// ESM static imports are hoisted and executed regardless of runtime conditions,
// so we must use dynamic import() here.
const [{ default: undici }, { APP_NAME }, { configureHttpDispatcher }, { main }] = await Promise.all([
	import("undici"),
	import("./config.ts"),
	import("./core/http-dispatcher.ts"),
	import("./main.ts"),
]);

process.title = APP_NAME;
process.env.PI_CODING_AGENT = "true";
process.emitWarning = (() => {}) as typeof process.emitWarning;

// Configure undici's global dispatcher before provider SDKs issue requests.
// Runtime settings are applied once SettingsManager has loaded global/project settings.
configureHttpDispatcher();

main(process.argv.slice(2));
