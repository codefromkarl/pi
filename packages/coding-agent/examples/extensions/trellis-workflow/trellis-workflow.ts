/**
 * Trellis Workflow Enhancement Extension
 *
 * Enhances the existing trellis.ts with advanced features from mindfold-ai/Trellis:
 * 1. Task lifecycle hooks system
 * 2. Session-scoped active task pointers
 * 3. Automatic workflow state injection
 *
 * This extension works alongside trellis.ts, adding new capabilities without
 * duplicating existing commands.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// =============================================================================
// Constants
// =============================================================================

const TRELLIS_RUNTIME_DIR = ".trellis/.runtime";
const SESSIONS_DIR = join(TRELLIS_RUNTIME_DIR, "sessions");
const CONFIG_FILE = ".trellis/config.yaml";

// =============================================================================
// Types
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
	session_commit_message?: string;
	max_journal_lines?: number;
	session_auto_commit?: boolean;
	hooks?: TaskLifecycleHooks;
	packages?: Record<string, { path: string; type?: string }>;
	default_package?: string;
	codex?: { dispatch_mode?: string };
}

interface SessionRuntime {
	contextKey: string;
	activeTask: string | null;
	taskStatus: string | null;
	lastUpdated: string;
	projectRoot: string;
}

interface WorkflowStateBlock {
	status: string;
	content: string;
}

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

function getContextKey(): string {
	return process.env.TRELLIS_CONTEXT_ID || randomUUID();
}

function getSessionFilePath(contextKey: string): string {
	return join(SESSIONS_DIR, `${contextKey}.json`);
}

function ensureRuntimeDirs(projectRoot: string): void {
	const runtimeDir = join(projectRoot, TRELLIS_RUNTIME_DIR);
	const sessionsDir = join(projectRoot, SESSIONS_DIR);

	if (!existsSync(runtimeDir)) {
		mkdirSync(runtimeDir, { recursive: true });
	}
	if (!existsSync(sessionsDir)) {
		mkdirSync(sessionsDir, { recursive: true });
	}
}

// =============================================================================
// Config Parser
// =============================================================================

function parseConfig(projectRoot: string): TrellisConfig {
	const configPath = join(projectRoot, CONFIG_FILE);
	if (!existsSync(configPath)) {
		return {};
	}

	try {
		const content = readFileSync(configPath, "utf-8");
		const config: TrellisConfig = {};

		const lines = content.split("\n");
		let currentSection = "";
		let currentSubSection = "";

		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;

			if (trimmed.startsWith("session_commit_message:")) {
				config.session_commit_message = trimmed.split(":")[1]?.trim().replace(/['"]/g, "");
			} else if (trimmed.startsWith("max_journal_lines:")) {
				config.max_journal_lines = parseInt(trimmed.split(":")[1]?.trim() || "2000", 10);
			} else if (trimmed.startsWith("session_auto_commit:")) {
				config.session_auto_commit = trimmed.split(":")[1]?.trim().toLowerCase() === "true";
			} else if (trimmed === "hooks:") {
				currentSection = "hooks";
				config.hooks = {};
			} else if (trimmed === "packages:") {
				currentSection = "packages";
				config.packages = {};
			} else if (trimmed === "codex:") {
				currentSection = "codex";
				config.codex = {};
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

// =============================================================================
// Task Lifecycle Hooks
// =============================================================================

async function runLifecycleHooks(
	projectRoot: string,
	event: keyof TaskLifecycleHooks,
	taskJsonPath: string,
): Promise<void> {
	const config = parseConfig(projectRoot);
	const hooks = config.hooks?.[event];

	if (!hooks || hooks.length === 0) {
		return;
	}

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
// Session Runtime Management
// =============================================================================

function loadSessionRuntime(projectRoot: string, contextKey: string): SessionRuntime | null {
	const filePath = join(projectRoot, getSessionFilePath(contextKey));
	if (!existsSync(filePath)) {
		return null;
	}

	try {
		const content = readFileSync(filePath, "utf-8");
		return JSON.parse(content);
	} catch {
		return null;
	}
}

function saveSessionRuntime(projectRoot: string, runtime: SessionRuntime): void {
	ensureRuntimeDirs(projectRoot);
	const filePath = join(projectRoot, getSessionFilePath(runtime.contextKey));
	writeFileSync(filePath, JSON.stringify(runtime, null, 2));
}

function getActiveTask(projectRoot: string, contextKey: string): string | null {
	const runtime = loadSessionRuntime(projectRoot, contextKey);
	return runtime?.activeTask || null;
}

function setActiveTask(projectRoot: string, contextKey: string, taskPath: string | null): void {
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

// =============================================================================
// Workflow State Parser
// =============================================================================

function parseWorkflowStateBlocks(workflowContent: string): WorkflowStateBlock[] {
	const blocks: WorkflowStateBlock[] = [];
	const lines = workflowContent.split("\n");

	let currentBlock: WorkflowStateBlock | null = null;
	let blockContent: string[] = [];

	for (const line of lines) {
		const startMatch = line.match(/^\[workflow-state:([^\]]+)\]$/);
		if (startMatch) {
			currentBlock = {
				status: startMatch[1],
				content: "",
			};
			blockContent = [];
			continue;
		}

		const endMatch = line.match(/^\[\/workflow-state:([^\]]+)\]$/);
		if (endMatch && currentBlock) {
			currentBlock.content = blockContent.join("\n").trim();
			blocks.push(currentBlock);
			currentBlock = null;
			blockContent = [];
			continue;
		}

		if (currentBlock) {
			blockContent.push(line);
		}
	}

	return blocks;
}

function getWorkflowStateBlock(projectRoot: string, status: string): string | null {
	const workflowPath = join(projectRoot, ".trellis/workflow.md");
	if (!existsSync(workflowPath)) {
		return null;
	}

	try {
		const content = readFileSync(workflowPath, "utf-8");
		const blocks = parseWorkflowStateBlocks(content);
		const block = blocks.find((b) => b.status === status);
		return block?.content || null;
	} catch {
		return null;
	}
}

function getTaskStatus(projectRoot: string, taskPath: string): string | null {
	const taskJsonPath = join(projectRoot, taskPath, "task.json");
	if (!existsSync(taskJsonPath)) {
		return null;
	}

	try {
		const taskJson = JSON.parse(readFileSync(taskJsonPath, "utf-8"));
		return taskJson.status || null;
	} catch {
		return null;
	}
}

// =============================================================================
// Extension
// =============================================================================

export default function trellisWorkflowExtension(pi: ExtensionAPI): void {
	const contextKey = getContextKey();

	// =========================================================================
	// Session Start: Inject workflow state
	// =========================================================================

	pi.on("session_start", async (_event, ctx) => {
		const root = findProjectRoot(ctx.cwd);
		if (!root) return;

		ensureRuntimeDirs(root);

		// Load or create session runtime
		let runtime = loadSessionRuntime(root, contextKey);
		if (!runtime) {
			runtime = {
				contextKey,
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
			const match = proc.stdout.trim().match(/tasks\/[^\s]+/);
			if (match) {
				const taskPath = `.trellis/${match[0]}`;
				setActiveTask(root, contextKey, taskPath);
				runtime.activeTask = taskPath;
				runtime.taskStatus = getTaskStatus(root, taskPath);
			}
		}

		// Inject startup context
		const startupContext = buildStartupContext(root, runtime);
		if (startupContext) {
			ctx.ui.notify(startupContext, "info");
		}
	});

	// =========================================================================
	// User Prompt Submit: Inject workflow state
	// =========================================================================

	pi.on("input", async (_event, ctx) => {
		const root = findProjectRoot(ctx.cwd);
		if (!root) return;

		const runtime = loadSessionRuntime(root, contextKey);
		if (!runtime) return;

		// Determine status
		let status = "no_task";
		if (runtime.activeTask) {
			const taskStatus = getTaskStatus(root, runtime.activeTask);
			if (taskStatus) {
				status = taskStatus;
				runtime.taskStatus = taskStatus;
				saveSessionRuntime(root, runtime);
			}
		}

		// Get workflow state block
		const stateBlock = getWorkflowStateBlock(root, status);
		if (stateBlock) {
			return {
				context: `<workflow-state>\n${stateBlock}\n</workflow-state>`,
			};
		}

		return null;
	});

	// =========================================================================
	// Commands: New capabilities not in trellis.ts
	// =========================================================================

	// Session runtime info
	pi.registerCommand("trellis:session", {
		description: "Show current session runtime information",
		handler: async (_args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found", "warning");
				return;
			}

			const runtime = loadSessionRuntime(root, contextKey);
			if (!runtime) {
				ctx.ui.notify("No session runtime found", "info");
				return;
			}

			const status = runtime.activeTask ? getTaskStatus(root, runtime.activeTask) : null;

			ctx.ui.notify(
				[
					`Session Runtime:`,
					`  Context Key: ${runtime.contextKey}`,
					`  Active Task: ${runtime.activeTask || "(none)"}`,
					`  Task Status: ${status || "(n/a)"}`,
					`  Last Updated: ${runtime.lastUpdated}`,
					`  Project Root: ${runtime.projectRoot}`,
				].join("\n"),
				"info",
			);
		},
	});

	// Show/configure hooks
	pi.registerCommand("trellis:hooks", {
		description: "Show or configure task lifecycle hooks",
		getArgumentCompletions: (prefix: string) => {
			const actions = [
				{ value: "show", label: "Show current hooks" },
				{ value: "test", label: "Test hooks configuration" },
			];
			return actions.filter((a) => a.value.startsWith(prefix)).map((a) => ({ value: a.value, label: a.label }));
		},
		handler: async (args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				ctx.ui.notify("No project root found", "warning");
				return;
			}

			const config = parseConfig(root);
			const arg = args?.trim();

			if (arg === "test") {
				ctx.ui.notify("Testing hooks configuration...", "info");

				const events: (keyof TaskLifecycleHooks)[] = [
					"after_create",
					"after_start",
					"after_finish",
					"after_archive",
				];
				for (const event of events) {
					const hooks = config.hooks?.[event];
					if (hooks && hooks.length > 0) {
						ctx.ui.notify(`  ${event}: ${hooks.length} hook(s) configured`, "info");
					}
				}

				ctx.ui.notify("Hooks test complete", "info");
				return;
			}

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
	// Hook into existing commands to run lifecycle hooks
	// =========================================================================

	// We'll intercept the existing commands by listening to session events
	// and tracking task state changes

	let lastKnownTask: string | null = null;
	let lastKnownStatus: string | null = null;

	// Track task changes and run hooks
	pi.on("turn_end", async (_event, ctx) => {
		const root = findProjectRoot(ctx.cwd);
		if (!root) return;

		const currentTask = getActiveTask(root, contextKey);
		const currentStatus = currentTask ? getTaskStatus(root, currentTask) : null;

		// Detect task creation
		if (currentTask && !lastKnownTask) {
			const taskJsonPath = join(root, currentTask, "task.json");
			await runLifecycleHooks(root, "after_create", taskJsonPath);
		}

		// Detect task start (status change to in_progress)
		if (currentTask && currentStatus === "in_progress" && lastKnownStatus !== "in_progress") {
			const taskJsonPath = join(root, currentTask, "task.json");
			await runLifecycleHooks(root, "after_start", taskJsonPath);
		}

		// Detect task finish (status change to completed)
		if (currentTask && currentStatus === "completed" && lastKnownStatus !== "completed") {
			const taskJsonPath = join(root, currentTask, "task.json");
			await runLifecycleHooks(root, "after_finish", taskJsonPath);
		}

		// Detect task archive (task removed)
		if (!currentTask && lastKnownTask) {
			const taskJsonPath = join(root, lastKnownTask, "task.json");
			await runLifecycleHooks(root, "after_archive", taskJsonPath);
		}

		lastKnownTask = currentTask;
		lastKnownStatus = currentStatus;
	});

	// =========================================================================
	// Tool: Get current task context (for other extensions/tools)
	// =========================================================================

	pi.registerTool({
		name: "get_trellis_context",
		label: "Get Trellis Context",
		description: "Get current Trellis session context including active task, status, and workflow state",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const root = findProjectRoot(ctx.cwd);
			if (!root) {
				return {
					content: [{ type: "text", text: "No project root found" }],
				};
			}

			const runtime = loadSessionRuntime(root, contextKey);
			if (!runtime) {
				return {
					content: [{ type: "text", text: "No session runtime found" }],
				};
			}

			const status = runtime.activeTask ? getTaskStatus(root, runtime.activeTask) : null;

			// Get workflow state
			const workflowState = status ? getWorkflowStateBlock(root, status) : getWorkflowStateBlock(root, "no_task");

			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								contextKey: runtime.contextKey,
								activeTask: runtime.activeTask,
								taskStatus: status,
								workflowState: workflowState ? workflowState.slice(0, 500) : null,
								lastUpdated: runtime.lastUpdated,
							},
							null,
							2,
						),
					},
				],
			};
		},
	});
}

// =============================================================================
// Helper Functions
// =============================================================================

function buildStartupContext(root: string, runtime: SessionRuntime): string | null {
	const lines: string[] = ["Trellis Session:"];

	const devFile = join(root, ".trellis/.developer");
	if (existsSync(devFile)) {
		try {
			const dev = readFileSync(devFile, "utf-8").trim();
			lines.push(`  Developer: ${dev}`);
		} catch {}
	}

	if (runtime.activeTask) {
		const taskName = runtime.activeTask.split("/").pop();
		lines.push(`  Active Task: ${taskName}`);
		if (runtime.taskStatus) {
			lines.push(`  Status: ${runtime.taskStatus}`);
		}
	} else {
		lines.push(`  Active Task: (none)`);
	}

	try {
		const proc = spawnSync("git", ["branch", "--show-current"], {
			cwd: root,
			encoding: "utf-8",
			timeout: 3000,
		});
		if (proc.status === 0 && proc.stdout?.trim()) {
			lines.push(`  Branch: ${proc.stdout.trim()}`);
		}
	} catch {}

	return lines.join("\n");
}
