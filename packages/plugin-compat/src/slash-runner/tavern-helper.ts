import type {
	CharacterCard,
	ChatMessage,
	CoreEventName,
	LorebookEntry,
	MessageRole,
	Preset,
	RegexPlacement,
	VariableMap,
	VariableScope,
} from "@pi-sillytavern/core";
import { applyRegexScripts, type CbsContext, evaluateCbs } from "@pi-sillytavern/risu-compat";
import { cloneDeep, merge, unset } from "../prompt-template/lodash-lite.ts";
import type { GenerateConfig, GenerateRawConfig, SlashRunnerPromptInjection, TavernRuntimeHost } from "./runtime.ts";

/**
 * Standard JS-Slash-Runner / SillyTavern event constants.
 */
export const tavern_events = Object.freeze({
	MESSAGE_RECEIVED: "message_received",
	MESSAGE_SENT: "message_sent",
	MESSAGE_EDITED: "message_edited",
	MESSAGE_DELETED: "message_deleted",
	MESSAGE_SWIPED: "message_swiped",
	MESSAGE_UPDATED: "message_updated",
	CHAT_CHANGED: "chat_id_changed",
	GENERATION_STARTED: "generation_started",
	GENERATION_ENDED: "generation_ended",
	GENERATION_STOPPED: "generation_stopped",
	GENERATION_AFTER_COMMANDS: "generation_after_commands",
	WORLDINFO_UPDATED: "worldinfo_updated",
	CHARACTER_EDITED: "character_edited",
	VARIABLES_UPDATED: "variables_updated",
});

export type TavernEventName = (typeof tavern_events)[keyof typeof tavern_events] | (string & {});

const TAVERN_TO_CORE_EVENT: Partial<Record<string, CoreEventName>> = {
	[tavern_events.MESSAGE_RECEIVED]: "MESSAGE_RECEIVED",
	[tavern_events.GENERATION_STARTED]: "GENERATION_STARTED",
	[tavern_events.GENERATION_ENDED]: "GENERATION_ENDED",
	[tavern_events.VARIABLES_UPDATED]: "VARIABLES_UPDATED",
};

export interface TavernChatMessage {
	message_id: number;
	name: string;
	role: MessageRole;
	is_hidden: boolean;
	message: string;
	data: VariableMap;
	extra: Record<string, unknown>;
	swipe_id?: number;
	swipes?: string[];
	swipes_data?: VariableMap[];
}

export interface GetChatMessagesOptions {
	role?: "all" | MessageRole;
	hide_state?: "all" | "hidden" | "unhidden";
	include_swipes?: boolean;
}

export interface SetChatMessageInput {
	message_id: number;
	message?: string;
	name?: string;
	role?: MessageRole;
	is_hidden?: boolean;
	data?: VariableMap;
	extra?: Record<string, unknown>;
	swipe_id?: number;
	swipes?: string[];
}

export interface CreateChatMessageInput {
	role: MessageRole;
	message: string;
	name?: string;
	is_hidden?: boolean;
	data?: VariableMap;
	extra?: Record<string, unknown>;
}

export interface CreateChatMessagesOptions {
	insert_at?: number | "end";
	refresh?: "none" | "affected" | "all";
}

export interface VariableOption {
	type?: VariableScope;
	message_id?: number | "latest";
}

export interface InjectPromptInput {
	id: string;
	position?: "in_chat" | "none" | "before_prompt" | "after_prompt" | string;
	depth?: number;
	role?: MessageRole;
	content: string;
	should_scan?: boolean;
	tier?: 0 | 1 | 2;
}

export interface FormatRegexOptions {
	is_markdown?: boolean;
	is_prompt?: boolean;
	is_edit?: boolean;
	depth?: number;
}

type EventListenerFn = (...args: unknown[]) => void | Promise<void>;

interface RegisteredEventEntry {
	listener: EventListenerFn;
	once: boolean;
	coreUnsubscribe?: () => void;
}

function toStringRecord(map: VariableMap): Record<string, string | number | boolean> {
	const out: Record<string, string | number | boolean> = {};
	for (const [k, v] of Object.entries(map)) {
		if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
			out[k] = v;
		} else if (v !== null && v !== undefined) {
			out[k] = JSON.stringify(v);
		}
	}
	return out;
}

