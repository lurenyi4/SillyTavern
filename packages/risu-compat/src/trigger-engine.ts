import { createHash } from "node:crypto";
import type {
	TriggerChatIndexCondition,
	TriggerCondition,
	TriggerConditionOperator,
	TriggerEffect,
	TriggerExistsCondition,
	TriggerScript,
	TriggerScriptType,
	TriggerVarCondition,
} from "@pi-sillytavern/core";
import { evaluateCbs } from "./cbs.ts";
import { type LuaAlertRecord, type LuaEditType, RisuLuaEngine, type TriggerRuntimeHost } from "./lua-engine.ts";

export type TriggerRunMode = "start" | "input" | "output" | "manual" | "display" | "request";

export interface TriggerPromptInjection {
	role: "system" | "user" | "assistant";
	content: string;
	/** Always routed to Tier 2 so Tier 0/1 prompt caches remain immutable. */
	tier: 2;
	source: string;
	requestedLocation?: string;
}

export interface TriggerRunOptions {
	/** Optional trigger comment/name filter for manual triggers. */
	triggerName?: string;
	/** Optional data payload passed to `onButtonClick(triggerId, data)` for manual triggers. */
	data?: string;
}

export interface TriggerRunResult {
	stopped: boolean;
	promptInjections: TriggerPromptInjection[];
	alerts: LuaAlertRecord[];
	logs: string[];
	commands: string[];
	warnings: string[];
}

export interface TriggerEngineOptions {
	/** Timeout in ms for each Lua invocation (default: 5000). */
	luaTimeoutMs?: number;
	/** Maximum nested `runtrigger` recursion depth (default: 8). */
	maxRecursionDepth?: number;
}

