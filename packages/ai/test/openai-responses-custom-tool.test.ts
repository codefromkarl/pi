import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it, vi } from "vitest";
import {
	convertResponsesMessages,
	convertResponsesTools,
	processResponsesStream,
} from "../src/providers/openai-responses-shared.ts";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	ToolResultMessage,
	Usage,
} from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-responses"> = {
	id: "gpt-5-mini",
	name: "GPT-5 Mini",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

async function* createCustomToolCallEvents(input: string): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		item: {
			type: "custom_tool_call",
			id: "ctc_test",
			call_id: "call_test",
			name: "apply_patch",
			input: "",
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.custom_tool_call_input.delta",
		item_id: "ctc_test",
		output_index: 0,
		sequence_number: 1,
		delta: input.slice(0, 20),
	} as ResponseStreamEvent;
	yield {
		type: "response.custom_tool_call_input.delta",
		item_id: "ctc_test",
		output_index: 0,
		sequence_number: 2,
		delta: input.slice(20),
	} as ResponseStreamEvent;
	yield {
		type: "response.custom_tool_call_input.done",
		item_id: "ctc_test",
		output_index: 0,
		sequence_number: 3,
		input,
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		item: {
			type: "custom_tool_call",
			id: "ctc_test",
			call_id: "call_test",
			name: "apply_patch",
			input,
		},
	} as ResponseStreamEvent;
}

describe("OpenAI Responses custom text tools", () => {
	it("sends apply_patch as a custom text tool", () => {
		const tools = convertResponsesTools([
			{
				name: "apply_patch",
				description: "Apply patch",
				parameters: {} as never,
			},
		]);

		expect(tools).toEqual([
			{
				type: "custom",
				name: "apply_patch",
				description: "Apply patch",
				format: { type: "text" },
			},
		]);
	});

	it("round-trips apply_patch calls and results as custom tool items", () => {
		const patch = "*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch";
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_test|ctc_test", name: "apply_patch", arguments: { patch } }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5-mini",
			usage,
			stopReason: "toolUse",
			timestamp: Date.now() - 2000,
		};
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_test|ctc_test",
			toolName: "apply_patch",
			content: [{ type: "text", text: "Applied patch." }],
			isError: false,
			timestamp: Date.now() - 1000,
		};
		const context: Context = {
			messages: [{ role: "user", content: "Patch it", timestamp: Date.now() - 3000 }, assistant, toolResult],
		};

		const input = convertResponsesMessages(model, context, new Set(["openai"]));
		const customCall = input.find((item) => item.type === "custom_tool_call");
		const customOutput = input.find((item) => item.type === "custom_tool_call_output");

		expect(customCall).toMatchObject({
			type: "custom_tool_call",
			call_id: "call_test",
			name: "apply_patch",
			input: patch,
		});
		expect(customOutput).toMatchObject({
			type: "custom_tool_call_output",
			call_id: "call_test",
			output: "Applied patch.",
		});
	});

	it("parses custom tool call input into apply_patch arguments", async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const stream = new AssistantMessageEventStream();
		const pushSpy = vi.spyOn(stream, "push");
		const patch = "*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch";

		await processResponsesStream(createCustomToolCallEvents(patch), output, stream, model);

		expect(output.content).toHaveLength(1);
		const persistedToolCall = output.content[0];
		expect(persistedToolCall?.type).toBe("toolCall");
		if (!persistedToolCall || persistedToolCall.type !== "toolCall") {
			throw new Error("Expected toolCall block");
		}
		expect(persistedToolCall.name).toBe("apply_patch");
		expect(persistedToolCall.arguments).toEqual({ patch });
		expect("partialInput" in persistedToolCall).toBe(false);

		const emittedEvents = pushSpy.mock.calls.map(([event]) => event as AssistantMessageEvent);
		const toolCallEnd = emittedEvents.find((event) => event.type === "toolcall_end");
		expect(toolCallEnd).toBeDefined();
		if (!toolCallEnd || toolCallEnd.type !== "toolcall_end") {
			throw new Error("Expected toolcall_end event");
		}
		expect(toolCallEnd.toolCall).toBe(persistedToolCall);
	});
});