function normalizeMessageIndex(index: number, length: number): number {
	return index < 0 ? length + index : index;
}

/**
 * Splits a slash command string on unquoted top-level `|` pipe operators.
 */
function splitPipes(input: string): string[] {
	const segments: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (ch === "\\" && (inSingle || inDouble) && i + 1 < input.length) {
			current += ch + input[++i];
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			current += ch;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			current += ch;
			continue;
		}
		if (ch === "|" && !inSingle && !inDouble) {
			segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) {
		segments.push(current.trim());
	}
	return segments;
}

function parseSlashCommandArgs(
	rawArgs: string,
	allowedNamedKeys?: ReadonlySet<string>,
): { named: Record<string, string>; positional: string } {
	const named: Record<string, string> = {};
	let i = 0;
	const str = rawArgs.trim();

	while (i < str.length) {
		while (i < str.length && /\s/.test(str[i])) i++;
		if (i >= str.length) break;

		const start = i;
		const match = /^([a-zA-Z_][a-zA-Z0-9_-]*)=/.exec(str.slice(i));
		if (!match || (allowedNamedKeys && !allowedNamedKeys.has(match[1]))) {
			let positional = str.slice(start).trim();
			if (
				positional.length >= 2 &&
				((positional.startsWith('"') && positional.endsWith('"')) ||
					(positional.startsWith("'") && positional.endsWith("'")))
			) {
				positional = positional.slice(1, -1);
			}
			return { named, positional };
		}

		const key = match[1];
		i += match[0].length;
		let value = "";
		if (str[i] === '"' || str[i] === "'") {
			const quote = str[i++];
			while (i < str.length && str[i] !== quote) {
				if (str[i] === "\\" && i + 1 < str.length) i++;
				value += str[i++];
			}
			if (str[i] === quote) i++;
		} else {
			while (i < str.length && !/\s/.test(str[i])) {
				value += str[i++];
			}
		}
		named[key] = value;
	}

	return { named, positional: "" };
}

/**
 * Full `N0VI028/JS-Slash-Runner` `TavernHelper` runtime API backed by `TavernRuntimeHost`.
 */
export class TavernHelper {
	private readonly host: TavernRuntimeHost;
	private readonly eventListeners = new Map<string, RegisteredEventEntry[]>();
	private readonly detachBeforePromptBuild: () => void;
	private messageIdCounter = 0;

	constructor(host: TavernRuntimeHost) {
		this.host = host;
		// Bridge active Tier 2 prompt injections into @pi-sillytavern/core's BEFORE_PROMPT_BUILD event
		this.detachBeforePromptBuild = this.host.eventBus.on("BEFORE_PROMPT_BUILD", (payload) => {
			for (const inj of this.host.getPromptInjections()) {
				if (inj.position === "none" || !inj.content.trim()) continue;
				payload.dynamicInjections.push({
					role: inj.role,
					content: inj.content,
					source: `tavern-helper.inject.${inj.id}`,
				});
			}
		});
	}

	/** Cleans up all listeners registered by this TavernHelper instance. */
	dispose(): void {
		this.detachBeforePromptBuild();
		this.eventClearAll();
	}

	// ==================== CHAT MESSAGES ====================

	getLastMessageId(): number {
		const messages = this.host.getSession().messages;
		return messages.length - 1;
	}

