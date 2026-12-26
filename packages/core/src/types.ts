/**
 * Minimalist domain models for pi-sillytavern.
 * Normalized internal representations supporting SillyTavern V2/V3 & RisuAI fields.
 */

export type MessageRole = "system" | "user" | "assistant";

export type VariableScope = "global" | "character" | "preset" | "chat" | "message";

export type VariableMap = Record<string, unknown>;

export interface ScopedVariables {
	global: VariableMap;
	character: VariableMap;
	preset: VariableMap;
	chat: VariableMap;
	message: VariableMap;
}

export interface CharacterAsset {
	type: string;
	uri: string;
	name: string;
	ext: string;
}

export interface CharacterCard {
	id: string;
	spec: "chara_card_v2" | "chara_card_v3";
	specVersion: string;
	name: string;
	nickname?: string;
	description: string;
	personality: string;
	scenario: string;
	firstMes: string;
	mesExample: string;
	creatorNotes: string;
	systemPrompt: string;
	postHistoryInstructions: string;
	alternateGreetings: string[];
	groupOnlyGreetings?: string[];
	tags: string[];
	creator: string;
	characterVersion: string;
	characterBook?: Lorebook;
	assets?: CharacterAsset[];
	creationDate?: number;
	modificationDate?: number;
	source?: string[];
	/** Vendor/RisuAI/SillyTavern extension bag preserved verbatim. */
	extensions: Record<string, unknown>;
}

export type PromptBlockTierHint = 0 | 2;

export interface PromptBlock {
	identifier: string;
	name: string;
	role: MessageRole;
	content: string;
	enabled: boolean;
	/**
	 * Cache-tier placement hint:
	 * - 0: Immutable static prefix (default for static preset blocks)
	 * - 2: Volatile tail suffix (for dynamic/post-history instructions)
	 */
	tier?: PromptBlockTierHint;
	injectionPosition?: number;
	injectionDepth?: number;
}

export interface Preset {
	id: string;
	name: string;
	temperature?: number;
	topP?: number;
	topK?: number;
	maxTokens?: number;
	presencePenalty?: number;
	frequencyPenalty?: number;
	stopSequences?: string[];
	systemPrompt?: string;
	postHistoryInstructions?: string;
	promptBlocks: PromptBlock[];
	providerSettings?: Record<string, unknown>;
}

export type LorebookSelectiveLogic = "AND_ANY" | "NOT_ALL" | "NOT_ANY" | "AND_ALL";

export type LorebookPosition = "before_char" | "after_char" | "before_an" | "after_an" | "at_depth";

export interface LorebookEntry {
	uid: string;
	keys: string[];
	secondaryKeys: string[];
	comment: string;
	content: string;
	/** When true, entry is always-on and placed in Tier 0 (immutable static prefix). */
	constant: boolean;
	selective: boolean;
	selectiveLogic?: LorebookSelectiveLogic;
	insertionOrder: number;
	enabled: boolean;
	position?: LorebookPosition;
	depth?: number;
	role?: MessageRole;
	caseSensitive?: boolean;
	matchWholeWords?: boolean;
	useRegex?: boolean;
	probability?: number;
	extensions?: Record<string, unknown>;
}

export interface Lorebook {
	id: string;
	name: string;
	description?: string;
	scanDepth?: number;
	tokenBudget?: number;
	recursiveScanning?: boolean;
	entries: LorebookEntry[];
	extensions?: Record<string, unknown>;
}

export interface ChatSwipe {
	id: string;
	content: string;
	reasoning?: string;
	createdAt: number;
	variables?: VariableMap;
	metadata?: Record<string, unknown>;
}

export interface ChatMessage {
	id: string;
	role: MessageRole;
	name?: string;
	content: string;
	/** Separate reasoning/thinking text (e.g. DeepSeek-R1 / Gemini Thinking), never injected into history prompt prefix. */
	reasoning?: string;
	swipes: ChatSwipe[];
	swipeId: number;
	createdAt: number;
	updatedAt?: number;
	variables?: VariableMap;
	metadata?: Record<string, unknown>;
	isHidden?: boolean;
}

export interface ChatSession {
	id: string;
	characterId: string;
	presetId?: string;
	title?: string;
	createdAt: number;
	updatedAt: number;
	messages: ChatMessage[];
	variables: VariableMap;
	metadata?: Record<string, unknown>;
}

export type RegexPlacement = "user_input" | "ai_output" | "slash_command" | "world_info" | "prompt";

export interface RegexScript {
	id: string;
	scriptName: string;
	findRegex: string;
	replaceString: string;
	trimStrings: string[];
	placement: RegexPlacement[];
	disabled: boolean;
	markdownOnly: boolean;
	promptOnly: boolean;
	runOnEdit: boolean;
	substituteRegex: number;
	minDepth?: number;
	maxDepth?: number;
}
