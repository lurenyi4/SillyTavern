import { parseDecorators } from "../prompt-template/decorators.ts";
import type { TavernHelper } from "./tavern-helper.ts";

export interface IframeRpcRequest {
	__piStRpc: true;
	kind?: "request";
	id: string;
	method: string;
	args?: unknown[];
}

export interface IframeRpcResponse {
	__piStRpc: true;
	kind: "response";
	id: string;
	result?: unknown;
	error?: { message: string; code?: string };
}

export interface IframeRpcEventPush {
	__piStRpc: true;
	kind: "event";
	event: string;
	args: unknown[];
}

export type IframeRpcMessage = IframeRpcRequest | IframeRpcResponse | IframeRpcEventPush;

export interface PostMessageTarget {
	postMessage(message: unknown, targetOrigin?: string): void;
}

/**
 * Explicit default allowlist of `TavernHelper` methods callable from sandboxed iframes.
 * Any method not present in this set is rejected by `IframeRpcHost`.
 */
export const DEFAULT_ALLOWED_RPC_METHODS: readonly string[] = Object.freeze([
	// Chat messages
	"getChatMessages",
	"setChatMessages",
	"createChatMessages",
	"deleteChatMessages",
	"getLastMessageId",
	"formatAsTavernRegexedString",
	// Variables
	"getVariables",
	"replaceVariables",
	"insertOrAssignVariables",
	"deleteVariable",
	// Worldbook / Lorebook
	"getWorldbookNames",
	"getWorldbook",
	"createOrReplaceWorldbook",
	"getLorebookEntries",
	"setLorebookEntries",
	"createLorebookEntries",
	"deleteLorebookEntries",
	"getCharWorldbookNames",
	// Character & Preset
	"getCharacter",
	"getPreset",
	"getPresetNames",
	// Prompt injection
	"injectPrompts",
	"uninjectPrompts",
	"getInjectedPrompts",
	// Events
	"eventEmit",
	"__subscribeEvent",
	"__unsubscribeEvent",
	// Macros & Slash commands
	"substitudeMacros",
	"substituteMacros",
	"triggerSlash",
	// Generation
	"generate",
	"generateRaw",
]);

export interface IframeRpcHostOptions {
	/** Custom allowlist of callable methods. Defaults to `DEFAULT_ALLOWED_RPC_METHODS`. */
	allowedMethods?: Iterable<string>;
	/** Optional list of allowed `postMessage` origins (e.g. `["null"]` for sandboxed iframes). */
	allowedOrigins?: string[];
	/** Target origin passed to `target.postMessage(msg, targetOrigin)`. Default: `"*"`. */
	postMessageTargetOrigin?: string;
}

function isRpcRequest(data: unknown): data is IframeRpcRequest {
	if (typeof data !== "object" || data === null) return false;
	const obj = data as Record<string, unknown>;
	return (
		obj.__piStRpc === true &&
		typeof obj.id === "string" &&
		typeof obj.method === "string" &&
		(obj.kind === undefined || obj.kind === "request")
	);
}

/**
 * Host-side JSON-RPC router for sandboxed `<iframe sandbox="allow-scripts">` widgets.
 * Enforces an explicit method allowlist and bridges `TavernHelper` events to connected iframes.
 */
export class IframeRpcHost {
	private readonly helper: TavernHelper;
	private readonly allowedMethods: Set<string>;
	private readonly allowedOrigins?: Set<string>;
	private readonly targetOrigin: string;
	private readonly targets = new Map<string, PostMessageTarget>();
	private readonly targetSubscriptions = new Map<string, Map<string, () => void>>();

	constructor(helper: TavernHelper, options: IframeRpcHostOptions = {}) {
		this.helper = helper;
		this.allowedMethods = new Set(options.allowedMethods ?? DEFAULT_ALLOWED_RPC_METHODS);
		this.allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : undefined;
		this.targetOrigin = options.postMessageTargetOrigin ?? "*";
	}

	registerTarget(targetId: string, target: PostMessageTarget): () => void {
		this.targets.set(targetId, target);
		return () => this.unregisterTarget(targetId);
	}