	getChatMessages(range?: number | string, options: GetChatMessagesOptions = {}): TavernChatMessage[] {
		const messages = this.host.getSession().messages;
		if (messages.length === 0) return [];

		let startIdx = 0;
		let endIdx = messages.length - 1;

		if (range !== undefined && range !== null && range !== "") {
			const expanded = typeof range === "string" ? this.substitudeMacros(range).trim() : String(range);
			const rangeMatch = /^(-?\d+)\s*-\s*(-?\d+)$/.exec(expanded);
			if (rangeMatch) {
				startIdx = normalizeMessageIndex(Number.parseInt(rangeMatch[1], 10), messages.length);
				endIdx = normalizeMessageIndex(Number.parseInt(rangeMatch[2], 10), messages.length);
			} else {
				const single = Number.parseInt(expanded, 10);
				if (Number.isFinite(single)) {
					startIdx = normalizeMessageIndex(single, messages.length);
					endIdx = startIdx;
				}
			}
		}

		startIdx = Math.max(0, Math.min(startIdx, messages.length - 1));
		endIdx = Math.max(0, Math.min(endIdx, messages.length - 1));
		if (startIdx > endIdx) return [];

		const roleFilter = options.role ?? "all";
		const hideFilter = options.hide_state ?? "all";
		const includeSwipes = options.include_swipes ?? false;

		const results: TavernChatMessage[] = [];
		for (let i = startIdx; i <= endIdx; i++) {
			const msg = messages[i];
			if (roleFilter !== "all" && msg.role !== roleFilter) continue;
			const isHidden = Boolean(msg.isHidden);
			if (hideFilter === "hidden" && !isHidden) continue;
			if (hideFilter === "unhidden" && isHidden) continue;

			const activeSwipe =
				msg.swipes.length > 0 && msg.swipeId >= 0 && msg.swipeId < msg.swipes.length
					? msg.swipes[msg.swipeId]
					: undefined;

			const item: TavernChatMessage = {
				message_id: i,
				name: msg.name ?? (msg.role === "user" ? this.host.userName : (this.host.getActiveCharacter()?.name ?? "")),
				role: msg.role,
				is_hidden: isHidden,
				message: activeSwipe ? activeSwipe.content : msg.content,
				data: cloneDeep(msg.variables ?? {}),
				extra: cloneDeep(msg.metadata ?? {}),
			};

			if (includeSwipes) {
				item.swipe_id = msg.swipeId;
				item.swipes = msg.swipes.length > 0 ? msg.swipes.map((s) => s.content) : [msg.content];
				item.swipes_data = msg.swipes.length > 0 ? msg.swipes.map((s) => cloneDeep(s.variables ?? {})) : [item.data];
			}

			results.push(item);
		}
		return results;
	}

	async setChatMessages(messages: SetChatMessageInput[], _options?: { refresh?: string }): Promise<void> {
		const session = this.host.getSession();
		for (const patch of messages) {
			const idx = normalizeMessageIndex(patch.message_id, session.messages.length);
			if (idx < 0 || idx >= session.messages.length) continue;
			const target = session.messages[idx];

			if (patch.message !== undefined) {
				target.content = patch.message;
				if (target.swipes.length > 0 && target.swipeId >= 0 && target.swipeId < target.swipes.length) {
					target.swipes[target.swipeId] = { ...target.swipes[target.swipeId], content: patch.message };
				}
			}
			if (patch.name !== undefined) target.name = patch.name;
			if (patch.role !== undefined) target.role = patch.role;
			if (patch.is_hidden !== undefined) target.isHidden = patch.is_hidden;
			if (patch.data !== undefined) target.variables = cloneDeep(patch.data);
			if (patch.extra !== undefined) target.metadata = cloneDeep(patch.extra);
			if (patch.swipe_id !== undefined) target.swipeId = patch.swipe_id;
			if (patch.swipes !== undefined) {
				const now = Date.now();
				target.swipes = patch.swipes.map((content, sIdx) => ({
					id: target.swipes[sIdx]?.id ?? `${target.id}-swipe-${sIdx}`,
					content,
					createdAt: target.swipes[sIdx]?.createdAt ?? now,
				}));
			}
			target.updatedAt = Date.now();
			await this.eventEmit(tavern_events.MESSAGE_EDITED, idx);
		}
		session.updatedAt = Date.now();
	}

