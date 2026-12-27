import { randomUUID } from "node:crypto";
import {
	AIBridgeClient,
	DeepSeekProvider,
	FauxProvider,
	GeminiProvider,
	type LLMProvider,
	type UsageMetrics,
} from "@pi-sillytavern/ai-bridge";
import {
	type CharacterCard,
	type ChatMessage,
	type ChatSession,
	createScopedVariables,
	EventBus,
	type Lorebook,
	type Preset,
	type RegexScript,
	type ScopedVariables,
	type VariableMap,
} from "@pi-sillytavern/core";
import {
	type ExtractedIframeBlock,
	extractIframeBlocks,
	IframeRpcHost,
	type IframeRpcResponse,
	InMemoryTavernHost,
	PromptTemplatePlugin,
	type SlashRunnerPromptInjection,
	seedInitialVariables,
	TavernHelper,
	wrapIframeHtml,
} from "@pi-sillytavern/plugin-compat";
import {
	type CacheComparisonReport,
	type CompiledPrompt,
	type DynamicInjection,
	PromptCacheAnalyzer,
} from "@pi-sillytavern/prompt-engine";
import { applyRegexScripts, evaluateCbs } from "@pi-sillytavern/risu-compat";
import type { FileDataStore, ServerSettings } from "./store.ts";

export interface RenderedIframeBlock extends ExtractedIframeBlock {
	wrappedHtml: string;
}

export interface RenderedChatMessage extends ChatMessage {
	displayContent: string;
	iframeBlocks: RenderedIframeBlock[];
}

export interface RenderedChatView extends Omit<ChatSession, "messages"> {
	messages: RenderedChatMessage[];
}

export interface CacheTurnDiagnostic {
	turn: number;
	timestamp: number;
	provider: string;
	model: string;
	prefixHash: string;
	stablePrefixHash: string;
	tier0Tokens: number;
	tier1Tokens: number;
	tier2Tokens: number;
	totalTokens: number;
	cacheReadTokens: number;
	cacheHitRate: number;
	tier0Preserved: boolean;
	tier1PrefixPreserved: boolean;
	expectedPrefixHitRatio: number;
	warnings: string[];
}

export type GenerateSseEvent =
	| {
			event: "meta";
			data: {
				provider: string;
				model: string;
				tier0Tokens: number;
				tier1Tokens: number;
				tier2Tokens: number;
				totalEstimatedTokens: number;
				prefixHash: string;
				stablePrefixHash: string;
				tier0Preserved?: boolean;
				tier1PrefixPreserved?: boolean;
				expectedPrefixHitRatio?: number;
				warnings: string[];
			};
	  }
	| {
			event: "thinking";
			data: { text: string };
	  }
	| {
			event: "token";
			data: { text: string };
	  }
	| {
			event: "usage";
			data: UsageMetrics;
	  }
	| {
			event: "done";
			data: {
				message: RenderedChatMessage;
				iframeBlocks: RenderedIframeBlock[];
				usage: UsageMetrics;
				cacheReport?: CacheComparisonReport;
			};
	  }
	| {
			event: "error";
			data: { message: string };
	  };

export interface GenerateOptions {
	userInput?: string;
	presetId?: string;
	provider?: "faux" | "gemini" | "deepseek";
	model?: string;
	signal?: AbortSignal;
}

export interface ChatOrchestratorOptions {
	store: FileDataStore;
	aiClient?: AIBridgeClient;
	fauxProvider?: FauxProvider;
	userName?: string;
}

interface ChatRuntimeState {
	lastCompiled?: CompiledPrompt;
	checkpointIndex: number;
	dynamicInjections: SlashRunnerPromptInjection[];
	diagnostics: CacheTurnDiagnostic[];
}

