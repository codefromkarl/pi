import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	mkdir as fsMkdir,
	readFile as fsReadFile,
	rename as fsRename,
	rm as fsRm,
	writeFile as fsWriteFile,
} from "fs/promises";
import { dirname } from "path";
import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import { detectLineEnding, generateUnifiedPatch, normalizeToLF, restoreLineEndings, stripBom } from "./edit-diff.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const applyPatchSchema = Type.Object(
	{
		patch: Type.String({ description: "Codex apply_patch patch text, starting with *** Begin Patch" }),
	},
	{ additionalProperties: false },
);

export type ApplyPatchToolInput = Static<typeof applyPatchSchema>;

export interface ApplyPatchToolDetails {
	patch: string;
	changedFiles: string[];
}

export interface ApplyPatchOperations {
	readFile: (absolutePath: string) => Promise<Buffer>;
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	mkdir: (dir: string) => Promise<void>;
	rm: (absolutePath: string) => Promise<void>;
	rename: (from: string, to: string) => Promise<void>;
}

const defaultApplyPatchOperations: ApplyPatchOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => {}),
	rm: (path) => fsRm(path, { force: false }),
	rename: (from, to) => fsRename(from, to),
};

export interface ApplyPatchToolOptions {
	operations?: ApplyPatchOperations;
}

type PatchLine = {
	kind: "context" | "remove" | "add";
	text: string;
};

type PatchOperation =
	| { kind: "add"; path: string; lines: string[] }
	| { kind: "delete"; path: string }
	| { kind: "update"; path: string; moveTo?: string; lines: PatchLine[] };

type SplitContent = {
	lines: string[];
	trailingNewline: boolean;
};

function prepareApplyPatchArguments(input: unknown): ApplyPatchToolInput {
	if (typeof input === "string") {
		return { patch: input };
	}
	if (!input || typeof input !== "object") {
		return input as ApplyPatchToolInput;
	}
	const args = input as Record<string, unknown>;
	if (typeof args.input === "string" && typeof args.patch !== "string") {
		return { patch: args.input };
	}
	return args as ApplyPatchToolInput;
}