	async createChatMessages(
		messages: CreateChatMessageInput[],
		options: CreateChatMessagesOptions = {},
	): Promise<TavernChatMessage[]> {
		const session = this.host.getSession();
		const created: TavernChatMessage[] = [];
		let insertIndex =
			typeof options.insert_at === "number"
				? Math.max(0, Math.min(options.insert_at, session.messages.length))
				: session.messages.length;

		for (const input of messages) {
			const now = Date.now();
			this.messageIdCounter++;
			const id = `msg-${now}-${this.messageIdCounter}`;
			const defaultName =
				input.name ?? (input.role === "user" ? this.host.userName : (this.host.getActiveCharacter()?.name ?? ""));
			const chatMsg: ChatMessage = {
				id,
				role: input.role,
				name: defaultName,
				content: input.message,
				swipes: [{ id: `${id}-swipe-0`, content: input.message, createdAt: now }],
				swipeId: 0,
				createdAt: now,
				...(input.data ? { variables: cloneDeep(input.data) } : {}),
				...(input.extra ? { metadata: cloneDeep(input.extra) } : {}),
				...(input.is_hidden !== undefined ? { isHidden: input.is_hidden } : {}),
			};

			session.messages.splice(insertIndex, 0, chatMsg);
			const assignedIndex = insertIndex;
			insertIndex++;

			created.push({
				message_id: assignedIndex,
				name: defaultName,
				role: chatMsg.role,
				is_hidden: Boolean(chatMsg.isHidden),
				message: chatMsg.content,
				data: cloneDeep(chatMsg.variables ?? {}),
				extra: cloneDeep(chatMsg.metadata ?? {}),
			});

			if (chatMsg.role === "user") {
				await this.eventEmit(tavern_events.MESSAGE_SENT, assignedIndex);
			} else {
				await this.eventEmit(tavern_events.MESSAGE_RECEIVED, assignedIndex);
			}
		}

		session.updatedAt = Date.now();
		return created;
	}

	async deleteChatMessages(messageIds: number[]): Promise<void> {
		const session = this.host.getSession();
		const normalized = Array.from(
			new Set(
				messageIds
					.map((id) => normalizeMessageIndex(id, session.messages.length))
					.filter((id) => id >= 0 && id < session.messages.length),
			),
		).sort((a, b) => b - a);

		for (const idx of normalized) {
			session.messages.splice(idx, 1);
			await this.eventEmit(tavern_events.MESSAGE_DELETED, idx);
		}
		session.updatedAt = Date.now();
	}

	formatAsTavernRegexedString(
		text: string,
		placement: RegexPlacement | number,
		options: FormatRegexOptions = {},
	): string {
		const placementMap: Record<number, RegexPlacement> = {
			1: "user_input",
			2: "ai_output",
			3: "slash_command",
			5: "world_info",
			6: "prompt",
		};
		const resolvedPlacement: RegexPlacement =
			typeof placement === "number" ? (placementMap[placement] ?? "ai_output") : placement;

		return applyRegexScripts(text, this.host.getRegexScripts(), {
			placement: resolvedPlacement,
			isMarkdown: options.is_markdown,
			isPrompt: options.is_prompt,
			isEdit: options.is_edit,
			depth: options.depth,
			cbsContext: this.buildCbsContext(),
		});
	}

	// ==================== VARIABLES ====================

	private resolveVariableBag(option: VariableOption = {}): {
		scope: VariableScope;
		bag: VariableMap;
		setBag: (next: VariableMap) => void;
	} {
		const scope: VariableScope = option.type ?? "chat";
		if (scope === "message") {
			const messages = this.host.getSession().messages;
			const targetIdx =
				option.message_id === undefined || option.message_id === "latest"
					? messages.length - 1
					: normalizeMessageIndex(option.message_id, messages.length);
			if (targetIdx >= 0 && targetIdx < messages.length) {
				const msg = messages[targetIdx];
				if (!msg.variables) msg.variables = {};
				return {
					scope: "message",
					bag: msg.variables,
					setBag: (next) => {
						msg.variables = next;
					},
				};
			}
			const fallback = this.host.getVariables().message;
			return {
				scope: "message",
				bag: fallback,
				setBag: (next) => {
					this.host.getVariables().message = next;
				},
			};
		}

		const vars = this.host.getVariables();
		return {
			scope,
			bag: vars[scope],
			setBag: (next) => {
				vars[scope] = next;
				if (scope === "chat") {
					this.host.getSession().variables = next;
				}
			},
		};
	}

	getVariables(option: VariableOption = {}): VariableMap {
		const { bag } = this.resolveVariableBag(option);
		return cloneDeep(bag);
	}

	replaceVariables(vars: VariableMap, option: VariableOption = {}): VariableMap {
		const { scope, setBag } = this.resolveVariableBag(option);
		const cloned = cloneDeep(vars);
		setBag(cloned);
		void this.host.eventBus.emit("VARIABLES_UPDATED", {
			sessionId: this.host.getSession().id,
			scope,
			patch: cloned,
			variables: this.host.getVariables(),
		});
		return cloneDeep(cloned);
	}