function createDefaultDemoCharacter(): CharacterCard {
	return {
		id: "demo-aria",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description:
			"Aria is a sharp, thoughtful archivist and systems engineer stationed aboard the Orbital Library of Alexandria. She speaks clearly, keeps meticulous logs of every conversation, and specializes in high-efficiency knowledge retrieval and narrative worldbuilding.",
		personality: "Warm, analytical, witty, concise, and observant.",
		scenario:
			"You are conversing with Aria in the quiet observation deck of the Orbital Library, where starlight filters through crystalline memory cores.",
		firstMes:
			"Welcome to **pi-sillytavern**! I'm Aria, running on the 3-Tier Cache-First Prompt Engine.\n\nSend a couple of messages to watch the **Live Cache Hit-Rate HUD** lock in Tier 0 + Tier 1 prefix stability.",
		mesExample:
			"<START>\n{{user}}: How does the library stay so fast?\n{{char}}: By keeping our immutable archival prefix untouched and appending new memories strictly at the tail.",
		creatorNotes: "Built-in offline demo character for pi-sillytavern.",
		systemPrompt:
			"You are Aria, an engaging roleplay partner and systems archivist. Stay in character, respond naturally, and keep responses vivid yet focused.",
		postHistoryInstructions: "Respond as {{char}} to {{user}}'s latest message.",
		alternateGreetings: [],
		tags: ["demo", "cache-first"],
		creator: "pi-sillytavern",
		characterVersion: "1.0.0",
		extensions: {},
	};
}

function toCbsVariables(vars: Record<string, unknown>): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {};
	for (const [k, v] of Object.entries(vars)) {
		if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
			out[k] = v;
		} else if (v !== null && v !== undefined) {
			out[k] = JSON.stringify(v);
		}
	}
	return out;
}

/**
 * End-to-end chat runtime orchestrator wiring together `@pi-sillytavern/core`,
 * `@pi-sillytavern/prompt-engine`, `@pi-sillytavern/ai-bridge`,
 * `@pi-sillytavern/risu-compat`, and `@pi-sillytavern/plugin-compat`.
 */
export class ChatOrchestrator {
	readonly store: FileDataStore;
	readonly eventBus = new EventBus();
	readonly aiClient: AIBridgeClient;
	readonly analyzer = new PromptCacheAnalyzer();

	private readonly userName: string;
	private readonly fauxProvider: FauxProvider;
	private readonly chatStates = new Map<string, ChatRuntimeState>();

	constructor(options: ChatOrchestratorOptions) {
		this.store = options.store;
		this.userName = options.userName ?? "User";
		this.fauxProvider =
			options.fauxProvider ??
			new FauxProvider({
				defaultChunkSize: 18,
				responses: [
					(req, idx) => {
						const lastUser = [...req.compiledPrompt.allMessages].reverse().find((m) => m.role === "user");
						const snippet = (lastUser?.content ?? "").slice(0, 80).replace(/\s+/g, " ").trim();
						return {
							reasoning: `Analyzing turn ${idx + 1} with Tier 0 prefix ${req.compiledPrompt.tier0.prefixHash.slice(0, 8)} (${req.compiledPrompt.tier0.estimatedTokens} static tokens).`,
							content: `*[Turn ${idx + 1} · Faux Demo]* I received your message: "${snippet || "hello"}".\n\nPrefix hash \`${req.compiledPrompt.tier0.prefixHash.slice(0, 12)}\` remains locked in Tier 0 for high KV cache reuse.`,
						};
					},
				],
			});

		this.aiClient = options.aiClient ?? new AIBridgeClient([this.fauxProvider]);
		if (!this.aiClient.listProviders().includes("faux")) {
			this.aiClient.register(this.fauxProvider);
		}
	}

	private getChatState(chatId: string): ChatRuntimeState {
		let state = this.chatStates.get(chatId);
		if (!state) {
			state = { checkpointIndex: 0, dynamicInjections: [], diagnostics: [] };
			this.chatStates.set(chatId, state);
		}
		return state;
	}

	private resolveProvider(providerName: "faux" | "gemini" | "deepseek", settings: ServerSettings): LLMProvider {
		if (providerName === "faux") {
			return this.aiClient.getProvider("faux");
		}
		if (providerName === "gemini") {
			if (this.aiClient.listProviders().includes("gemini") && !settings.apiKey) {
				return this.aiClient.getProvider("gemini");
			}
			const apiKey = settings.apiKey || process.env.GEMINI_API_KEY;
			if (!apiKey) {
				throw new Error("Gemini API key is not configured. Set GEMINI_API_KEY or configure it in Settings.");
			}
			const provider = new GeminiProvider({ apiKey });
			this.aiClient.register(provider);
			return provider;
		}
		if (providerName === "deepseek") {
			if (this.aiClient.listProviders().includes("deepseek") && !settings.apiKey && !settings.baseURL) {
				return this.aiClient.getProvider("deepseek");
			}
			const apiKey = settings.apiKey || process.env.DEEPSEEK_API_KEY;
			if (!apiKey) {
				throw new Error("DeepSeek API key is not configured. Set DEEPSEEK_API_KEY or configure it in Settings.");
			}
			const provider = new DeepSeekProvider({
				apiKey,
				baseURL: settings.baseURL || undefined,
			});
			this.aiClient.register(provider);
			return provider;
		}
		return this.aiClient.getProvider("faux");
	}

