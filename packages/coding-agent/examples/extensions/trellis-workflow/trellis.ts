/**
 * Trellis Workflow Extension for Pi
 *
 * Auto-detects project type and configures matching skills.
 * Works as a global single-file extension.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// =============================================================================
// Constants
// =============================================================================

const STORE_BASE = join(homedir(), ".claude", "skills-store");
const TRELLIS_RUNTIME_DIR = ".trellis/.runtime";
const SESSIONS_DIR = join(TRELLIS_RUNTIME_DIR, "sessions");

interface Detector {
	marker: string;
	skills: string[];
}

// ---- Skills from .agents/skills/ (非 Claude skills store, pi auto-discovers) ----
const AGENTS_SKILLS_BASE = join(homedir(), ".agents", "skills");
const GLOBAL_PI_TRELLIS_AGENT_BASE = join(homedir(), ".pi", "agent", "agents");

interface PiAgentConfig {
	name: string;
	systemPrompt: string;
	tools?: string[];
	model?: string;
}

interface TrellisSkillConfig {
	alwaysSkills: string[];
	detectors: Detector[];
}

function loadSkillConfig(): TrellisSkillConfig {
	const configPath = join(homedir(), ".pi", "agent", "trellis-config.json");
	if (existsSync(configPath)) {
		try {
			return JSON.parse(readFileSync(configPath, "utf-8"));
		} catch {
			console.warn("Failed to load trellis-config.json, using defaults");
		}
	}
	return {
		alwaysSkills: [
			"grill-me",
			"trellis-before-dev",
			"trellis-check",
			"trellis-break-loop",
			"trellis-update-spec",
			"trellis-brainstorm",
			"trellis-meta",
			"codex-autoresearch",
		],
		detectors: [
			{
				marker: join("godot", "project.godot"),
				skills: [
					"godot-dev",
					"godot-runtime-flow-auditor",
					"godot-ui-responsive-audit",
					"html-to-godot-ui-migration",
				],
			},
			{ marker: "pubspec.yaml", skills: ["flutter-game-dev"] },
			{ marker: "Cargo.toml", skills: ["rtk-tdd", "tdd-rust"] },
			{ marker: ".git", skills: ["rtk-triage"] },
		],
	};
}

const SKILL_CONFIG = loadSkillConfig();

// =============================================================================
// Lifecycle Hooks Support
// =============================================================================

interface TaskLifecycleHook {
	command: string;
	timeout?: number;
}

interface TaskLifecycleHooks {
	after_create?: TaskLifecycleHook[];
	after_start?: TaskLifecycleHook[];
	after_finish?: TaskLifecycleHook[];
	after_archive?: TaskLifecycleHook[];
}

interface TrellisConfig {
	hooks?: TaskLifecycleHooks;
}

function parseConfigForHooks(projectRoot: string): TrellisConfig {
	const configPath = join(projectRoot, ".trellis/config.yaml");
	if (!existsSync(configPath)) return {};

	try {
		const content = readFileSync(configPath, "utf-8");
		const config: TrellisConfig = {};
		const lines = content.split("\n");
		let currentSection = "";
		let currentSubSection = "";

		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;

			if (trimmed === "hooks:") {
				currentSection = "hooks";
				config.hooks = {};
			} else if (currentSection === "hooks") {
				if (trimmed.endsWith(":") && !trimmed.includes(" ")) {
					currentSubSection = trimmed.replace(":", "");
					if (config.hooks) {
						(config.hooks as any)[currentSubSection] = [];
					}
				} else if (trimmed.startsWith("- ") && currentSubSection) {
					const command = trimmed.slice(2).trim().replace(/['"]/g, "");
					if (config.hooks && (config.hooks as any)[currentSubSection]) {
						(config.hooks as any)[currentSubSection].push({ command });
					}
				}
			}
		}

		return config;
	} catch {
		return {};
	}
}

async function runLifecycleHooks(
	projectRoot: string,
	event: keyof TaskLifecycleHooks,
	taskJsonPath: string,
): Promise<void> {
	const config = parseConfigForHooks(projectRoot);
	const hooks = config.hooks?.[event];

	if (!hooks || hooks.length === 0) return;

	for (const hook of hooks) {
		try {
			const env = {
				...process.env,
				TASK_JSON_PATH: taskJsonPath,
				TRELLIS_PROJECT_ROOT: projectRoot,
				TRELLIS_HOOK_EVENT: event,
			};

			const proc = spawnSync("bash", ["-c", hook.command], {
				cwd: projectRoot,
				env,
				encoding: "utf-8",
				timeout: hook.timeout || 10000,
			});

			if (proc.status !== 0) {
				console.warn(`Trellis hook ${event} failed: ${proc.stderr || proc.stdout}`);
			}
		} catch (err) {
			console.warn(`Trellis hook ${event} error:`, err);
		}
	}
}

// =============================================================================
// Session Runtime Support
// =============================================================================

interface SessionRuntime {
	contextKey: string;
	activeTask: string | null;
	taskStatus: string | null;
	lastUpdated: string;
	projectRoot: string;
}

function getContextKey(cwd: string): string {
	if (process.env.TRELLIS_CONTEXT_ID) return process.env.TRELLIS_CONTEXT_ID;
	const root = findProjectRoot(cwd) || cwd;
	return createHash("sha256").update(root).digest("hex").slice(0, 16);
}

function ensureRuntimeDirs(projectRoot: string): void {
	const runtimeDir = join(projectRoot, TRELLIS_RUNTIME_DIR);
	const sessionsDir = join(projectRoot, SESSIONS_DIR);

	if (!existsSync(runtimeDir)) mkdirSync(runtimeDir, { recursive: true });
	if (!existsSync(sessionsDir)) mkdirSync(sessionsDir, { recursive: true });
}

function loadSessionRuntime(projectRoot: string, contextKey: string): SessionRuntime | null {
	const filePath = join(projectRoot, SESSIONS_DIR, `${contextKey}.json`);
	if (!existsSync(filePath)) return null;
	try {
		return JSON.parse(readFileSync(filePath, "utf-8"));
	} catch {
		return null;
	}
}

function saveSessionRuntime(projectRoot: string, runtime: SessionRuntime): void {
	ensureRuntimeDirs(projectRoot);
	const filePath = join(projectRoot, SESSIONS_DIR, `${runtime.contextKey}.json`);
	writeFileSync(filePath, JSON.stringify(runtime, null, 2));
}

function setActiveTaskInRuntime(projectRoot: string, contextKey: string, taskPath: string | null): void {
	const runtime = loadSessionRuntime(projectRoot, contextKey) || {
		contextKey,
		activeTask: null,
		taskStatus: null,
		lastUpdated: new Date().toISOString(),
		projectRoot,
	};

	runtime.activeTask = taskPath;
	runtime.lastUpdated = new Date().toISOString();

	if (taskPath) {
		const taskJsonPath = join(projectRoot, taskPath, "task.json");
		if (existsSync(taskJsonPath)) {
			try {
				const taskJson = JSON.parse(readFileSync(taskJsonPath, "utf-8"));
				runtime.taskStatus = taskJson.status || null;
			} catch {
				runtime.taskStatus = null;
			}
		}
	} else {
		runtime.taskStatus = null;
	}

	saveSessionRuntime(projectRoot, runtime);
}

// Initialize context key for this session (will be updated on session_start)
let sessionContextKey = getContextKey(process.cwd());

// =============================================================================
// Helpers
// =============================================================================

function findProjectRoot(cwd: string): string | null {
	let dir = resolve(cwd);
	const root = resolve("/");
	while (dir !== root) {
		if (existsSync(join(dir, ".git")) || existsSync(join(dir, ".trellis"))) return dir;
		const parent = resolve(dir, "..");
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function resolveTaskDir(args: string | undefined, cwd: string, root: string): { absTaskDir: string; error?: string } {
	let taskDir = args?.trim();
	if (!taskDir) {
		const proc = spawnSync("python3", [join(root, ".trellis", "scripts", "task.py"), "current", "--source"], {
			cwd: root,
			encoding: "utf-8",
			timeout: 5000,
		});
		if (proc.status === 0 && proc.stdout?.trim()) {
			const match = proc.stdout.trim().match(/tasks\/[^\s]+/);
			if (match) taskDir = join(root, ".trellis", match[0]);
		}
		if (!taskDir) {
			return { absTaskDir: "", error: "No active task found. Create one first, or provide task_dir." };
		}
	}
	const absTaskDir = taskDir.startsWith("/") ? taskDir : join(cwd, taskDir);
	return { absTaskDir };
}

interface TaskContext {
	specContents: string[];
	prdContent: string | null;
	infoContent: string | null;
	researchContents: string[];
	jsonlLines: string[];
}

function readJsonlLines(filePath: string): string[] {
	if (!existsSync(filePath)) return [];
	try {
		const raw = readFileSync(filePath, "utf-8");
		return raw.split("\n").filter((l) => l.trim() && !l.includes("_example"));
	} catch {
		return [];
	}
}

function readTaskSpecs(jsonlPath: string, root: string): { specContents: string[]; jsonlLines: string[] } {
	const jsonlLines = readJsonlLines(jsonlPath);
	const specContents: string[] = [];
	for (const line of jsonlLines) {
		try {
			const entry = JSON.parse(line);
			const filePath = entry.file;
			if (!filePath) continue;
			const fullPath = filePath.startsWith("/") ? filePath : join(root, filePath);
			if (existsSync(fullPath)) {
				const content = readFileSync(fullPath, "utf-8");
				const MAX_SPEC_TOKENS = 8000;
				const truncated =
					content.length > MAX_SPEC_TOKENS ? `${content.slice(0, MAX_SPEC_TOKENS)}\n... (truncated)` : content;
				specContents.push(`=== ${filePath} ===\n${truncated}`);
			}
		} catch {}
	}
	return { specContents, jsonlLines };
}

function readPrdInfoResearch(absTaskDir: string): Omit<TaskContext, "specContents" | "jsonlLines"> {
	const prdPath = join(absTaskDir, "prd.md");
	const prdContent = existsSync(prdPath) ? readFileSync(prdPath, "utf-8") : null;

	const infoPath = join(absTaskDir, "info.md");
	const infoContent = existsSync(infoPath) ? readFileSync(infoPath, "utf-8") : null;

	const researchDir = join(absTaskDir, "research");
	const researchContents: string[] = [];
	if (existsSync(researchDir)) {
		try {
			const files = readdirSync(researchDir)
				.filter((f) => f.endsWith(".md"))
				.sort();
			for (const f of files) {
				const content = readFileSync(join(researchDir, f), "utf-8");
				researchContents.push(`=== research/${f} ===\n${content}`);
			}
		} catch {}
	}

	return { prdContent, infoContent, researchContents };
}

function gatherTaskContext(absTaskDir: string, root: string, jsonlPath: string): TaskContext {
	const { specContents, jsonlLines } = readTaskSpecs(jsonlPath, root);
	const { prdContent, infoContent, researchContents } = readPrdInfoResearch(absTaskDir);
	return { specContents, prdContent, infoContent, researchContents, jsonlLines };
}

function buildAgentPrompt(
	agentType: string,
	task: string,
	absTaskDir: string,
	context: TaskContext,
	changedFiles?: string,
): string {
	const contextParts: string[] = [];
	if (context.specContents.length > 0) contextParts.push(...context.specContents);
	if (context.prdContent)
		contextParts.push(`=== ${absTaskDir.split("/").pop()}/prd.md (Requirements) ===\n${context.prdContent}`);
	if (context.infoContent)
		contextParts.push(`=== ${absTaskDir.split("/").pop()}/info.md (Technical Design) ===\n${context.infoContent}`);
	if (context.researchContents.length > 0) contextParts.push(...context.researchContents);

	const contextBlock = contextParts.join("\n\n");
	const hasContext = contextBlock.trim().length > 0;

	if (agentType === "trellis-implement") {
		return [
			`# Implement Agent Task`,
			``,
			`You are the Implement Agent in the Trellis pipeline.`,
			``,
			hasContext ? `## Your Context\n\nAll the information you need has been prepared:\n\n${contextBlock}` : "",
			``,
			`## Your Task`,
			``,
			task,
			``,
			`## Protocol`,
			`1. Read all spec files first`,
			`2. Understand the requirements`,
			`3. Implement the code per requirements and specs`,
			`4. Run project lint and type-check`,
			`5. git commit changes`,
		]
			.filter(Boolean)
			.join("\n");
	}

	if (agentType === "trellis-check") {
		const changedSection = changedFiles ? `## Changed Files\n${changedFiles}\n` : "";
		return [
			`# Check Agent Task`,
			``,
			`You are the Check Agent in the Trellis pipeline.`,
			``,
			hasContext ? `## Your Context\n\n${contextBlock}` : "",
			``,
			changedSection,
			`## Your Task`,
			``,
			task,
			``,
			`## Protocol`,
			`1. Get changed files: git diff --name-only`,
			`2. Read all spec files first`,
			`3. Review code changes against specs`,
			`4. Fix issues directly, don't just report`,
			`5. Run project lint and type-check`,
		]
			.filter(Boolean)
			.join("\n");
	}

	if (agentType === "trellis-sec-audit") {
		return [
			`# Security Audit Agent Task`,
			``,
			`You are the Security Audit Agent in the Trellis pipeline.`,
			`You run AFTER implementation and BEFORE the final quality check.`,
			`Your job is to find real, exploitable vulnerabilities in the changed code.`,
			``,
			hasContext ? `## Project Context\n\n${contextBlock}` : "",
			``,
			`## Your Task`,
			``,
			task,
			``,
			`## Protocol`,
			`1. Get changed files: \`git diff --name-only\` and \`git diff --name-only --cached\``,
			`2. For each changed file, identify:`,
			`   - Entry points (where untrusted input enters)`,
			`   - Trust boundaries (where data crosses from less-trusted to more-trusted)`,
			`   - Sinks (dangerous operations: DB queries, command exec, file ops, network calls)`,
			`3. For each source->sink pair, trace reachability:`,
			`   - Can an external attacker actually reach this sink?`,
			`   - Is there effective sanitization in between?`,
			`4. Severity ladder (be conservative):`,
			`   - critical: unauthenticated RCE, full auth bypass, arbitrary secret read`,
			`   - high: authenticated RCE, SQLi/path-traversal on reachable route`,
			`   - medium: info disclosure (non-secrets), DoS, hardening flaws`,
			`   - low: defense-in-depth issues`,
			`   - informational: patterns worth noting but no real path`,
			`5. Only report CONFIRMED findings with: file, line range, verbatim evidence, reachability proof`,
			`6. Do NOT modify any source code.`,
			``,
			`## Attack Classes to Check`,
			`command_injection, sql_injection, path_traversal, ssrf, deserialization,`,
			`ssti, xss, idor, auth_bypass, race_condition, logic_chain`,
			``,
			`## Output Format`,
			``,
			`### Confirmed Findings`,
			`For each: file:lines, severity, CWE, description, evidence snippet, reachability path`,
			``,
			`### No Issues Found`,
			`If no vulnerabilities: explicitly state this with brief rationale why the changes are safe`,
		]
			.filter(Boolean)
			.join("\n");
	}

	return [
		`# Research Agent Task`,
		``,
		`You are the Research Agent in the Trellis pipeline.`,
		``,
		hasContext ? `## Project Context\n\n${contextBlock}` : "",
		``,
		`## Your Task`,
		``,
		task,
		``,
		`## Protocol`,
		`1. Search the codebase for relevant code`,
		`2. Read key sections (not entire files)`,
		`3. Write findings to {task_dir}/research/{topic}.md`,
		`4. Do NOT modify any source code`,
	]
		.filter(Boolean)
		.join("\n");
}

function parseAgentFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
	if (!raw.startsWith("---\n")) return { frontmatter: {}, body: raw };
	const end = raw.indexOf("\n---", 4);
	if (end === -1) return { frontmatter: {}, body: raw };
	const block = raw.slice(4, end).trim();
	const body = raw.slice(end + 4).replace(/^\n/, "");
	const frontmatter: Record<string, string> = {};
	for (const line of block.split("\n")) {
		const index = line.indexOf(":");
		if (index <= 0) continue;
		frontmatter[line.slice(0, index).trim()] = line.slice(index + 1).trim();
	}
	return { frontmatter, body };
}

function loadPiTrellisAgent(root: string, agentType: string): PiAgentConfig | null {
	const candidates = [
		join(root, ".pi", "agents", `${agentType}.md`),
		join(GLOBAL_PI_TRELLIS_AGENT_BASE, `${agentType}.md`),
	];
	const filePath = candidates.find((candidate) => existsSync(candidate));
	if (!filePath) return null;
	const parsed = parseAgentFrontmatter(readFileSync(filePath, "utf-8"));
	const tools = parsed.frontmatter.tools
		?.split(",")
		.map((tool) => tool.trim())
		.filter(Boolean);
	return {
		name: parsed.frontmatter.name || agentType,
		systemPrompt: parsed.body,
		tools: tools && tools.length > 0 ? tools : undefined,
		model: parsed.frontmatter.model || undefined,
	};
}

function runPiSubagent(
	agent: PiAgentConfig,
	prompt: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ exitCode: number; stderr: string; finalText: string }> {
	return new Promise((resolveResult) => {
		const tmpDir = mkdtempSync(join(tmpdir(), "pi-trellis-subagent-"));
		const promptPath = join(tmpDir, `${agent.name.replace(/[^A-Za-z0-9_.-]/g, "_")}.md`);
		writeFileSync(promptPath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
		const args = ["--mode", "json", "-p", "--no-session", "--append-system-prompt", promptPath];
		if (agent.model) args.push("--model", agent.model);
		if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
		args.push(prompt);

		const proc = spawn("pi", args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
		// 不累积整条 stdout：子代理 --mode json 的事件流可达数百 MB，若带回 details.results
		// 会写进 session jsonl，导致单条记录爆 4GB 堆、重开会话即崩。逐行增量提取 finalText，
		// 单行 / stderr 设上限。
		const MAX_PENDING_BYTES = 1 << 20; // 单条 JSON 事件行内存上限 1MB，超限丢弃
		const MAX_STDERR_BYTES = 64 * 1024; // 只保留 stderr 末尾 64KB
		let finalText = "";
		let pending = "";
		let stderr = "";
		const consumeLine = (line: string) => {
			if (!line.trim()) return;
			try {
				const event = JSON.parse(line);
				if (event.type !== "message_end" || !event.message || event.message.role !== "assistant") return;
				for (const part of event.message.content || []) {
					if (part.type === "text" && typeof part.text === "string") finalText = part.text;
				}
			} catch {
				/* 忽略非 JSON / 不完整行 */
			}
		};
		proc.stdout.on("data", (data) => {
			pending += data.toString();
			let nl = pending.indexOf("\n");
			while (nl !== -1) {
				consumeLine(pending.slice(0, nl));
				pending = pending.slice(nl + 1);
				nl = pending.indexOf("\n");
			}
			if (pending.length > MAX_PENDING_BYTES) pending = ""; // 丢弃异常超大的未结束行
		});
		proc.stderr.on("data", (data) => {
			stderr += data.toString();
			if (stderr.length > MAX_STDERR_BYTES) stderr = stderr.slice(-MAX_STDERR_BYTES);
		});
		proc.on("close", (code) => {
			consumeLine(pending);
			rmSync(tmpDir, { recursive: true, force: true });
			resolveResult({ exitCode: code ?? 0, stderr, finalText });
		});
		proc.on("error", (error) => {
			rmSync(tmpDir, { recursive: true, force: true });
			resolveResult({ exitCode: 1, stderr: (stderr + String(error)).slice(-MAX_STDERR_BYTES), finalText });
		});
		if (signal) {
			const kill = () => proc.kill("SIGTERM");
			if (signal.aborted) kill();
			else signal.addEventListener("abort", kill, { once: true });
		}
	});
}