	unregisterTarget(targetId: string): void {
		this.targets.delete(targetId);
		const subs = this.targetSubscriptions.get(targetId);
		if (subs) {
			for (const unsub of subs.values()) {
				unsub();
			}
			this.targetSubscriptions.delete(targetId);
		}
	}

	dispose(): void {
		for (const targetId of Array.from(this.targets.keys())) {
			this.unregisterTarget(targetId);
		}
	}

	/**
	 * Handles a single incoming `postMessage` payload from an iframe target.
	 * Returns the response object (in addition to posting it back to `sourceTarget`).
	 */
	async handleMessage(
		data: unknown,
		sourceTarget: PostMessageTarget,
		options?: { targetId?: string; origin?: string },
	): Promise<IframeRpcResponse | null> {
		if (!isRpcRequest(data)) {
			return null;
		}

		const sendResponse = (response: IframeRpcResponse): IframeRpcResponse => {
			sourceTarget.postMessage(response, this.targetOrigin);
			return response;
		};

		if (this.allowedOrigins && options?.origin !== undefined && !this.allowedOrigins.has(options.origin)) {
			return sendResponse({
				__piStRpc: true,
				kind: "response",
				id: data.id,
				error: { message: `Origin "${options.origin}" is not allowed`, code: "ORIGIN_DENIED" },
			});
		}

		if (!this.allowedMethods.has(data.method)) {
			return sendResponse({
				__piStRpc: true,
				kind: "response",
				id: data.id,
				error: { message: `RPC method "${data.method}" is not allowed`, code: "METHOD_NOT_ALLOWED" },
			});
		}

		const args = Array.isArray(data.args) ? data.args : [];

		try {
			if (data.method === "__subscribeEvent") {
				const eventName = String(args[0] ?? "");
				const targetId = options?.targetId ?? this.findOrAssignTargetId(sourceTarget);
				this.subscribeTargetToEvent(targetId, sourceTarget, eventName);
				return sendResponse({ __piStRpc: true, kind: "response", id: data.id, result: true });
			}

			if (data.method === "__unsubscribeEvent") {
				const eventName = String(args[0] ?? "");
				const targetId = options?.targetId ?? this.findOrAssignTargetId(sourceTarget);
				this.unsubscribeTargetFromEvent(targetId, eventName);
				return sendResponse({ __piStRpc: true, kind: "response", id: data.id, result: true });
			}

			const fn = (this.helper as unknown as Record<string, unknown>)[data.method];
			if (typeof fn !== "function") {
				return sendResponse({
					__piStRpc: true,
					kind: "response",
					id: data.id,
					error: { message: `RPC method "${data.method}" is not implemented`, code: "METHOD_NOT_FOUND" },
				});
			}

			const result = await (fn as (...callArgs: unknown[]) => unknown).apply(this.helper, args);
			return sendResponse({
				__piStRpc: true,
				kind: "response",
				id: data.id,
				result,
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return sendResponse({
				__piStRpc: true,
				kind: "response",
				id: data.id,
				error: { message, code: "EXECUTION_ERROR" },
			});
		}
	}

	private findOrAssignTargetId(target: PostMessageTarget): string {
		for (const [id, existing] of this.targets.entries()) {
			if (existing === target) return id;
		}
		const generated = `iframe-${this.targets.size + 1}`;
		this.targets.set(generated, target);
		return generated;
	}

	private subscribeTargetToEvent(targetId: string, target: PostMessageTarget, eventName: string): void {
		if (!eventName) return;
		let subs = this.targetSubscriptions.get(targetId);
		if (!subs) {
			subs = new Map();
			this.targetSubscriptions.set(targetId, subs);
		}
		if (subs.has(eventName)) return;

		const unsub = this.helper.eventOn(eventName, (...eventArgs: unknown[]) => {
			const push: IframeRpcEventPush = {
				__piStRpc: true,
				kind: "event",
				event: eventName,
				args: eventArgs,
			};
			target.postMessage(push, this.targetOrigin);
		});
		subs.set(eventName, unsub);
	}

	private unsubscribeTargetFromEvent(targetId: string, eventName: string): void {
		const subs = this.targetSubscriptions.get(targetId);
		if (!subs) return;
		const unsub = subs.get(eventName);
		if (unsub) {
			unsub();
			subs.delete(eventName);
		}
	}
}

export interface IframeClientShimOptions {
	/** Timeout in ms for pending RPC requests inside the iframe. Default: 10000. */
	timeoutMs?: number;
	/** Target origin used for `window.parent.postMessage`. Default: `"*"`. */
	targetOrigin?: string;
}

/**
 * Generates a lightweight, zero-dependency inline JS shim to inject into sandboxed iframe HTML.
 * Exposes `window.TavernHelper` and global JS-Slash-Runner aliases backed by `window.parent.postMessage` Promises.
 */
export function generateIframeClientShim(options: IframeClientShimOptions = {}): string {
	const timeoutMs = options.timeoutMs ?? 10000;
	const targetOrigin = JSON.stringify(options.targetOrigin ?? "*");
	const rpcMethods = JSON.stringify(DEFAULT_ALLOWED_RPC_METHODS.filter((m) => !m.startsWith("__")));

	return `(function () {
	if (window.__piStShimInstalled) return;
	window.__piStShimInstalled = true;
	var pending = new Map();
	var listeners = new Map();
	var reqCounter = 0;
	var TARGET_ORIGIN = ${targetOrigin};
	var TIMEOUT_MS = ${timeoutMs};

	function callRpc(method, args) {
		return new Promise(function (resolve, reject) {
			var id = "rpc-" + (++reqCounter) + "-" + Date.now();
			var timer = setTimeout(function () {
				pending.delete(id);
				reject(new Error("TavernHelper RPC timeout for " + method));
			}, TIMEOUT_MS);
			pending.set(id, { resolve: resolve, reject: reject, timer: timer });
			window.parent.postMessage({ __piStRpc: true, kind: "request", id: id, method: method, args: args || [] }, TARGET_ORIGIN);
		});
	}

	window.addEventListener("message", function (event) {
		var data = event && event.data;
		if (!data || data.__piStRpc !== true) return;
		if (data.kind === "response" && pending.has(data.id)) {
			var entry = pending.get(data.id);
			pending.delete(data.id);
			clearTimeout(entry.timer);
			if (data.error) {
				entry.reject(new Error(data.error.message || "RPC error"));
			} else {
				entry.resolve(data.result);
			}
			return;
		}
		if (data.kind === "event" && listeners.has(data.event)) {
			var list = listeners.get(data.event).slice();
			var eventArgs = Array.isArray(data.args) ? data.args : [];
			for (var i = 0; i < list.length; i++) {
				var item = list[i];
				if (item.once) {
					removeListener(data.event, item.fn);
				}
				try {
					item.fn.apply(null, eventArgs);
				} catch (_e) {}
			}
		}
	});

	function addListener(event, fn, once) {
		var list = listeners.get(event);
		if (!list) {
			list = [];
			listeners.set(event, list);
			callRpc("__subscribeEvent", [event]).catch(function () {});
		}
		list.push({ fn: fn, once: !!once });
		return function () { removeListener(event, fn); };
	}

	function removeListener(event, fn) {
		var list = listeners.get(event);
		if (!list) return;
		var next = list.filter(function (item) { return item.fn !== fn; });
		if (next.length === 0) {
			listeners.delete(event);
			callRpc("__unsubscribeEvent", [event]).catch(function () {});
		} else {
			listeners.set(event, next);
		}
	}

	var helper = {
		eventOn: function (event, fn) { return addListener(event, fn, false); },
		eventOnce: function (event, fn) { return addListener(event, fn, true); },
		eventRemoveListener: function (event, fn) { removeListener(event, fn); },
		eventClearEvent: function (event) {
			listeners.delete(event);
			callRpc("__unsubscribeEvent", [event]).catch(function () {});
		},
		eventClearAll: function () {
			var keys = Array.from(listeners.keys());
			listeners.clear();
			for (var i = 0; i < keys.length; i++) {
				callRpc("__unsubscribeEvent", [keys[i]]).catch(function () {});
			}
		}
	};

	var methods = ${rpcMethods};
	for (var i = 0; i < methods.length; i++) {
		(function (methodName) {
			helper[methodName] = function () {
				return callRpc(methodName, Array.prototype.slice.call(arguments));
			};
		})(methods[i]);
	}

	window.TavernHelper = helper;
	var globalAliases = [
		"getVariables", "replaceVariables", "insertOrAssignVariables", "deleteVariable",
		"eventOn", "eventOnce", "eventEmit", "eventRemoveListener", "eventClearEvent", "eventClearAll",
		"triggerSlash", "substitudeMacros", "substituteMacros",
		"getChatMessages", "setChatMessages", "createChatMessages", "deleteChatMessages", "getLastMessageId",
		"injectPrompts", "uninjectPrompts",
		"getWorldbookNames", "getWorldbook", "getLorebookEntries", "getCharacter", "getPreset",
		"generate", "generateRaw"
	];
	for (var j = 0; j < globalAliases.length; j++) {
		var alias = globalAliases[j];
		if (typeof helper[alias] === "function") {
			window[alias] = helper[alias];
		}
	}
})();`;
}

/**
 * Wraps an HTML document/fragment with the inline `TavernHelper` client shim `<script>`
 * so it can be safely rendered inside `<iframe sandbox="allow-scripts" srcdoc="...">`.
 */
export function wrapIframeHtml(html: string, options: IframeClientShimOptions = {}): string {
	const scriptTag = `<script>${generateIframeClientShim(options)}</script>`;
	if (/<head[^>]*>/i.test(html)) {
		return html.replace(/<head([^>]*)>/i, `<head$1>\n${scriptTag}`);
	}
	if (/<html[^>]*>/i.test(html)) {
		return html.replace(/<html([^>]*)>/i, `<html$1><head>${scriptTag}</head>`);
	}
	return `<!DOCTYPE html><html><head><meta charset="utf-8">${scriptTag}</head><body>${html}</body></html>`;
}

export interface ExtractedIframeBlock {
	id: string;
	source: "fenced_html" | "raw_html" | "decorator_iframe";
	html: string;
	iframeOptions?: string;
}

export interface ExtractIframeBlocksResult {
	blocks: ExtractedIframeBlock[];
	textWithPlaceholders: string;
}

const FENCED_HTML_RE = /```(?:html|htm)\s*\r?\n([\s\S]*?)```/gi;
const RAW_HTML_DOC_RE = /(?:<!DOCTYPE\s+html[^>]*>\s*)?<html\b[^>]*>[\s\S]*?<\/html>/gi;
const INTERACTIVE_HTML_HINT_RE = /<(?:!doctype|html|head|body|script|style|canvas|svg|iframe)\b/i;

/**
 * Detects JS-Slash-Runner `<html>...</html>`, fenced `` ```html ... ``` ``, and `@@iframe`
 * frontend blocks in assistant messages so the web UI can render them in isolated iframes.
 */
export function extractIframeBlocks(content: string): ExtractIframeBlocksResult {
	const blocks: ExtractedIframeBlock[] = [];
	let counter = 0;

	// 1. Check if entire block is marked with @@iframe decorator
	const dec = parseDecorators(content);
	if (dec.iframe) {
		counter++;
		const id = `iframe-block-${counter}`;
		blocks.push({
			id,
			source: "decorator_iframe",
			html: dec.cleanContent.trim(),
			...(dec.iframeOptions ? { iframeOptions: dec.iframeOptions } : {}),
		});
		return {
			blocks,
			textWithPlaceholders: `<!--PI_ST_IFRAME:${id}-->`,
		};
	}

	// 2. Extract fenced ```html ... ``` blocks containing interactive/document HTML
	let working = content.replace(FENCED_HTML_RE, (fullMatch, inner: string) => {
		const trimmed = inner.trim();
		if (!INTERACTIVE_HTML_HINT_RE.test(trimmed)) {
			return fullMatch;
		}
		counter++;
		const id = `iframe-block-${counter}`;
		blocks.push({
			id,
			source: "fenced_html",
			html: trimmed,
		});
		return `<!--PI_ST_IFRAME:${id}-->`;
	});

	// 3. Extract raw <!DOCTYPE html>...</html> or <html>...</html> blocks
	working = working.replace(RAW_HTML_DOC_RE, (fullMatch) => {
		counter++;
		const id = `iframe-block-${counter}`;
		blocks.push({
			id,
			source: "raw_html",
			html: fullMatch.trim(),
		});
		return `<!--PI_ST_IFRAME:${id}-->`;
	});

	return {
		blocks,
		textWithPlaceholders: working,
	};
}