	async ensureDemoCharacter(): Promise<CharacterCard> {
		const existing = await this.store.listCharacters();
		if (existing.length > 0) return existing[0];
		return this.store.saveCharacter(createDefaultDemoCharacter());
	}

	private async loadContextForSession(
		session: ChatSession,
		presetIdOverride?: string,
	): Promise<{
		character: CharacterCard;
		preset?: Preset;
		lorebooks: Lorebook[];
		regexScripts: RegexScript[];
		variables: ScopedVariables;
	}> {
		let character = await this.store.getCharacter(session.characterId);
		if (!character) {
			character = await this.ensureDemoCharacter();
		}

		const activePresetId = presetIdOverride ?? session.presetId;
		const preset = activePresetId ? ((await this.store.getPreset(activePresetId)) ?? undefined) : undefined;
		const lorebooks = await this.store.listLorebooks();
		const regexScripts = await this.store.listRegexScripts();
		let activeMessageVars: VariableMap = {};
		const latestMsg = session.messages[session.messages.length - 1];
		if (latestMsg) {
			const activeSwipe =
				latestMsg.swipes.length > 0 && latestMsg.swipeId >= 0 && latestMsg.swipeId < latestMsg.swipes.length
					? latestMsg.swipes[latestMsg.swipeId]
					: undefined;
			const rawMsgVars = activeSwipe?.variables ?? latestMsg.variables;
			if (rawMsgVars && typeof rawMsgVars === "object") {
				activeMessageVars = structuredClone(rawMsgVars);
			}
		}
		const variables = createScopedVariables({
			chat: { ...session.variables },
			message: activeMessageVars,
		});

		return { character, preset, lorebooks, regexScripts, variables };
	}

	private async renderMessageForDisplay(
		message: ChatMessage,
		context: {
			character: CharacterCard;
			preset?: Preset;
			lorebooks: Lorebook[];
			regexScripts: RegexScript[];
			variables: ScopedVariables;
		},
	): Promise<RenderedChatMessage> {
		const plugin = new PromptTemplatePlugin({
			userName: this.userName,
			getCharacter: () => context.character,
			getPreset: () => context.preset,
			getLorebooks: () => context.lorebooks,
		});

		const renderResult = await plugin.renderMessage(message.content, {
			variables: context.variables,
			character: context.character,
			lorebooks: context.lorebooks,
			preset: context.preset,
		});

		const displayText = applyRegexScripts(renderResult.content, context.regexScripts, {
			stage: "editdisplay",
			isMarkdown: true,
			cbsContext: {
				char: context.character.name,
				user: this.userName,
				variables: toCbsVariables(context.variables.chat),
			},
		});

		const extracted = extractIframeBlocks(displayText);
		const iframeBlocks: RenderedIframeBlock[] = extracted.blocks.map((block) => ({
			...block,
			wrappedHtml: wrapIframeHtml(block.html),
		}));

		return {
			...message,
			displayContent: extracted.textWithPlaceholders,
			iframeBlocks,
		};
	}

