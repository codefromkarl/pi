import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createApplyPatchToolDefinition } from "../src/core/tools/apply-patch.ts";

function makeTempDir(prefix: string): string {
	const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

describe("apply_patch tool", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = makeTempDir("pi-apply-patch-tool-test");
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("is active by default in coding-agent sessions", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-5")!,
			settingsManager,
			sessionManager: SessionManager.inMemory(),
		});

		expect(session.getActiveToolNames()).toContain("apply_patch");
		expect(session.systemPrompt).toContain("- apply_patch: Apply Codex-style patches to files");

		session.dispose();
	});

	it("applies add and update patches", async () => {
		const tool = createApplyPatchToolDefinition(tempDir);
		await tool.execute(
			"call-1",
			{
				patch: "*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch",
			},
			undefined,
			undefined,
			undefined as never,
		);
		expect(readFileSync(join(tempDir, "hello.txt"), "utf-8")).toBe("hello\n");

		await tool.execute(
			"call-2",
			{
				patch: "*** Begin Patch\n*** Update File: hello.txt\n@@\n-hello\n+hello world\n*** End Patch",
			},
			undefined,
			undefined,
			undefined as never,
		);
		expect(readFileSync(join(tempDir, "hello.txt"), "utf-8")).toBe("hello world\n");
	});

	it("rejects unmatched update hunks", async () => {
		writeFileSync(join(tempDir, "hello.txt"), "hello\n", "utf-8");
		const tool = createApplyPatchToolDefinition(tempDir);

		await expect(
			tool.execute(
				"call-1",
				{
					patch: "*** Begin Patch\n*** Update File: hello.txt\n@@\n-missing\n+replacement\n*** End Patch",
				},
				undefined,
				undefined,
				undefined as never,
			),
		).rejects.toThrow("hunk context did not match");
	});
});