	insertOrAssignVariables(vars: VariableMap, option: VariableOption = {}): VariableMap {
		const { scope, bag } = this.resolveVariableBag(option);
		merge(bag, vars);
		void this.host.eventBus.emit("VARIABLES_UPDATED", {
			sessionId: this.host.getSession().id,
			scope,
			patch: cloneDeep(vars),
			variables: this.host.getVariables(),
		});
		return cloneDeep(bag);
	}

	updateVariablesWith(
		updater: ((variables: VariableMap) => VariableMap | undefined) | ((variables: VariableMap) => void),
		option: VariableOption = {},
	): VariableMap {
		const { scope, bag, setBag } = this.resolveVariableBag(option);
		const working = cloneDeep(bag);
		const returned = updater(working);
		const next = returned !== undefined ? cloneDeep(returned) : working;
		setBag(next);
		void this.host.eventBus.emit("VARIABLES_UPDATED", {
			sessionId: this.host.getSession().id,
			scope,
			patch: next,
			variables: this.host.getVariables(),
		});
		return cloneDeep(next);
	}

	deleteVariable(path: string, option: VariableOption = {}): { variables: VariableMap; delete_occurred: boolean } {
		const { scope, bag } = this.resolveVariableBag(option);
		const deleted = unset(bag, path);
		if (deleted) {
			void this.host.eventBus.emit("VARIABLES_UPDATED", {
				sessionId: this.host.getSession().id,
				scope,
				patch: {},
				variables: this.host.getVariables(),
			});
		}
		return {
			variables: cloneDeep(bag),
			delete_occurred: deleted,
		};
	}

	// ==================== WORLDBOOK / LOREBOOK ====================

	getWorldbookNames(): string[] {
		return this.host.getLorebooks().map((book) => book.name);
	}

	getWorldbook(name: string): LorebookEntry[] {
		const book = this.host.getLorebook(name);
		return book ? cloneDeep(book.entries) : [];
	}