	async createChat(input: { characterId?: string; presetId?: string; title?: string }): Promise<RenderedChatView> {
		let character: CharacterCard | null = null;
		if (input.characterId) {
			character = await this.store.getCharacter(input.characterId);
		}
		if (!character) {
			character = await this.ensureDemoCharacter();
		}

		const preset = input.presetId ? ((await this.store.getPreset(input.presetId)) ?? undefined) : undefined;
		const lorebooks = await this.store.listLorebooks();

		const session = await this.store.chatStore.createSession({
			characterId: character.id,
			presetId: preset?.id,
			title: input.title ?? `${character.name} Chat`,
		});

		// Seed [InitialVariables] on session creation
		const variables = createScopedVariables();
		const allLorebooks = character.characterBook ? [character.characterBook, ...lorebooks] : lorebooks;
		const seeded = seedInitialVariables({ lorebooks: allLorebooks, promptBlocks: preset?.promptBlocks }, variables);
		if (seeded.changed) {
			await this.store.chatStore.patchVariables(session.id, variables.chat, "chat");
		}

		// Append opening greeting if present
		if (character.firstMes.trim()) {
			const cbs = evaluateCbs(character.firstMes, {
				char: character.name,
				user: this.userName,
				variables: toCbsVariables(variables.chat),
			});
			const now = Date.now();
			const firstMessage: ChatMessage = {
				id: randomUUID(),
				role: "assistant",
				name: character.name,
				content: cbs.text,
				swipes: [{ id: randomUUID(), content: cbs.text, createdAt: now }],
				swipeId: 0,
				createdAt: now,
			};
			await this.store.chatStore.appendMessage(session.id, firstMessage, now);
		}

		return (await this.getChatView(session.id))!;
	}

	async getChatView(chatId: string): Promise<RenderedChatView | null> {
		const session = await this.store.getChat(chatId);
		if (!session) return null;
		const ctx = await this.loadContextForSession(session);
		const renderedMessages: RenderedChatMessage[] = [];
		for (const msg of session.messages) {
			renderedMessages.push(await this.renderMessageForDisplay(msg, ctx));
		}
		return {
			...session,
			messages: renderedMessages,
		};
	}

	private async createTavernRuntime(chatId: string): Promise<{
		session: ChatSession;
		host: InMemoryTavernHost;
		helper: TavernHelper;
		rpcHost: IframeRpcHost;
	}> {
		const session = await this.store.getChat(chatId);
		if (!session) {
			throw new Error(`Chat "${chatId}" not found`);
		}
		const ctx = await this.loadContextForSession(session);
		const allChars = await this.store.listCharacters();
		const allPresets = await this.store.listPresets();

		const host = new InMemoryTavernHost({
			session,
			character: ctx.character,
			characters: allChars,
			preset: ctx.preset,
			presets: allPresets,
			lorebooks: ctx.lorebooks,
			variables: ctx.variables,
			regexScripts: ctx.regexScripts,
			eventBus: this.eventBus,
			userName: this.userName,
		});
		const chatState = this.getChatState(chatId);
		if (chatState.dynamicInjections.length > 0) {
			host.upsertPromptInjections(chatState.dynamicInjections);
		}

		const helper = new TavernHelper(host);
		const rpcHost = new IframeRpcHost(helper);
		return { session, host, helper, rpcHost };
	}