function splitLines(content: string): string[] {
	return content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

function parsePatch(patch: string): PatchOperation[] {
	const lines = splitLines(patch.trimEnd());
	if (lines[0] !== "*** Begin Patch") {
		throw new Error("Invalid apply_patch input: expected *** Begin Patch header.");
	}
	if (lines[lines.length - 1] !== "*** End Patch") {
		throw new Error("Invalid apply_patch input: expected *** End Patch footer.");
	}

	const operations: PatchOperation[] = [];
	let index = 1;
	while (index < lines.length - 1) {
		const line = lines[index];
		if (line.startsWith("*** Add File: ")) {
			const path = line.slice("*** Add File: ".length).trim();
			index++;
			const added: string[] = [];
			while (index < lines.length - 1 && !lines[index].startsWith("*** ")) {
				const patchLine = lines[index];
				if (!patchLine.startsWith("+")) {
					throw new Error(`Invalid add-file patch line in ${path}: expected + prefix.`);
				}
				added.push(patchLine.slice(1));
				index++;
			}
			operations.push({ kind: "add", path, lines: added });
			continue;
		}

		if (line.startsWith("*** Delete File: ")) {
			operations.push({ kind: "delete", path: line.slice("*** Delete File: ".length).trim() });
			index++;
			continue;
		}

		if (line.startsWith("*** Update File: ")) {
			const path = line.slice("*** Update File: ".length).trim();
			index++;
			let moveTo: string | undefined;
			const patchLines: PatchLine[] = [];
			while (
				index < lines.length - 1 &&
				!lines[index].startsWith("*** Update File: ") &&
				!lines[index].startsWith("*** Add File: ") &&
				!lines[index].startsWith("*** Delete File: ")
			) {
				const patchLine = lines[index];
				if (patchLine.startsWith("*** Move to: ")) {
					moveTo = patchLine.slice("*** Move to: ".length).trim();
				} else if (patchLine.startsWith("@@")) {
					// Hunk markers are optional location hints; matching is content based.
				} else if (patchLine.startsWith(" ")) {
					patchLines.push({ kind: "context", text: patchLine.slice(1) });
				} else if (patchLine.startsWith("-")) {
					patchLines.push({ kind: "remove", text: patchLine.slice(1) });
				} else if (patchLine.startsWith("+")) {
					patchLines.push({ kind: "add", text: patchLine.slice(1) });
				} else if (patchLine === "") {
					throw new Error(`Invalid update patch line in ${path}: empty patch lines must have a prefix.`);
				} else {
					throw new Error(`Invalid update patch line in ${path}: ${patchLine}`);
				}
				index++;
			}
			operations.push({ kind: "update", path, moveTo, lines: patchLines });
			continue;
		}

		throw new Error(`Invalid apply_patch operation header: ${line}`);
	}

	if (operations.length === 0) {
		throw new Error("Invalid apply_patch input: patch contains no file operations.");
	}
	return operations;
}

function splitContent(content: string): SplitContent {
	if (content === "") {
		return { lines: [], trailingNewline: false };
	}
	const trailingNewline = content.endsWith("\n");
	const body = trailingNewline ? content.slice(0, -1) : content;
	return { lines: body === "" ? [] : body.split("\n"), trailingNewline };
}

function joinContent(content: SplitContent): string {
	const body = content.lines.join("\n");
	return content.trailingNewline ? `${body}\n` : body;
}

function findSequence(haystack: string[], needle: string[], start: number): number {
	if (needle.length === 0) {
		return start;
	}
	for (let index = start; index <= haystack.length - needle.length; index++) {
		let matched = true;
		for (let offset = 0; offset < needle.length; offset++) {
			if (haystack[index + offset] !== needle[offset]) {
				matched = false;
				break;
			}
		}
		if (matched) {
			return index;
		}
	}
	return -1;
}

function applyPatchLines(original: SplitContent, patchLines: PatchLine[], path: string): SplitContent {
	if (patchLines.length === 0) {
		return original;
	}

	const lines = [...original.lines];
	let cursor = 0;
	let index = 0;
	while (index < patchLines.length) {
		const hunk: PatchLine[] = [];
		while (index < patchLines.length) {
			hunk.push(patchLines[index]);
			index++;
			if (
				index < patchLines.length &&
				patchLines[index - 1].kind === "add" &&
				patchLines[index].kind === "context"
			) {
				break;
			}
		}

		const oldLines = hunk.filter((line) => line.kind !== "add").map((line) => line.text);
		const newLines = hunk.filter((line) => line.kind !== "remove").map((line) => line.text);
		const matchIndex = findSequence(lines, oldLines, cursor);
		if (matchIndex < 0) {
			throw new Error(`Could not apply patch to ${path}: hunk context did not match.`);
		}
		lines.splice(matchIndex, oldLines.length, ...newLines);
		cursor = matchIndex + newLines.length;
	}

	return { lines, trailingNewline: original.trailingNewline };
}

async function applyOperation(
	operation: PatchOperation,
	cwd: string,
	ops: ApplyPatchOperations,
	signal: AbortSignal | undefined,
): Promise<{ changedPath: string; before: string; after: string }> {
	const throwIfAborted = (): void => {
		if (signal?.aborted) throw new Error("Operation aborted");
	};

	const absolutePath = resolveToCwd(operation.path, cwd);
	return withFileMutationQueue(absolutePath, async () => {
		throwIfAborted();

		if (operation.kind === "add") {
			const after = operation.lines.length > 0 ? `${operation.lines.join("\n")}\n` : "";
			await ops.mkdir(dirname(absolutePath));
			throwIfAborted();
			await ops.writeFile(absolutePath, after);
			return { changedPath: operation.path, before: "", after };
		}

		const buffer = await ops.readFile(absolutePath);
		const rawContent = buffer.toString("utf-8");
		const { bom, text } = stripBom(rawContent);
		const originalEnding = detectLineEnding(text);
		const normalized = normalizeToLF(text);
		throwIfAborted();

		if (operation.kind === "delete") {
			await ops.rm(absolutePath);
			return { changedPath: operation.path, before: normalized, after: "" };
		}

		const updated = applyPatchLines(splitContent(normalized), operation.lines, operation.path);
		const updatedNormalized = joinContent(updated);
		const finalContent = bom + restoreLineEndings(updatedNormalized, originalEnding);
		await ops.writeFile(absolutePath, finalContent);
		throwIfAborted();

		if (operation.moveTo) {
			const absoluteMoveTo = resolveToCwd(operation.moveTo, cwd);
			await ops.mkdir(dirname(absoluteMoveTo));
			await ops.rename(absolutePath, absoluteMoveTo);
			return { changedPath: operation.moveTo, before: normalized, after: updatedNormalized };
		}

		return { changedPath: operation.path, before: normalized, after: updatedNormalized };
	});
}

export function createApplyPatchToolDefinition(
	cwd: string,
	options?: ApplyPatchToolOptions,
): ToolDefinition<typeof applyPatchSchema, ApplyPatchToolDetails> {
	const ops = options?.operations ?? defaultApplyPatchOperations;
	return {
		name: "apply_patch",
		label: "apply_patch",
		description: "Apply a Codex-style freeform patch to files in the current workspace.",
		promptSnippet: "Apply Codex-style patches to files",
		promptGuidelines: [
			"Use apply_patch only when you already have a complete Codex-style patch. Prefer edit/write for ordinary file edits.",
		],
		parameters: applyPatchSchema,
		prepareArguments: prepareApplyPatchArguments,
		executionMode: "sequential",
		async execute(_toolCallId, input: ApplyPatchToolInput, signal, _onUpdate, _ctx) {
			const operations = parsePatch(input.patch);
			const changes = [];
			for (const operation of operations) {
				changes.push(await applyOperation(operation, cwd, ops, signal));
			}

			const combinedPatch = changes
				.map((change) => generateUnifiedPatch(change.changedPath, change.before, change.after))
				.join("\n");
			const changedFiles = changes.map((change) => change.changedPath);
			const summary = changedFiles.join(", ");
			return {
				content: [{ type: "text", text: `Applied patch to ${summary}.` }],
				details: { patch: combinedPatch, changedFiles },
			};
		},
	};
}

export function createApplyPatchTool(cwd: string, options?: ApplyPatchToolOptions): AgentTool<typeof applyPatchSchema> {
	return wrapToolDefinition(createApplyPatchToolDefinition(cwd, options));
}