const VALID_TRIGGER_TYPES = new Set<TriggerScriptType>([
	"start",
	"manual",
	"after",
	"output",
	"input",
	"display",
	"request",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

/**
 * Normalizes raw RisuAI `triggerscript` / `triggers` / `.risum` `trigger` arrays into typed `TriggerScript[]`.
 */
export function normalizeTriggerScripts(raw: unknown): TriggerScript[] {
	if (!Array.isArray(raw)) return [];
	const out: TriggerScript[] = [];

	for (const item of raw) {
		const rec = asRecord(item);
		if (!rec) continue;

		const rawType = typeof rec.type === "string" ? rec.type.toLowerCase() : "start";
		const type: TriggerScriptType = VALID_TRIGGER_TYPES.has(rawType as TriggerScriptType)
			? (rawType as TriggerScriptType)
			: "start";

		const comment = typeof rec.comment === "string" ? rec.comment : "";
		const conditions: TriggerCondition[] = Array.isArray(rec.conditions)
			? rec.conditions.filter((c): c is TriggerCondition => typeof c === "object" && c !== null)
			: [];
		const effect: TriggerEffect[] = Array.isArray(rec.effect)
			? rec.effect.filter((e): e is TriggerEffect => typeof e === "object" && e !== null)
			: [];

		out.push({
			comment,
			type,
			conditions,
			effect,
			...(typeof rec.lowLevelAccess === "boolean" ? { lowLevelAccess: rec.lowLevelAccess } : {}),
		});
	}

	return out;
}

function isTruthyValue(value: string): boolean {
	const trimmed = value.trim().toLowerCase();
	return trimmed !== "" && trimmed !== "0" && trimmed !== "false" && trimmed !== "null" && trimmed !== "undefined";
}

function toFiniteNumber(value: string): number {
	const n = Number(value.trim());
	return Number.isFinite(n) ? n : 0;
}

function compareValues(left: string, right: string, operator: TriggerConditionOperator): boolean {
	switch (operator) {
		case "=":
			return left.trim() === right.trim();
		case "!=":
			return left.trim() !== right.trim();
		case ">":
			return toFiniteNumber(left) > toFiniteNumber(right);
		case "<":
			return toFiniteNumber(left) < toFiniteNumber(right);
		case ">=":
			return toFiniteNumber(left) >= toFiniteNumber(right);
		case "<=":
			return toFiniteNumber(left) <= toFiniteNumber(right);
		case "null": {
			const trimmed = left.trim().toLowerCase();
			return trimmed === "" || trimmed === "null" || trimmed === "undefined";
		}
		case "truthy":
			return isTruthyValue(left);
		default:
			return false;
	}
}

function evalTextWithCbs(text: string, host: TriggerRuntimeHost): string {
	if (!text.includes("{{")) return text;
	const extra = host.getCbsContext?.() ?? {};
	const res = evaluateCbs(text, {
		char: host.getName(),
		user: host.getPersonaName(),
		persona: host.getPersonaDescription(),
		description: host.getDescription(),
		...extra,
	});
	for (const [k, v] of Object.entries(res.variables)) {
		if (host.getChatVar(k) !== v) {
			host.setChatVar(k, v);
		}
	}
	return res.text;
}

function extractLuaCodeFromEffect(effect: TriggerEffect): string | null {
	if (effect.type === "triggerlua" || effect.type === "triggercode") {
		const code = (effect as { code?: unknown }).code;
		return typeof code === "string" && code.trim().length > 0 ? code : null;
	}
	if (effect.type === "v2Header") {
		const code = (effect as { code?: unknown }).code;
		return typeof code === "string" && code.trim().length > 0 ? code : null;
	}
	return null;
}

function scriptHasLuaEffect(script: TriggerScript): boolean {
	return script.effect.some((e) => extractLuaCodeFromEffect(e) !== null);
}

function modeMatchesV1Type(mode: TriggerRunMode, scriptType: TriggerScriptType): boolean {
	if (mode === "output" && scriptType === "after") return true;
	return scriptType === mode;
}

function modeToLuaLifecycle(mode: TriggerRunMode): "onStart" | "onInput" | "onOutput" | "onButtonClick" | null {
	switch (mode) {
		case "start":
			return "onStart";
		case "input":
			return "onInput";
		case "output":
			return "onOutput";
		case "manual":
			return "onButtonClick";
		default:
			return null;
	}
}

function hashScriptKey(index: number, code: string): string {
	const digest = createHash("sha256").update(code).digest("hex").slice(0, 16);
	return `${index}:${digest}`;
}

/**
 * Executes RisuAI Trigger V1 (structured conditions & effects) and Trigger V2 / Lua (`wasmoon`) scripts.
 * Enforces cache-first guarantees: all prompt injections are routed to Tier 2.
 */
export class TriggerEngine {
	private readonly luaTimeoutMs: number;
	private readonly maxRecursionDepth: number;
	private readonly luaEngines = new Map<string, RisuLuaEngine>();

	constructor(options: TriggerEngineOptions = {}) {
		this.luaTimeoutMs = options.luaTimeoutMs ?? 5000;
		this.maxRecursionDepth = options.maxRecursionDepth ?? 8;
	}

	/**
	 * Ensures all Lua trigger scripts in `scripts` are loaded into their sandboxed VMs
	 * (registering any `listenEdit` callbacks) without invoking lifecycle entrypoints.
	 */
	async ensureLuaScriptsLoaded(scripts: readonly TriggerScript[], host: TriggerRuntimeHost): Promise<void> {
		for (let i = 0; i < scripts.length; i++) {
			const script = scripts[i];
			for (let j = 0; j < script.effect.length; j++) {
				const code = extractLuaCodeFromEffect(script.effect[j]);
				if (!code) continue;
				const key = hashScriptKey(i * 1000 + j, code);
				await this.getOrLoadLuaEngine(key, code, script.comment || `trigger-${i}`, host);
			}
		}
	}

	/**
	 * Runs all matching Trigger V1 and Trigger V2/Lua scripts for the given lifecycle mode.
	 */
	async runTriggers(
		mode: TriggerRunMode,
		scripts: readonly TriggerScript[],
		host: TriggerRuntimeHost,
		options: TriggerRunOptions = {},
	): Promise<TriggerRunResult> {
		const result: TriggerRunResult = {
			stopped: false,
			promptInjections: [],
			alerts: [],
			logs: [],
			commands: [],
			warnings: [],
		};

		if (scripts.length === 0) {
			return result;
		}

		for (let i = 0; i < scripts.length; i++) {
			if (result.stopped) break;
			const script = scripts[i];
			const hasLua = scriptHasLuaEffect(script);

			if (mode === "manual" && options.triggerName) {
				const nameMatches = script.comment.trim() === options.triggerName.trim();
				if (!nameMatches && !hasLua) continue;
			} else if (!hasLua && !modeMatchesV1Type(mode, script.type)) {
				continue;
			}

			if (!this.evaluateConditions(script.conditions, host)) {
				continue;
			}

			await this.executeEffects(script, i, mode, scripts, host, options, result, 0);
		}

		return result;
	}

	/**
	 * Runs all Lua `listenEdit(editType, callback)` hooks registered by `scripts`.
	 * For `"editDisplay"`, callers should pass a read-only or cloned host to prevent history mutation.
	 */
	async runEditHooks(
		editType: LuaEditType,
		text: string,
		scripts: readonly TriggerScript[],
		host: TriggerRuntimeHost,
	): Promise<{ text: string; warnings: string[] }> {
		const warnings: string[] = [];
		let current = text;

		for (let i = 0; i < scripts.length; i++) {
			const script = scripts[i];
			for (let j = 0; j < script.effect.length; j++) {
				const code = extractLuaCodeFromEffect(script.effect[j]);
				if (!code) continue;
				const key = hashScriptKey(i * 1000 + j, code);
				const luaEngine = await this.getOrLoadLuaEngine(key, code, script.comment || `trigger-${i}`, host);
				const next = await luaEngine.runEditHooks<string>(editType, current, host);
				if (typeof next === "string") {
					current = next;
				}
			}
		}

		return { text: current, warnings };
	}

	/**
	 * Disposes all cached `RisuLuaEngine` WASM instances cleanly.
	 */
	dispose(): void {
		for (const engine of this.luaEngines.values()) {
			engine.dispose();
		}
		this.luaEngines.clear();
	}

	private async getOrLoadLuaEngine(
		key: string,
		code: string,
		triggerId: string,
		host: TriggerRuntimeHost,
	): Promise<RisuLuaEngine> {
		const existing = this.luaEngines.get(key);
		if (existing && !existing.isDisposed) {
			existing.setHost(host);
			return existing;
		}
		const engine = new RisuLuaEngine({
			timeoutMs: this.luaTimeoutMs,
			triggerId,
		});
		await engine.loadScript(code, host);
		this.luaEngines.set(key, engine);
		return engine;
	}

	private evaluateConditions(conditions: readonly TriggerCondition[], host: TriggerRuntimeHost): boolean {
		for (const cond of conditions) {
			if (cond.type === "var" || cond.type === "value") {
				const vc = cond as TriggerVarCondition;
				const currentVal = host.getChatVar(vc.var);
				const expectedVal = evalTextWithCbs(vc.value ?? "", host);
				if (!compareValues(currentVal, expectedVal, vc.operator ?? "=")) {
					return false;
				}
			} else if (cond.type === "chatindex") {
				const cc = cond as TriggerChatIndexCondition;
				const chatLen = String(host.getChatLength());
				const expectedVal = evalTextWithCbs(cc.value ?? "0", host);
				if (!compareValues(chatLen, expectedVal, cc.operator ?? "=")) {
					return false;
				}
			} else if (cond.type === "exists") {
				const ec = cond as TriggerExistsCondition;
				const messages = host.getFullChat();
				const depth = typeof ec.depth === "number" && ec.depth > 0 ? ec.depth : messages.length;
				const windowMsgs = messages.slice(-depth);
				const target = evalTextWithCbs(ec.value ?? "", host);
				const mode = ec.type2 ?? "loose";

				let matched = false;
				for (const msg of windowMsgs) {
					if (mode === "strict") {
						if (msg.data.includes(target)) {
							matched = true;
							break;
						}
					} else if (mode === "regex") {
						try {
							if (new RegExp(target, "i").test(msg.data)) {
								matched = true;
								break;
							}
						} catch {
							// Invalid regex evaluates to false
						}
					} else {
						// loose: case-insensitive substring
						if (msg.data.toLowerCase().includes(target.toLowerCase())) {
							matched = true;
							break;
						}
					}
				}
				if (!matched) return false;
			}
		}
		return true;
	}

	private async executeEffects(
		script: TriggerScript,
		scriptIndex: number,
		mode: TriggerRunMode,
		allScripts: readonly TriggerScript[],
		host: TriggerRuntimeHost,
		options: TriggerRunOptions,
		result: TriggerRunResult,
		depth: number,
	): Promise<void> {
		for (let j = 0; j < script.effect.length; j++) {
			if (result.stopped) break;
			const eff = script.effect[j];

			// Lua / V2 code effects
			const luaCode = extractLuaCodeFromEffect(eff);
			if (luaCode !== null) {
				const key = hashScriptKey(scriptIndex * 1000 + j, luaCode);
				const luaEngine = await this.getOrLoadLuaEngine(key, luaCode, script.comment || `trigger-${scriptIndex}`, host);
				luaEngine.resetRunState();

				const lifecycle = modeToLuaLifecycle(mode);
				if (lifecycle) {
					if (lifecycle === "onButtonClick") {
						await luaEngine.callLifecycle(lifecycle, host, options.data ?? options.triggerName ?? "");
					} else {
						await luaEngine.callLifecycle(lifecycle, host);
					}
				}

				result.logs.push(...luaEngine.getLogs());
				result.alerts.push(...luaEngine.getAlerts());
				if (luaEngine.wasStopped()) {
					result.stopped = true;
				}
				continue;
			}

			switch (eff.type) {
				case "setvar": {
					const varName = typeof eff.var === "string" ? eff.var : "";
					if (!varName) break;
					const rawVal = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					const op = eff.operator ?? "=";
					if (op === "=") {
						host.setChatVar(varName, rawVal);
					} else {
						const cur = toFiniteNumber(host.getChatVar(varName));
						const rhs = toFiniteNumber(rawVal);
						let next = cur;
						if (op === "+=") next = cur + rhs;
						else if (op === "-=") next = cur - rhs;
						else if (op === "*=") next = cur * rhs;
						else if (op === "/=") next = rhs !== 0 ? cur / rhs : cur;
						host.setChatVar(varName, String(next));
					}
					break;
				}

				case "systemprompt": {
					const content = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					if (!content.trim()) break;
					const location = typeof eff.location === "string" ? eff.location : "promptend";
					if (location === "start") {
						result.warnings.push(
							`Trigger "${script.comment || `#${scriptIndex}`}" requested systemprompt at "start"; routed to Tier 2 to preserve Tier 0 prompt cache.`,
						);
					}
					result.promptInjections.push({
						role: "system",
						content,
						tier: 2,
						source: `risu-trigger.${script.comment || scriptIndex}`,
						requestedLocation: location,
					});
					break;
				}

				case "impersonate": {
					const role = typeof eff.role === "string" ? eff.role : "char";
					const content = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					host.addChat(role, content);
					break;
				}

				case "command": {
					const cmd = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					if (cmd.trim()) {
						result.commands.push(cmd);
						await host.runCommand?.(cmd);
					}
					break;
				}

				case "stop": {
					result.stopped = true;
					host.stopChat?.();
					break;
				}

				case "runtrigger": {
					if (depth >= this.maxRecursionDepth) {
						result.warnings.push(`Trigger recursion depth limit (${this.maxRecursionDepth}) reached.`);
						break;
					}
					const targetName = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host).trim();
					if (!targetName) break;
					const targetIdx = allScripts.findIndex((s) => s.comment.trim() === targetName);
					if (targetIdx !== -1) {
						const targetScript = allScripts[targetIdx];
						if (this.evaluateConditions(targetScript.conditions, host)) {
							await this.executeEffects(targetScript, targetIdx, mode, allScripts, host, options, result, depth + 1);
						}
					}
					break;
				}

				case "cutchat": {
					const startStr = evalTextWithCbs(typeof eff.start === "string" ? eff.start : "0", host);
					const endStr = evalTextWithCbs(typeof eff.end === "string" ? eff.end : String(host.getChatLength()), host);
					host.cutChat(Math.trunc(toFiniteNumber(startStr)), Math.trunc(toFiniteNumber(endStr)));
					break;
				}

				case "modifychat": {
					const idxStr = evalTextWithCbs(typeof eff.index === "string" ? eff.index : "-1", host);
					const content = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					host.setChat(Math.trunc(toFiniteNumber(idxStr)), content);
					break;
				}

				case "showalert": {
					const alertType =
						eff.alertType === "error" || eff.alertType === "input" || eff.alertType === "select"
							? eff.alertType
							: "normal";
					const message = evalTextWithCbs(typeof eff.value === "string" ? eff.value : "", host);
					result.alerts.push({ type: alertType, message });
					if (alertType === "error") {
						host.alertError?.(message);
					} else if (alertType === "input") {
						const ans = (await host.alertInput?.(message)) ?? "";
						const inputVar = typeof eff.inputVar === "string" ? eff.inputVar : "";
						if (inputVar) {
							host.setChatVar(inputVar, ans);
						}
					} else {
						host.alertNormal?.(message);
					}
					break;
				}

				default:
					break;
			}
		}
	}
}