	async mutateMessage(
		chatId: string,
		body: {
			action: "edit" | "delete" | "swipe" | "slash";
			messageId?: string;
			content?: string;
			direction?: number;
			swipeId?: number;
			command?: string;
		},
	): Promise<{ chat: RenderedChatView; slashResult?: string }> {
		const session = await this.store.getChat(chatId);
		if (!session) {
			throw new Error(`Chat "${chatId}" not found`);
		}

		let slashResult: string | undefined;

		if (body.action === "edit") {
			if (!body.messageId || typeof body.content !== "string") {
				throw new Error("edit action requires messageId and content");
			}
			const existing = session.messages.find((m) => m.id === body.messageId);
			if (!existing) throw new Error(`Message "${body.messageId}" not found`);
			const swipes = existing.swipes.map((s, i) => (i === existing.swipeId ? { ...s, content: body.content! } : s));
			await this.store.chatStore.updateMessage(chatId, body.messageId, {
				content: body.content,
				swipes,
			});
		} else if (body.action === "delete") {
			if (!body.messageId) throw new Error("delete action requires messageId");
			await this.store.chatStore.deleteMessage(chatId, body.messageId);
			const chatState = this.getChatState(chatId);
			const remainingCount = session.messages.filter((m) => m.id !== body.messageId && !m.isHidden).length;
			if (remainingCount < chatState.checkpointIndex) {
				chatState.checkpointIndex = 0;
			}
		} else if (body.action === "swipe") {
			if (!body.messageId) throw new Error("swipe action requires messageId");
			const existing = session.messages.find((m) => m.id === body.messageId);
			if (!existing || existing.swipes.length === 0) {
				throw new Error(`Message "${body.messageId}" has no swipes`);
			}
			const targetIndex =
				body.swipeId !== undefined
					? Math.max(0, Math.min(existing.swipes.length - 1, body.swipeId))
					: (existing.swipeId + (body.direction ?? 1) + existing.swipes.length) % existing.swipes.length;
			const activeSwipe = existing.swipes[targetIndex];
			await this.store.chatStore.updateMessage(chatId, body.messageId, {
				swipeId: targetIndex,
				content: activeSwipe.content,
				reasoning: activeSwipe.reasoning,
				variables: activeSwipe.variables ? structuredClone(activeSwipe.variables) : {},
			});
		} else if (body.action === "slash") {
			if (!body.command) throw new Error("slash action requires command");
			const { session: runtimeSession, helper, host } = await this.createTavernRuntime(chatId);
			const prevVarSnapshot = JSON.stringify(runtimeSession.variables);
			const prevMsgVarSnapshots = new Map<string, string>(
				runtimeSession.messages.map((m) => [m.id, JSON.stringify(m.variables ?? {})]),
			);
			slashResult = await helper.triggerSlash(body.command);

			const chatState = this.getChatState(chatId);
			chatState.dynamicInjections = host.getPromptInjections();

			const nextVars = host.getVariables().chat;
			if (JSON.stringify(nextVars) !== prevVarSnapshot) {
				await this.store.chatStore.patchVariables(chatId, nextVars, "chat");
			}
			for (const msg of runtimeSession.messages) {
				const prevSnap = prevMsgVarSnapshots.get(msg.id);
				const nextSnap = JSON.stringify(msg.variables ?? {});
				if (prevSnap !== undefined && nextSnap !== prevSnap) {
					const clonedMsgVars = structuredClone(msg.variables ?? {});
					const updatedSwipes = msg.swipes.map((s, i) => (i === msg.swipeId ? { ...s, variables: clonedMsgVars } : s));
					await this.store.chatStore.updateMessage(chatId, msg.id, {
						variables: clonedMsgVars,
						swipes: updatedSwipes,
					});
				}
			}

			if (slashResult.trim()) {
				const now = Date.now();
				await this.store.chatStore.appendMessage(
					chatId,
					{
						id: randomUUID(),
						role: "system",
						name: "Slash",
						content: slashResult,
						swipes: [{ id: randomUUID(), content: slashResult, createdAt: now }],
						swipeId: 0,
						createdAt: now,
					},
					now,
				);
			}
		}

		const chat = (await this.getChatView(chatId))!;
		return { chat, ...(slashResult !== undefined ? { slashResult } : {}) };
	}

	async executeRpc(chatId: string, rpcPayload: unknown): Promise<IframeRpcResponse> {
		const { session, host, rpcHost } = await this.createTavernRuntime(chatId);
		const prevVarsJson = JSON.stringify(session.variables);
		const prevMsgVarSnapshots = new Map<string, string>(
			session.messages.map((m) => [m.id, JSON.stringify(m.variables ?? {})]),
		);
		const prevMsgCount = session.messages.length;

		let captured: IframeRpcResponse | null = null;
		const response = await rpcHost.handleMessage(rpcPayload, {
			postMessage(msg: unknown) {
				captured = msg as IframeRpcResponse;
			},
		});

		const finalResponse = response ?? captured;
		if (!finalResponse) {
			return {
				__piStRpc: true,
				kind: "response",
				id: "unknown",
				error: { message: "Invalid RPC request payload", code: "INVALID_REQUEST" },
			};
		}

		// Persist any prompt injection, chat/message variable, or message mutations triggered by the iframe RPC
		const chatState = this.getChatState(chatId);
		chatState.dynamicInjections = host.getPromptInjections();

		const nextVars = host.getVariables().chat;
		if (JSON.stringify(nextVars) !== prevVarsJson) {
			await this.store.chatStore.patchVariables(chatId, nextVars, "chat");
		}
		if (session.messages.length > prevMsgCount) {
			for (let i = prevMsgCount; i < session.messages.length; i++) {
				await this.store.chatStore.appendMessage(chatId, session.messages[i]);
			}
		}
		for (const msg of session.messages) {
			const prevSnap = prevMsgVarSnapshots.get(msg.id);
			const nextSnap = JSON.stringify(msg.variables ?? {});
			if (prevSnap !== undefined && nextSnap !== prevSnap) {
				const clonedMsgVars = structuredClone(msg.variables ?? {});
				const updatedSwipes = msg.swipes.map((s, i) => (i === msg.swipeId ? { ...s, variables: clonedMsgVars } : s));
				await this.store.chatStore.updateMessage(chatId, msg.id, {
					variables: clonedMsgVars,
					swipes: updatedSwipes,
				});
			}
		}

		return finalResponse;
	}

