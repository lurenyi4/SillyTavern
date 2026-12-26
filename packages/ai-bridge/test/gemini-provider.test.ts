import { type CharacterCard, createScopedVariables } from "@pi-sillytavern/core";
import { PromptCompiler } from "@pi-sillytavern/prompt-engine";
import { describe, expect, it, vi } from "vitest";
import { type GeminiClientLike, GeminiProvider, type GeminiStreamChunkLike, type StreamEvent } from "../src/index.ts";

function makeCharacter(): CharacterCard {
	return {
		id: "char-gem",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Sera",
		description: "A seasoned astronomer cataloging deep-space signals. ".repeat(20),
		personality: "Thoughtful and observant.",
		scenario: "Quiet dome observatory.",
		firstMes: "Look at this spectrum.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "Stay in character as Sera.",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		extensions: {},
	};
}

async function* asAsyncIterable<T>(items: T[]): AsyncGenerator<T> {
	for (const item of items) {
		yield item;
	}
}

describe("GeminiProvider", () => {
	const compiler = new PromptCompiler();

	it("creates explicit cachedContents, reuses it on identical prefix, refreshes TTL near expiry, and parses thought + text + usage", async () => {
		let nowMs = 1_000_000;
		const createCache = vi.fn(async () => ({
			name: "cachedContents/abc123",
			expireTime: new Date(nowMs + 3600_000).toISOString(),
			usageMetadata: { totalTokenCount: 500 },
		}));
		const updateCache = vi.fn(async () => ({
			name: "cachedContents/abc123",
			expireTime: new Date(nowMs + 3600_000).toISOString(),
		}));
		const generateContentStream = vi.fn(async () =>
			asAsyncIterable<GeminiStreamChunkLike>([
				{
					candidates: [{ content: { parts: [{ text: "Analyzing starlight...", thought: true }] } }],
				},
				{
					candidates: [
						{ content: { parts: [{ text: "The signal repeats every 4.2 seconds." }] }, finishReason: "STOP" },
					],
					usageMetadata: {
						promptTokenCount: 600,
						cachedContentTokenCount: 500,
						candidatesTokenCount: 18,
						thoughtsTokenCount: 12,
						totalTokenCount: 630,
					},
				},
			]),
		);

		const mockClient: GeminiClientLike = {
			models: { generateContentStream },
			caches: { create: createCache, update: updateCache },
		};

		const provider = new GeminiProvider({
			client: mockClient,
			defaultExplicitCacheMinTokens: 50,
			defaultTtlSeconds: 3600,
			defaultRefreshThresholdSeconds: 300,
			now: () => nowMs,
		});

		const character = makeCharacter();
		const turn1 = compiler.compile({
			character,
			history: [],
			userInput: "First question",
			variables: createScopedVariables({ chat: { step: 1 } }),
		});
		const turn2 = compiler.compile({
			character,
			history: [],
			userInput: "Second question with different Tier 2 tail",
			variables: createScopedVariables({ chat: { step: 2 } }),
		});

		// Turn 1: creates explicit cache
		const events1: StreamEvent[] = [];
		for await (const ev of provider.stream({ compiledPrompt: turn1, model: "gemini-2.5-pro" })) {
			events1.push(ev);
		}
		expect(createCache).toHaveBeenCalledTimes(1);
		expect(updateCache).toHaveBeenCalledTimes(0);
		expect(provider.activeExplicitCacheCount).toBe(1);

		// Verify systemInstruction was NOT duplicated when cachedContent is set
		const call1Params = (generateContentStream.mock.calls[0] as unknown as [Record<string, any>])[0];
		expect(call1Params.config.cachedContent).toBe("cachedContents/abc123");
		expect(call1Params.config.systemInstruction).toBeUndefined();

		const done1 = events1.find((e) => e.type === "done");
		expect(done1?.type).toBe("done");
		if (done1?.type === "done") {
			expect(done1.reasoning).toBe("Analyzing starlight...");
			expect(done1.content).toBe("The signal repeats every 4.2 seconds.");
			expect(done1.usage.cacheWriteTokens).toBe(500);
			expect(done1.usage.cacheReadTokens).toBe(500);
			expect(done1.usage.reasoningTokens).toBe(12);
			expect(done1.usage.cacheHitRate).toBeCloseTo(500 / 600, 5);
		}

		// Turn 2: same prefix -> reuses explicit cache without calling caches.create again
		const result2 = await provider.complete({ compiledPrompt: turn2, model: "gemini-2.5-pro" });
		expect(createCache).toHaveBeenCalledTimes(1);
		expect(updateCache).toHaveBeenCalledTimes(0);
		expect(result2.explicitCacheUsed).toBe(true);
		expect(result2.usage.cacheWriteTokens).toBe(0);

		// Advance clock close to expiry (within 300s threshold) -> triggers TTL refresh
		nowMs += 3400_000;
		await provider.complete({ compiledPrompt: turn2, model: "gemini-2.5-pro" });
		expect(createCache).toHaveBeenCalledTimes(1);
		expect(updateCache).toHaveBeenCalledTimes(1);
	});

	it("falls back seamlessly to implicit caching if explicit cache creation fails", async () => {
		const generateContentStream = vi.fn(async () =>
			asAsyncIterable<GeminiStreamChunkLike>([
				{
					text: "Implicit fallback reply.",
					usageMetadata: {
						promptTokenCount: 400,
						cachedContentTokenCount: 300,
						candidatesTokenCount: 10,
					},
				},
			]),
		);

		const mockClient: GeminiClientLike = {
			models: { generateContentStream },
			caches: {
				create: vi.fn(async () => {
					throw new Error("Model does not support explicit caching");
				}),
				update: vi.fn(async () => ({})),
			},
		};

		const provider = new GeminiProvider({
			client: mockClient,
			defaultExplicitCacheMinTokens: 10,
		});

		const compiled = compiler.compile({
			character: makeCharacter(),
			history: [],
			userInput: "Hello",
		});

		const result = await provider.complete({ compiledPrompt: compiled, model: "gemini-2.5-flash" });
		expect(result.explicitCacheUsed).toBe(false);
		expect(result.content).toBe("Implicit fallback reply.");
		expect(result.usage.cacheReadTokens).toBe(300);
		expect(result.usage.cacheHitRate).toBeCloseTo(0.75, 5);

		const params = (generateContentStream.mock.calls[0] as unknown as [Record<string, any>])[0];
		expect(params.config.cachedContent).toBeUndefined();
		expect(params.config.systemInstruction).toBeDefined();
	});
});