	createOrReplaceWorldbook(name: string, entries: LorebookEntry[]): LorebookEntry[] {
		const existing = this.host.getLorebook(name);
		const cloned = cloneDeep(entries);
		this.host.setLorebook({
			id: existing?.id ?? `wb-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
			name,
			description: existing?.description,
			scanDepth: existing?.scanDepth,
			tokenBudget: existing?.tokenBudget,
			recursiveScanning: existing?.recursiveScanning,
			entries: cloned,
			extensions: existing?.extensions,
		});
		void this.eventEmit(tavern_events.WORLDINFO_UPDATED, name);
		return cloneDeep(cloned);
	}

	updateWorldbookWith(
		name: string,
		updater: ((entries: LorebookEntry[]) => LorebookEntry[] | undefined) | ((entries: LorebookEntry[]) => void),
	): LorebookEntry[] {
		const current = this.getWorldbook(name);
		const returned = updater(current);
		const next = returned !== undefined ? returned : current;
		return this.createOrReplaceWorldbook(name, next);
	}

	getLorebookEntries(name: string): LorebookEntry[] {
		return this.getWorldbook(name);
	}

	setLorebookEntries(name: string, entries: Array<Partial<LorebookEntry> & { uid: string }>): LorebookEntry[] {
		return this.updateWorldbookWith(name, (current) => {
			for (const patch of entries) {
				const idx = current.findIndex((e) => e.uid === patch.uid);
				if (idx >= 0) {
					current[idx] = { ...current[idx], ...cloneDeep(patch) };
				}
			}
			return current;
		});
	}

	createLorebookEntries(name: string, entries: Array<Partial<LorebookEntry>>): LorebookEntry[] {
		const created: LorebookEntry[] = [];
		this.updateWorldbookWith(name, (current) => {
			let nextUidNum = current.length + 1;
			for (const raw of entries) {
				const entry: LorebookEntry = {
					uid: raw.uid ?? `entry-${nextUidNum++}`,
					keys: raw.keys ?? [],
					secondaryKeys: raw.secondaryKeys ?? [],
					comment: raw.comment ?? "",
					content: raw.content ?? "",
					constant: raw.constant ?? false,
					selective: raw.selective ?? false,
					selectiveLogic: raw.selectiveLogic,
					insertionOrder: raw.insertionOrder ?? 100,
					enabled: raw.enabled ?? true,
					position: raw.position,
					depth: raw.depth,
					role: raw.role,
					caseSensitive: raw.caseSensitive,
					matchWholeWords: raw.matchWholeWords,
					useRegex: raw.useRegex,
					probability: raw.probability,
					extensions: raw.extensions ? cloneDeep(raw.extensions) : undefined,
				};
				current.push(entry);
				created.push(cloneDeep(entry));
			}
			return current;
		});
		return created;
	}

	deleteLorebookEntries(name: string, uids: string[]): { worldbook: LorebookEntry[]; delete_occurred: boolean } {
		const uidSet = new Set(uids);
		let deleteOccurred = false;
		const worldbook = this.updateWorldbookWith(name, (current) => {
			const filtered = current.filter((e) => {
				if (uidSet.has(e.uid)) {
					deleteOccurred = true;
					return false;
				}
				return true;
			});
			return filtered;
		});
		return { worldbook, delete_occurred: deleteOccurred };
	}

	getCharWorldbookNames(target?: string): { primary: string | null; additional: string[] } {
		const char = this.host.getCharacter(target);
		const primary = char?.characterBook?.name ?? null;
		const extAdditional = (char?.extensions as Record<string, unknown> | undefined)?.worldbooks;
		const additional = Array.isArray(extAdditional) ? extAdditional.map(String) : [];
		return { primary, additional };
	}

	// ==================== CHARACTER & PRESET ====================

	getCharacter(name?: string): CharacterCard | undefined {
		const char = this.host.getCharacter(name);
		return char ? cloneDeep(char) : undefined;
	}

	getPreset(name?: string): Preset | undefined {
		const preset = this.host.getPreset(name);
		return preset ? cloneDeep(preset) : undefined;
	}

	getPresetNames(): string[] {
		return this.host.getPresetNames();
	}

	// ==================== PROMPT INJECTION (CACHE-AWARE) ====================

	injectPrompts(prompts: InjectPromptInput[]): SlashRunnerPromptInjection[] {
		const normalized: SlashRunnerPromptInjection[] = prompts.map((p) => ({
			id: p.id,
			position: p.position ?? "in_chat",
			depth: p.depth ?? 0,
			role: p.role ?? "system",
			content: p.content,
			should_scan: p.should_scan ?? false,
			// Default strictly to Tier 2 so Gemini/DeepSeek prefix caches remain warm
			tier: p.tier ?? 2,
		}));
		this.host.upsertPromptInjections(normalized);
		return normalized;
	}

	uninjectPrompts(ids: string[]): void {
		this.host.removePromptInjections(ids);
	}

	getInjectedPrompts(): SlashRunnerPromptInjection[] {
		return cloneDeep(this.host.getPromptInjections());
	}

	// ==================== EVENTS ====================

	eventOn(event: TavernEventName, listener: EventListenerFn): () => void {
		return this.addEventListener(event, listener, false);
	}

	eventOnce(event: TavernEventName, listener: EventListenerFn): () => void {
		return this.addEventListener(event, listener, true);
	}

	async eventEmit(event: TavernEventName, ...args: unknown[]): Promise<void> {
		const entries = this.eventListeners.get(event);
		if (entries && entries.length > 0) {
			const snapshot = [...entries];
			for (const entry of snapshot) {
				if (entry.once) {
					this.eventRemoveListener(event, entry.listener);
				}
				await entry.listener(...args);
			}
		}
	}

	eventRemoveListener(event: TavernEventName, listener: EventListenerFn): void {
		const entries = this.eventListeners.get(event);
		if (!entries) return;
		const remaining: RegisteredEventEntry[] = [];
		for (const entry of entries) {
			if (entry.listener === listener) {
				entry.coreUnsubscribe?.();
			} else {
				remaining.push(entry);
			}
		}
		if (remaining.length === 0) {
			this.eventListeners.delete(event);
		} else {
			this.eventListeners.set(event, remaining);
		}
	}

	eventClearEvent(event: TavernEventName): void {
		const entries = this.eventListeners.get(event);
		if (!entries) return;
		for (const entry of entries) {
			entry.coreUnsubscribe?.();
		}
		this.eventListeners.delete(event);
	}

	eventClearAll(): void {
		for (const entries of this.eventListeners.values()) {
			for (const entry of entries) {
				entry.coreUnsubscribe?.();
			}
		}
		this.eventListeners.clear();
	}

	private addEventListener(event: TavernEventName, listener: EventListenerFn, once: boolean): () => void {
		const list = this.eventListeners.get(event) ?? [];
		const coreEvent = TAVERN_TO_CORE_EVENT[event];
		let coreUnsubscribe: (() => void) | undefined;

		if (coreEvent) {
			const wrapper = async (payload: unknown) => {
				if (once) {
					this.eventRemoveListener(event, listener);
				}
				await listener(payload);
			};
			coreUnsubscribe = once
				? this.host.eventBus.once(coreEvent, wrapper as never)
				: this.host.eventBus.on(coreEvent, wrapper as never);
		}

		list.push({ listener, once, coreUnsubscribe });
		this.eventListeners.set(event, list);
		return () => this.eventRemoveListener(event, listener);
	}

	// ==================== MACROS & SLASH COMMANDS ====================

	private buildCbsContext(): CbsContext {
		const char = this.host.getActiveCharacter();
		const messages = this.host.getSession().messages;
		const lastMsg = messages.length > 0 ? messages[messages.length - 1] : undefined;
		const lastUser = [...messages].reverse().find((m) => m.role === "user");
		const lastChar = [...messages].reverse().find((m) => m.role === "assistant");
		const vars = this.host.getVariables();

		return {
			char: char?.name ?? "",
			user: this.host.userName,
			description: char?.description ?? "",
			personality: char?.personality ?? "",
			scenario: char?.scenario ?? "",
			lastMessage: lastMsg?.content ?? "",
			lastUserMessage: lastUser?.content ?? "",
			lastCharMessage: lastChar?.content ?? "",
			variables: toStringRecord(vars.chat),
			globalVariables: toStringRecord(vars.global),
		};
	}

	/**
	 * Exact JS-Slash-Runner method name (`substitudeMacros`).
	 */
	substitudeMacros(text: string): string {
		const preExpanded = String(text ?? "").replace(/\{\{\s*lastMessageId\s*\}\}/gi, String(this.getLastMessageId()));
		const result = evaluateCbs(preExpanded, this.buildCbsContext());
		return result.text;
	}

	/** Alias with corrected spelling. */
	substituteMacros(text: string): string {
		return this.substitudeMacros(text);
	}

	/**
	 * Executes STScript slash commands with pipe (`|`) chaining:
	 * `/echo`, `/setvar`, `/getvar`, `/addvar`, `/pass`, `/let`, `/var`, `/send`, `/inject`, `/flushinject`.
	 */
	async triggerSlash(command: string): Promise<string> {
		const segments = splitPipes(command);
		let pipeValue = "";
		const localVars: Record<string, string> = {};

		const expandMacrosWithPipe = (raw: string): string => {
			let text = raw.replace(/\{\{\s*pipe\s*\}\}/gi, pipeValue);
			text = text.replace(/\{\{\s*var::([^}]+)\s*\}\}/gi, (_m, k: string) => {
				const key = k.trim();
				return Object.hasOwn(localVars, key) ? localVars[key] : "";
			});
			return this.substitudeMacros(text);
		};

		for (const segment of segments) {
			const trimmed = segment.trim();
			if (!trimmed) continue;

			const cmdMatch = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
			if (!cmdMatch) {
				pipeValue = expandMacrosWithPipe(trimmed);
				continue;
			}

			const cmdName = cmdMatch[1].toLowerCase();
			const rawArgs = cmdMatch[2] ?? "";
			const allowedNamedMap: Record<string, ReadonlySet<string>> = {
				echo: new Set(["severity", "title", "timeout"]),
				pass: new Set(),
				setvar: new Set(["key", "scope", "index"]),
				getvar: new Set(["key", "scope", "index"]),
				addvar: new Set(["key", "scope"]),
				let: new Set(["key"]),
				var: new Set(["key"]),
				send: new Set(["role", "name"]),
				inject: new Set(["id", "role", "position", "depth", "scan"]),
				flushinject: new Set(["id"]),
			};
			const { named, positional } = parseSlashCommandArgs(rawArgs, allowedNamedMap[cmdName]);
			const expandedPositional = positional ? expandMacrosWithPipe(positional) : "";
			const effectiveValue = expandedPositional || pipeValue;

			switch (cmdName) {
				case "echo":
				case "pass": {
					pipeValue = effectiveValue;
					break;
				}
				case "setvar": {
					const key = named.key ? expandMacrosWithPipe(named.key) : "";
					if (key) {
						const scope = (named.scope as VariableScope | undefined) ?? "chat";
						this.insertOrAssignVariables({ [key]: effectiveValue }, { type: scope });
						pipeValue = effectiveValue;
					}
					break;
				}
				case "getvar": {
					const key = (named.key ? expandMacrosWithPipe(named.key) : expandedPositional).trim();
					const scope = (named.scope as VariableScope | undefined) ?? "chat";
					const vars = this.getVariables({ type: scope });
					const val = Object.hasOwn(vars, key) ? vars[key] : "";
					pipeValue = val === undefined || val === null ? "" : String(val);
					break;
				}
				case "addvar": {
					const key = named.key ? expandMacrosWithPipe(named.key) : "";
					if (key) {
						const scope = (named.scope as VariableScope | undefined) ?? "chat";
						const vars = this.getVariables({ type: scope });
						const current = vars[key];
						const currNum = Number(current ?? 0);
						const deltaNum = Number(effectiveValue);
						const nextVal =
							Number.isFinite(currNum) && Number.isFinite(deltaNum)
								? currNum + deltaNum
								: `${current ?? ""}${effectiveValue}`;
						this.insertOrAssignVariables({ [key]: nextVal }, { type: scope });
						pipeValue = String(nextVal);
					}
					break;
				}
				case "let":
				case "var": {
					const key = named.key ? expandMacrosWithPipe(named.key) : "";
					if (key) {
						if (expandedPositional || !Object.hasOwn(localVars, key)) {
							localVars[key] = effectiveValue;
						}
						pipeValue = localVars[key] ?? "";
					} else if (expandedPositional) {
						// `/let foo bar` or `/var foo`
						const parts = expandedPositional.split(/\s+/);
						const varKey = parts[0];
						if (parts.length > 1) {
							localVars[varKey] = parts.slice(1).join(" ");
						}
						pipeValue = localVars[varKey] ?? "";
					}
					break;
				}
				case "send": {
					const role = (named.role as MessageRole | undefined) ?? "user";
					const name = named.name ? expandMacrosWithPipe(named.name) : undefined;
					if (effectiveValue) {
						await this.createChatMessages([{ role, message: effectiveValue, name }]);
					}
					pipeValue = effectiveValue;
					break;
				}
				case "inject": {
					const id = named.id ? expandMacrosWithPipe(named.id) : `slash-inject-${Date.now()}`;
					const role = (named.role as MessageRole | undefined) ?? "system";
					const position = named.position ?? "in_chat";
					const depth = named.depth !== undefined ? Number.parseInt(named.depth, 10) : 0;
					this.injectPrompts([
						{
							id,
							role,
							position,
							depth: Number.isFinite(depth) ? depth : 0,
							content: effectiveValue,
							tier: 2,
						},
					]);
					pipeValue = effectiveValue;
					break;
				}
				case "flushinject": {
					const id = (named.id ? expandMacrosWithPipe(named.id) : expandedPositional).trim();
					if (id) {
						this.uninjectPrompts([id]);
					} else {
						this.uninjectPrompts(this.host.getPromptInjections().map((i) => i.id));
					}
					pipeValue = "";
					break;
				}
				default:
					throw new Error(`Unsupported slash command: /${cmdName}`);
			}
		}

		return pipeValue;
	}

	// ==================== GENERATION ====================

	async generate(config: GenerateConfig = {}): Promise<string> {
		if (!this.host.generate) {
			throw new Error("TavernRuntimeHost does not provide a generate callback");
		}
		await this.eventEmit(tavern_events.GENERATION_AFTER_COMMANDS, config);
		await this.eventEmit(tavern_events.GENERATION_STARTED, config);
		const output = await this.host.generate(config, "normal");
		await this.eventEmit(tavern_events.GENERATION_ENDED, output);
		return output;
	}

	async generateRaw(config: GenerateRawConfig = {}): Promise<string> {
		if (!this.host.generate) {
			throw new Error("TavernRuntimeHost does not provide a generate callback");
		}
		await this.eventEmit(tavern_events.GENERATION_STARTED, config);
		const output = await this.host.generate(config, "raw");
		await this.eventEmit(tavern_events.GENERATION_ENDED, output);
		return output;
	}
}