function getRelevantSkillNames(cwd: string): string[] {
	if (!existsSync(STORE_BASE)) return [];

	const names = new Set<string>();

	// Always-on skills: load for EVERY project
	for (const s of SKILL_CONFIG.alwaysSkills) {
		names.add(s);
	}

	// Project-specific skills: check markers
	const root = findProjectRoot(cwd);
	if (root) {
		for (const d of SKILL_CONFIG.detectors) {
			if (!existsSync(join(root, d.marker))) continue;
			for (const s of d.skills) {
				names.add(s);
			}
		}
	}

	return Array.from(names);
}

function getSkillStorePaths(skillNames: string[]): string[] {
	const paths: string[] = [];
	for (const name of skillNames) {
		// 优先从 Claude skills store 查找
		const p = join(STORE_BASE, name);
		if (existsSync(join(p, "SKILL.md"))) {
			paths.push(p);
			continue;
		}
		// 回退到 .agents/skills/（pi 的全局 skill 目录）
		const fallback = join(AGENTS_SKILLS_BASE, name);
		if (existsSync(join(fallback, "SKILL.md"))) {
			paths.push(fallback);
		}
	}
	return paths;
}

// =============================================================================
// Extension
// =============================================================================

export default function trellisExtension(pi: ExtensionAPI): void {
	// ---- resources_discover: register skills from store ----
	pi.on("resources_discover", async (event) => {
		const names = getRelevantSkillNames(event.cwd);
		if (names.length === 0) return;

		const paths = getSkillStorePaths(names);
		if (paths.length === 0) return;

		return { skillPaths: paths };
	});

	// ---- task management commands ----

	pi.registerCommand("trellis:setup-skills", {
		description: "Show loaded skills info",
		handler: async (_args, ctx) => {
			const names = getRelevantSkillNames(ctx.cwd);
			const paths = getSkillStorePaths(names);
			if (paths.length > 0) {
				const loaded = paths.map((p) => p.split("/").pop());
				ctx.ui.notify(`Auto-detected skills (${loaded.length}): ${loaded.join(", ")}`, "info");
			} else if (existsSync(STORE_BASE)) {
				ctx.ui.notify("No project-specific skills detected for this directory", "info");
			} else {
				ctx.ui.notify("Skills store not found at ~/.claude/skills-store/", "warning");
			}
		},
	});

	pi.registerCommand("trellis", {
		description: "Show current Trellis workflow status",
		handler: async (_args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found (no .git or .trellis)", "warning");
				return;
			}
			const names = getRelevantSkillNames(ctx.cwd);
			ctx.ui.notify(
				`Project root: ${root}\n` +
					`Detected skills: ${names.length > 0 ? names.join(", ") : "(none)"}\n` +
					`Store: ${STORE_BASE}`,
				"info",
			);
		},
	});

	pi.registerCommand("trellis:create", {
		description: "Create a new Trellis task with lifecycle hooks: /trellis:create <title> [--slug <name>]",
		handler: async (args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found", "warning");
				return;
			}
			if (!args?.trim()) {
				ctx.ui.notify("Usage: /trellis:create <title> [--slug <name>]", "warning");
				return;
			}
			const title = args.trim();
			const proc = spawnSync("python3", [join(root, ".trellis", "scripts", "task.py"), "create", title], {
				cwd: root,
				encoding: "utf-8",
			});
			if (proc.status !== 0) {
				ctx.ui.notify(`Failed: ${proc.stderr || proc.stdout}`, "error");
				return;
			}

			// Extract task path and set as active
			const output = proc.stdout || "";
			const match = output.match(/tasks\/[\S]+/);
			if (match) {
				const taskPath = `.trellis/${match[0]}`;
				setActiveTaskInRuntime(root, sessionContextKey, taskPath);

				// Run after_create hooks
				const taskJsonPath = join(root, taskPath, "task.json");
				await runLifecycleHooks(root, "after_create", taskJsonPath);

				ctx.ui.notify(`Task created: ${title}\nActive task: ${taskPath}`, "info");
			} else {
				ctx.ui.notify(`Task created: ${title}`, "info");
			}
		},
	});

	pi.registerCommand("trellis:list", {
		description: "List active Trellis tasks",
		handler: async (_args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root", "warning");
				return;
			}
			const tasksDir = join(root, ".trellis", "tasks");
			if (!existsSync(tasksDir)) {
				ctx.ui.notify("No tasks directory", "info");
				return;
			}
			try {
				const dirs = readdirSync(tasksDir, { withFileTypes: true });
				const tasks = dirs
					.filter((d) => d.isDirectory() && d.name !== "archive" && !d.name.startsWith("."))
					.map((d) => d.name);
				ctx.ui.notify(`Tasks (${tasks.length}):\n${tasks.join("\n")}`, "info");
			} catch {
				ctx.ui.notify("Could not read tasks", "warning");
			}
		},
	});

	pi.registerCommand("trellis:start", {
		description: "Set active task with lifecycle hooks: /trellis:start <task-name>",
		handler: async (args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root || !args?.trim()) {
				ctx.ui.notify("Usage: /trellis:start <task-name>", "warning");
				return;
			}
			const taskName = args.trim();
			const proc = spawnSync("python3", [join(root, ".trellis", "scripts", "task.py"), "start", taskName], {
				cwd: root,
				encoding: "utf-8",
			});

			if (proc.status !== 0) {
				ctx.ui.notify(`Failed: ${proc.stderr || proc.stdout}`, "error");
				return;
			}

			// Set active task in runtime
			const taskPath = `.trellis/tasks/${taskName}`;
			setActiveTaskInRuntime(root, sessionContextKey, taskPath);

			// Run after_start hooks
			const taskJsonPath = join(root, taskPath, "task.json");
			await runLifecycleHooks(root, "after_start", taskJsonPath);

			ctx.ui.notify(`Task started: ${taskName}\nActive task: ${taskPath}`, "info");
		},
	});

	pi.registerCommand("trellis:archive", {
		description: "Archive a task with lifecycle hooks: /trellis:archive <task-name>",
		handler: async (args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root || !args?.trim()) {
				ctx.ui.notify("Usage: /trellis:archive <task-name>", "warning");
				return;
			}
			const taskName = args.trim();
			const proc = spawnSync("python3", [join(root, ".trellis", "scripts", "task.py"), "archive", taskName], {
				cwd: root,
				encoding: "utf-8",
			});

			if (proc.status !== 0) {
				ctx.ui.notify(`Failed: ${proc.stderr || proc.stdout}`, "error");
				return;
			}

			// Run after_archive hooks
			const taskJsonPath = join(root, ".trellis/tasks", taskName, "task.json");
			await runLifecycleHooks(root, "after_archive", taskJsonPath);

			// Clear active task if it was the archived task
			const runtime = loadSessionRuntime(root, sessionContextKey);
			if (runtime?.activeTask?.includes(taskName)) {
				setActiveTaskInRuntime(root, sessionContextKey, null);
			}

			ctx.ui.notify(`Archived: ${taskName}`, "info");
		},
	});

	pi.registerCommand("trellis:journal", {
		description: "Record journal entry: /trellis:journal <title>",
		handler: async (args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root || !args?.trim()) {
				ctx.ui.notify("Usage: /trellis:journal <title>", "warning");
				return;
			}
			const git = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf-8" });
			const commit = (git.stdout ?? "").trim();
			const summary = `Journal from pi session`;
			const proc = spawnSync(
				"python3",
				[
					join(root, ".trellis", "scripts", "add_session.py"),
					"--title",
					args.trim(),
					"--commit",
					commit,
					"--summary",
					summary,
				],
				{ cwd: root, encoding: "utf-8" },
			);
			ctx.ui.notify(
				proc.status === 0 ? `Journal recorded: ${args.trim()}` : `Failed: ${proc.stderr || proc.stdout}`,
				proc.status === 0 ? "info" : "error",
			);
		},
	});

	pi.registerCommand("trellis:finish-work", {
		description: "Wrap up session: archive task + record journal (run after Phase 3.4 commits)",
		handler: async (_args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found", "warning");
				return;
			}

			// Step 1: 获取当前状态
			const statusProc = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf-8" });
			const statusOutput = (statusProc.stdout ?? "").trim();
			const logProc = spawnSync("git", ["log", "--oneline", "-10"], { cwd: root, encoding: "utf-8" });
			const recentCommits = (logProc.stdout ?? "").trim();

			// 获取当前活跃 task
			const currentProc = spawnSync(
				"python3",
				[join(root, ".trellis", "scripts", "task.py"), "current", "--source"],
				{
					cwd: root,
					encoding: "utf-8",
					timeout: 5000,
				},
			);
			const currentOutput = (currentProc.stdout ?? "").trim();
			let activeTaskDir: string | null = null;
			let activeTaskName: string | null = null;
			if (currentProc.status === 0 && currentOutput) {
				const match = currentOutput.match(/tasks\/[\S]+/);
				if (match) {
					activeTaskDir = match[0];
					activeTaskName = activeTaskDir.split("/").pop() ?? null;
				}
			}

			// Step 2: 检查工作区是否干净（排除 .trellis/ 路径）
			const dirtyLines = statusOutput.split("\n").filter((line) => {
				const path = line.slice(3).trim();
				return path && !path.startsWith(".trellis/");
			});

			if (dirtyLines.length > 0) {
				ctx.ui.notify(`❌ 工作区有未提交的代码变更，请先完成 Phase 3.4 提交：\n${dirtyLines.join("\n")}`, "error");
				return;
			}

			// Step 3: 归档 task
			let archiveResult = "";
			if (activeTaskName) {
				const archiveProc = spawnSync(
					"python3",
					[join(root, ".trellis", "scripts", "task.py"), "archive", activeTaskName],
					{
						cwd: root,
						encoding: "utf-8",
						timeout: 15000,
					},
				);
				if (archiveProc.status === 0) {
					archiveResult = `✅ 已归档: ${activeTaskName}`;
				} else {
					archiveResult = `⚠️ 归档失败: ${archiveProc.stderr || archiveProc.stdout}`;
				}
			} else {
				archiveResult = "(无活跃 task，跳过归档)";
			}

			// Step 4: 记录会话日志
			// 从最近 commit 中提取 work commits（排除 archive/journal commit）
			const commitHashes = recentCommits
				.split("\n")
				.map((line) => line.split(" ")[0])
				.filter((h) => h && !h.startsWith("chore"))
				.slice(0, 5)
				.join(",");

			const title = activeTaskName ? `Task: ${activeTaskName}` : "Session";
			const journalProc = spawnSync(
				"python3",
				[
					join(root, ".trellis", "scripts", "add_session.py"),
					"--title",
					title,
					"--commit",
					commitHashes || "HEAD",
					"--summary",
					"Session completed via trellis:finish-work",
				],
				{ cwd: root, encoding: "utf-8", timeout: 10000 },
			);

			const journalResult =
				journalProc.status === 0
					? "✅ 会话日志已记录"
					: `⚠️ 日志记录失败: ${journalProc.stderr || journalProc.stdout}`;

			// 汇总
			ctx.ui.notify(
				[
					`🎉 Session wrap-up complete`,
					``,
					archiveResult,
					journalResult,
					``,
					`Recent commits:\n${recentCommits.split("\n").slice(0, 5).join("\n")}`,
				].join("\n"),
				"info",
			);
		},
	});

	// =========================================================================
	// Session Start: Initialize runtime context
	// =========================================================================

	pi.on("session_start", async (_event, ctx) => {
		const root = findProjectRoot(ctx.cwd);
		if (!root) return;

		ensureRuntimeDirs(root);

		// Update context key based on current project for stable cross-session identity
		sessionContextKey = getContextKey(ctx.cwd);

		// Load or create session runtime
		let runtime = loadSessionRuntime(root, sessionContextKey);
		if (!runtime) {
			runtime = {
				contextKey: sessionContextKey,
				activeTask: null,
				taskStatus: null,
				lastUpdated: new Date().toISOString(),
				projectRoot: root,
			};
			saveSessionRuntime(root, runtime);
		}

		// Try to resolve active task from task.py
		const proc = spawnSync("python3", [join(root, ".trellis", "scripts", "task.py"), "current", "--source"], {
			cwd: root,
			encoding: "utf-8",
			timeout: 5000,
		});

		if (proc.status === 0 && proc.stdout?.trim()) {
			const match = proc.stdout.trim().match(/tasks\/[\S]+/);
			if (match) {
				const taskPath = `.trellis/${match[0]}`;
				setActiveTaskInRuntime(root, sessionContextKey, taskPath);
				runtime.activeTask = taskPath;
			}
		}
	});

	pi.registerCommand("trellis:session", {
		description: "Show current session runtime information",
		handler: async (_args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found", "warning");
				return;
			}

			const runtime = loadSessionRuntime(root, sessionContextKey);
			if (!runtime) {
				ctx.ui.notify("No session runtime found", "info");
				return;
			}

			ctx.ui.notify(
				[
					`Session Runtime:`,
					`  Context Key: ${runtime.contextKey}`,
					`  Active Task: ${runtime.activeTask || "(none)"}`,
					`  Task Status: ${runtime.taskStatus || "(n/a)"}`,
					`  Last Updated: ${runtime.lastUpdated}`,
					`  Project Root: ${runtime.projectRoot}`,
				].join("\n"),
				"info",
			);
		},
	});

	pi.registerCommand("trellis:hooks", {
		description: "Show configured task lifecycle hooks",
		handler: async (_args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found", "warning");
				return;
			}

			const config = parseConfigForHooks(root);
			const hooks = config.hooks;

			if (!hooks || Object.keys(hooks).length === 0) {
				ctx.ui.notify(
					[
						"No hooks configured in .trellis/config.yaml",
						"",
						"To add hooks, add to .trellis/config.yaml:",
						"",
						"hooks:",
						"  after_create:",
						"    - 'echo Task created: $TASK_JSON_PATH'",
						"  after_start:",
						"    - 'echo Task started'",
						"  after_finish:",
						"    - 'echo Task finished'",
						"  after_archive:",
						"    - 'echo Task archived'",
					].join("\n"),
					"info",
				);
				return;
			}

			const lines = ["Current hooks configuration:"];
			for (const [event, eventHooks] of Object.entries(hooks)) {
				lines.push(`\n${event}:`);
				for (const hook of eventHooks) {
					lines.push(`  - ${hook.command}`);
				}
			}

			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// =========================================================================
	// Sub-Agent Dispatch Commands
	// 读取 implement.jsonl / check.jsonl → 注入 spec 上下文 → dispatch sub-agent
	// =========================================================================

	pi.registerCommand("trellis:implement", {
		description: "Dispatch trellis-implement sub-agent: /trellis:implement <task-dir>",
		handler: async (args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found", "warning");
				return;
			}

			const { absTaskDir, error } = resolveTaskDir(args, ctx.cwd, root);
			if (error) {
				ctx.ui.notify("Usage: /trellis:implement <task-dir> (or with an active task)", "warning");
				return;
			}

			const prdPath = join(absTaskDir, "prd.md");
			if (!existsSync(prdPath)) {
				ctx.ui.notify(`prd.md not found at ${prdPath}`, "error");
				return;
			}

			const context = gatherTaskContext(absTaskDir, root, join(absTaskDir, "implement.jsonl"));
			const agentPrompt = buildAgentPrompt(
				"trellis-implement",
				"Implement the following task.",
				absTaskDir,
				context,
			);

			ctx.ui.notify(
				`🚀 Dispatching trellis-implement sub-agent\n` +
					`  Task: ${absTaskDir.split("/").pop()}\n` +
					`  Specs: ${context.jsonlLines.length} files\n` +
					`  Use worker agent with prompt below`,
				"info",
			);

			pi.sendUserMessage(agentPrompt, { deliverAs: "followUp" });
		},
	});

	pi.registerCommand("trellis:check", {
		description: "Dispatch trellis-check sub-agent: /trellis:check <task-dir>",
		handler: async (args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found", "warning");
				return;
			}

			const { absTaskDir, error } = resolveTaskDir(args, ctx.cwd, root);
			if (error) {
				ctx.ui.notify("Usage: /trellis:check <task-dir> (or with an active task)", "warning");
				return;
			}

			const context = gatherTaskContext(absTaskDir, root, join(absTaskDir, "check.jsonl"));

			const git = spawnSync("git", ["diff", "--name-only"], { cwd: root, encoding: "utf-8" });
			const changedFiles = (git.stdout ?? "").trim();

			const agentPrompt = buildAgentPrompt(
				"trellis-check",
				"Quality-check the following task.",
				absTaskDir,
				context,
				changedFiles,
			);

			ctx.ui.notify(
				`🔍 Dispatching trellis-check sub-agent\n` +
					`  Task: ${absTaskDir.split("/").pop()}\n` +
					`  Specs: ${context.jsonlLines.length} files\n` +
					`  Changes: ${changedFiles.split("\n").length} files`,
				"info",
			);

			pi.sendUserMessage(agentPrompt, { deliverAs: "followUp" });
		},
	});

	pi.registerCommand("trellis:research", {
		description: "Dispatch trellis-research sub-agent: /trellis:research <topic> [task-dir]",
		handler: async (args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found", "warning");
				return;
			}

			const parts = (args || "").trim().split(/\s+/);
			if (parts.length < 1 || !parts[0]) {
				ctx.ui.notify("Usage: /trellis:research <topic> [task-dir]", "warning");
				return;
			}

			const topic = parts[0];
			const explicitTaskDir = parts.slice(1).join(" ");

			const { absTaskDir, error } = resolveTaskDir(explicitTaskDir || undefined, ctx.cwd, root);
			const targetDir = error ? root : absTaskDir;

			const context = gatherTaskContext(targetDir, root, join(targetDir, "implement.jsonl"));
			const agentPrompt = buildAgentPrompt("trellis-research", `Research topic: ${topic}`, targetDir, context);

			ctx.ui.notify(
				`🔬 Dispatching trellis-research sub-agent\n` +
					`  Topic: ${topic}\n` +
					`  Task: ${targetDir.split("/").pop()}`,
				"info",
			);

			pi.sendUserMessage(agentPrompt, { deliverAs: "followUp" });
		},
	});

	// =========================================================================
	// trellis_subagent 工具：真正使用 pi 子进程执行 Trellis agent
	// =========================================================================

	const TrellisSubagentTask = Type.Object({
		agent_type: Type.String({ description: "trellis-implement | trellis-check | trellis-research" }),
		task: Type.String({ description: "Task prompt for the Pi Trellis sub-agent" }),
		task_dir: Type.Optional(Type.String({ description: "Task directory for context injection" })),
	});

	pi.registerTool({
		name: "trellis_subagent",
		label: "Trellis Pi Sub-Agent",
		description:
			"Execute Trellis sub-agents using isolated Pi subprocesses. " +
			"Use this instead of `trellis channel spawn --provider claude/codex` when running in Pi. " +
			"Supports single, parallel, and chain modes. Agent types: trellis-implement, trellis-check, trellis-research.",
		parameters: Type.Object({
			agent_type: Type.Optional(Type.String({ description: "Single mode agent type" })),
			task: Type.Optional(Type.String({ description: "Single mode task prompt" })),
			task_dir: Type.Optional(Type.String({ description: "Single mode task directory" })),
			tasks: Type.Optional(Type.Array(TrellisSubagentTask, { description: "Parallel mode tasks" })),
			chain: Type.Optional(
				Type.Array(TrellisSubagentTask, {
					description: "Sequential chain mode tasks; {previous} is replaced with prior output",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const projectRoot = findProjectRoot(ctx.cwd);
			if (!projectRoot)
				return {
					content: [{ type: "text", text: "No project root found" }],
					details: { error: "no_project_root" },
				};

			const root = projectRoot;
			const hasSingle = Boolean(params.agent_type && params.task);
			const hasParallel = Boolean(params.tasks && params.tasks.length > 0);
			const hasChain = Boolean(params.chain && params.chain.length > 0);
			if (Number(hasSingle) + Number(hasParallel) + Number(hasChain) !== 1) {
				return {
					content: [{ type: "text", text: "Provide exactly one mode: agent_type+task, tasks[], or chain[]." }],
					details: { error: "invalid_mode" },
				};
			}

			async function runItem(item: { agent_type: string; task: string; task_dir?: string }, previous?: string) {
				const agent = loadPiTrellisAgent(root, item.agent_type);
				if (!agent) {
					return {
						agent_type: item.agent_type,
						exitCode: 1,
						finalText: "",
						stderr: `Missing Pi agent file for ${item.agent_type} in ${join(root, ".pi", "agents")} or ${GLOBAL_PI_TRELLIS_AGENT_BASE}`,
					};
				}
				const { absTaskDir, error } = resolveTaskDir(item.task_dir, ctx.cwd, root);
				if (error) return { agent_type: item.agent_type, exitCode: 1, finalText: "", stderr: error };
				const jsonlPath = join(absTaskDir, `${item.agent_type === "trellis-check" ? "check" : "implement"}.jsonl`);
				const context = gatherTaskContext(absTaskDir, root, jsonlPath);
				const changedFiles =
					item.agent_type === "trellis-check"
						? (spawnSync("git", ["diff", "--name-only"], { cwd: root, encoding: "utf-8" }).stdout ?? "").trim()
						: undefined;
				const prompt = buildAgentPrompt(
					item.agent_type,
					item.task.replaceAll("{previous}", previous || ""),
					absTaskDir,
					context,
					changedFiles,
				);
				if (onUpdate)
					onUpdate({
						content: [{ type: "text", text: `Running ${item.agent_type} with Pi...` }],
						details: { agent_type: item.agent_type },
					});
				const result = await runPiSubagent(agent, prompt, root, signal);
				return { agent_type: item.agent_type, ...result };
			}

			let results: any[] = [];
			if (hasSingle && params.agent_type && params.task) {
				results = [await runItem({ agent_type: params.agent_type, task: params.task, task_dir: params.task_dir })];
			} else if (hasParallel && params.tasks) {
				results = await Promise.all(params.tasks.map((item) => runItem(item)));
			} else if (hasChain && params.chain) {
				let previous = "";
				for (const item of params.chain) {
					const result = await runItem(item, previous);
					results.push(result);
					previous = result.finalText || result.stderr || "";
					if (result.exitCode !== 0) break;
				}
			}

			const summary = results
				.map((result) =>
					[
						`## ${result.agent_type}`,
						`exitCode: ${result.exitCode}`,
						result.finalText || result.stderr || "(no output)",
					].join("\n"),
				)
				.join("\n\n");
			return { content: [{ type: "text", text: summary }], details: { results } };
		},
	});

	// =========================================================================
	// dispatch_subagent 工具：pi 版的 inject-subagent-context.py
	// LLM 调用此工具 → 自动读取 JSONL + prd → 返回增强 prompt；优先交给 trellis_subagent 执行
	// =========================================================================

	pi.registerTool({
		name: "dispatch_subagent",
		label: "Build Trellis Sub-Agent Prompt",
		description:
			"Compatibility helper that builds an injected prompt for a trellis sub-agent. " +
			"In Pi, prefer the `trellis_subagent` tool, which executes the sub-agent in an isolated Pi subprocess. " +
			"This helper only returns the prompt for manual workflows.",
		parameters: Type.Object({
			agent_type: Type.String({
				description:
					"Sub-agent type: trellis-implement (implement code), " +
					"trellis-check (quality check), " +
					"trellis-research (explore codebase), " +
					"trellis-sec-audit (security audit)",
			}),
			task: Type.String({
				description:
					"Task description for the sub-agent. E.g. 'Implement the auth module'" +
					" or 'Review changes against specs'",
			}),
			task_dir: Type.Optional(
				Type.String({
					description:
						"Task directory path. Auto-detected from active task if omitted. " + "E.g. .trellis/tasks/05-14-auth",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				return {
					content: [{ type: "text", text: "No project root found" }],
					details: { error: "no_project_root" },
				};
			}

			const { absTaskDir, error } = resolveTaskDir(params.task_dir, ctx.cwd, root);
			if (error) {
				return {
					content: [{ type: "text", text: error }],
					details: { error: "no_active_task" },
				};
			}

			const agentType = params.agent_type;
			const taskName = absTaskDir.split("/").pop() || "unknown";
			const jsonlPath = join(absTaskDir, `${agentType === "trellis-check" ? "check" : "implement"}.jsonl`);
			const context = gatherTaskContext(absTaskDir, root, jsonlPath);
			const enhancedPrompt = buildAgentPrompt(agentType, params.task, absTaskDir, context);

			return {
				content: [
					{
						type: "text",
						text: [
							`## ✅ Dispatch Ready: ${agentType}`,
							``,
							`| Field | Value |`,
							`|-------|-------|`,
							`| Task | ${taskName} |`,
							`| Specs loaded | ${context.specContents.length} |`,
							`| Research files | ${context.researchContents.length} |`,
							`| prd.md | ${context.prdContent ? "✅" : "❌"} |`,
							`| info.md | ${context.infoContent ? "✅" : "❌"} |`,
							``,
							`Pi default: call trellis_subagent with this agent_type/task/task_dir to execute in an isolated Pi subprocess.`,
							`Manual prompt follows:`,
							``,
							"```",
							enhancedPrompt,
							"```",
						].join("\n"),
					},
				],
				details: {
					agent_type: agentType,
					task_name: taskName,
					spec_files: context.jsonlLines.length,
					has_prd: !!context.prdContent,
					has_info: !!context.infoContent,
					enhanced_prompt: enhancedPrompt,
				},
			};
		},
	});
}