	getCacheDiagnostics(chatId: string): {
		chatId: string;
		turns: CacheTurnDiagnostic[];
		latest?: CacheTurnDiagnostic;
	} {
		const state = this.getChatState(chatId);
		return {
			chatId,
			turns: [...state.diagnostics],
			latest: state.diagnostics[state.diagnostics.length - 1],
		};
	}

	async *generateStream(
		chatId: string,
		options: GenerateOptions = {},
	): AsyncGenerator<GenerateSseEvent, void, unknown> {
		const session = await this.store.getChat(chatId);
		if (!session) {
			yield { event: "error", data: { message: `Chat "${chatId}" not found` } };
			return;
		}

		const settings = await this.store.getSettings();
		const providerName = options.provider ?? settings.provider;
		const model =
			options.model ??
			settings.model ??
			(providerName === "gemini" ? "gemini-2.5-flash" : providerName === "deepseek" ? "deepseek-chat" : "faux-demo");

		const ctx = await this.loadContextForSession(session, options.presetId);
		const cbsVars = toCbsVariables(ctx.variables.chat);

		// 1. Apply editinput regex and append user message if provided
		let processedUserInput = options.userInput?.trim() ?? "";
		if (processedUserInput) {
			processedUserInput = applyRegexScripts(processedUserInput, ctx.regexScripts, {
				stage: "editinput",
				cbsContext: {
					char: ctx.character.name,
					user: this.userName,
					variables: cbsVars,
				},
			});

			const now = Date.now();
			const userMsg: ChatMessage = {
				id: randomUUID(),
				role: "user",
				name: this.userName,
				content: processedUserInput,
				swipes: [{ id: randomUUID(), content: processedUserInput, createdAt: now }],
				swipeId: 0,
				createdAt: now,
			};
			await this.store.chatStore.appendMessage(chatId, userMsg, now);
			session.messages.push(userMsg);
		}

		// 2. Seed [InitialVariables] if needed
		const allLorebooks = ctx.character.characterBook ? [ctx.character.characterBook, ...ctx.lorebooks] : ctx.lorebooks;
		const seeded = seedInitialVariables(
			{ lorebooks: allLorebooks, promptBlocks: ctx.preset?.promptBlocks },
			ctx.variables,
		);
		if (seeded.changed) {
			await this.store.chatStore.patchVariables(chatId, ctx.variables.chat, "chat");
		}

		// 3. Evaluate CBS macros on Tier 0 character fields in deterministicMode
		const cbsWarnings: string[] = [];
		const evalTier0Field = (label: string, text: string): string => {
			if (!text?.includes("{{")) return text;
			const res = evaluateCbs(text, {
				char: ctx.character.name,
				user: this.userName,
				description: ctx.character.description,
				personality: ctx.character.personality,
				scenario: ctx.character.scenario,
				variables: toCbsVariables(ctx.variables.chat),
				deterministicMode: true,
			});
			if (!res.isCacheSafe && res.usedVolatileMacros.length > 0) {
				cbsWarnings.push(
					`Tier 0 CBS warning (${label}): stabilized volatile macro(s): ${res.usedVolatileMacros.join(", ")}`,
				);
			}
			return res.text;
		};

		const cbsCharacter: CharacterCard = {
			...ctx.character,
			systemPrompt: evalTier0Field("systemPrompt", ctx.character.systemPrompt),
			description: evalTier0Field("description", ctx.character.description),
			personality: evalTier0Field("personality", ctx.character.personality),
			scenario: evalTier0Field("scenario", ctx.character.scenario),
			mesExample: evalTier0Field("mesExample", ctx.character.mesExample),
		};

		// History up to before the current user turn (so current user turn sits in Tier 2)
		const historyForCompile =
			processedUserInput && session.messages.length > 0 ? session.messages.slice(0, -1) : session.messages;

		const chatState = this.getChatState(chatId);
		const visibleHistoryCount = historyForCompile.filter((m) => !m.isHidden).length;
		if (visibleHistoryCount < chatState.checkpointIndex) {
			chatState.checkpointIndex = 0;
		}

		const persistedDynamicInjections: DynamicInjection[] = chatState.dynamicInjections
			.filter((inj) => inj.content.trim().length > 0)
			.map((inj) => ({
				role: inj.role,
				content: inj.content,
				source: `tavern-helper.inject.${inj.id}`,
			}));

		// 4. Compile 3-Tier Prompt via PromptTemplatePlugin
		const templatePlugin = new PromptTemplatePlugin({
			userName: this.userName,
			getCharacter: () => cbsCharacter,
			getPreset: () => ctx.preset,
			getLorebooks: () => ctx.lorebooks,
		});

		const prevChatVarsJson = JSON.stringify(ctx.variables.chat);
		const compiled = await templatePlugin.compileWithTemplates({
			character: cbsCharacter,
			preset: ctx.preset,
			lorebooks: ctx.lorebooks,
			history: historyForCompile,
			userInput: processedUserInput || undefined,
			variables: ctx.variables,
			dynamicInjections: persistedDynamicInjections.length > 0 ? persistedDynamicInjections : undefined,
			postHistoryInstructions: ctx.preset?.postHistoryInstructions || cbsCharacter.postHistoryInstructions || undefined,
			options: {
				previousCheckpointIndex: chatState.checkpointIndex,
			},
		});

		chatState.checkpointIndex = compiled.tier1.checkpointIndex;
		if (JSON.stringify(ctx.variables.chat) !== prevChatVarsJson) {
			await this.store.chatStore.patchVariables(chatId, ctx.variables.chat, "chat");
		}

		// Apply editprocess regex scripts to Tier 2 blocks only (preserving Tier 0/1 immutability)
		if (ctx.regexScripts.length > 0) {
			for (const block of compiled.tier2.blocks) {
				block.content = applyRegexScripts(block.content, ctx.regexScripts, {
					stage: "editprocess",
					isPrompt: true,
					cbsContext: {
						char: cbsCharacter.name,
						user: this.userName,
						variables: toCbsVariables(ctx.variables.chat),
					},
				});
			}
		}

		compiled.warnings.push(...cbsWarnings);

		// 5. Run PromptCacheAnalyzer against previous turn
		const cacheReport = chatState.lastCompiled ? this.analyzer.compare(chatState.lastCompiled, compiled) : undefined;
		const combinedWarnings = cacheReport ? [...cacheReport.warnings] : [...compiled.warnings];

		yield {
			event: "meta",
			data: {
				provider: providerName,
				model,
				tier0Tokens: compiled.tier0.estimatedTokens,
				tier1Tokens: compiled.tier1.estimatedTokens,
				tier2Tokens: compiled.tier2.estimatedTokens,
				totalEstimatedTokens: compiled.totalEstimatedTokens,
				prefixHash: compiled.tier0.prefixHash,
				stablePrefixHash: compiled.stablePrefixHash,
				...(cacheReport
					? {
							tier0Preserved: cacheReport.tier0Preserved,
							tier1PrefixPreserved: cacheReport.tier1PrefixPreserved,
							expectedPrefixHitRatio: cacheReport.expectedPrefixHitRatio,
						}
					: {}),
				warnings: combinedWarnings,
			},
		};

		// 6. Stream from AIBridgeClient
		let provider: LLMProvider;
		try {
			provider = this.resolveProvider(providerName, settings);
		} catch (error) {
			yield { event: "error", data: { message: (error as Error).message } };
			return;
		}

		let rawContent = "";
		let rawReasoning = "";
		let finalUsage: UsageMetrics = {
			inputTokens: compiled.totalEstimatedTokens,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: compiled.totalEstimatedTokens,
			cacheHitRate: 0,
		};

		try {
			for await (const evt of provider.stream({
				compiledPrompt: compiled,
				model,
				temperature: ctx.preset?.temperature,
				topP: ctx.preset?.topP,
				topK: ctx.preset?.topK,
				maxTokens: ctx.preset?.maxTokens,
				stopSequences: ctx.preset?.stopSequences,
				signal: options.signal,
				cache: {
					enabled: providerName === "gemini" ? settings.geminiExplicitCache : true,
				},
			})) {
				if (evt.type === "reasoning_delta") {
					rawReasoning += evt.text;
					yield { event: "thinking", data: { text: evt.text } };
				} else if (evt.type === "text_delta") {
					rawContent += evt.text;
					yield { event: "token", data: { text: evt.text } };
				} else if (evt.type === "usage") {
					finalUsage = evt.usage;
					yield { event: "usage", data: evt.usage };
				} else if (evt.type === "done") {
					rawContent = evt.content || rawContent;
					rawReasoning = evt.reasoning ?? rawReasoning;
					finalUsage = evt.usage;
				} else if (evt.type === "error") {
					yield { event: "error", data: { message: evt.error.message } };
					return;
				}
			}
		} catch (error) {
			if (options.signal?.aborted) {
				yield { event: "error", data: { message: "Generation aborted" } };
				return;
			}
			yield { event: "error", data: { message: (error as Error).message } };
			return;
		}

		// 7. Apply editoutput regex scripts and persist assistant message
		const outputContent = applyRegexScripts(rawContent, ctx.regexScripts, {
			stage: "editoutput",
			cbsContext: {
				char: cbsCharacter.name,
				user: this.userName,
				variables: toCbsVariables(ctx.variables.chat),
			},
		});

		const now = Date.now();
		const swipeVariables =
			Object.keys(ctx.variables.message).length > 0 ? structuredClone(ctx.variables.message) : undefined;
		const assistantMsg: ChatMessage = {
			id: randomUUID(),
			role: "assistant",
			name: cbsCharacter.name,
			content: outputContent,
			...(rawReasoning ? { reasoning: rawReasoning } : {}),
			...(swipeVariables ? { variables: structuredClone(swipeVariables) } : {}),
			swipes: [
				{
					id: randomUUID(),
					content: outputContent,
					...(rawReasoning ? { reasoning: rawReasoning } : {}),
					...(swipeVariables ? { variables: structuredClone(swipeVariables) } : {}),
					createdAt: now,
				},
			],
			swipeId: 0,
			createdAt: now,
		};

		await this.store.chatStore.appendMessage(chatId, assistantMsg, now);

		// 8. Record cache diagnostics for this turn
		chatState.lastCompiled = compiled;
		const effectiveHitRate =
			finalUsage.cacheHitRate > 0 ? finalUsage.cacheHitRate : (cacheReport?.expectedPrefixHitRatio ?? 0);
		chatState.diagnostics.push({
			turn: chatState.diagnostics.length + 1,
			timestamp: now,
			provider: providerName,
			model,
			prefixHash: compiled.tier0.prefixHash,
			stablePrefixHash: compiled.stablePrefixHash,
			tier0Tokens: compiled.tier0.estimatedTokens,
			tier1Tokens: compiled.tier1.estimatedTokens,
			tier2Tokens: compiled.tier2.estimatedTokens,
			totalTokens: finalUsage.inputTokens || compiled.totalEstimatedTokens,
			cacheReadTokens: finalUsage.cacheReadTokens,
			cacheHitRate: effectiveHitRate,
			tier0Preserved: cacheReport?.tier0Preserved ?? true,
			tier1PrefixPreserved: cacheReport?.tier1PrefixPreserved ?? true,
			expectedPrefixHitRatio: cacheReport?.expectedPrefixHitRatio ?? 0,
			warnings: combinedWarnings,
		});

		// 9. Render message for UI (hooks + editdisplay + iframe extraction)
		const rendered = await this.renderMessageForDisplay(assistantMsg, {
			...ctx,
			character: cbsCharacter,
		});

		yield {
			event: "done",
			data: {
				message: rendered,
				iframeBlocks: rendered.iframeBlocks,
				usage: finalUsage,
				...(cacheReport ? { cacheReport } : {}),
			},
		};
	}
}
