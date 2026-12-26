import { createHash } from "node:crypto";

/**
 * Context passed to the CBS (Curly Braced Syntax) macro evaluator.
 */
export interface CbsContext {
	char?: string;
	user?: string;
	persona?: string;
	description?: string;
	personality?: string;
	scenario?: string;
	original?: string;
	lastMessage?: string;
	lastUserMessage?: string;
	lastCharMessage?: string;
	/** Mutable chat/character variables (updated in place by setvar/addvar if desired, or cloned). */
	variables?: Record<string, string | number | boolean>;
	/** Read-only global variables for {{getglobalvar::key}}. */
	globalVariables?: Record<string, string | number | boolean>;
	/** Temporary variables scoped to the current evaluation pass. */
	tempVariables?: Record<string, string | number | boolean>;
	/**
	 * Deterministic seed used by {{pick::...}} (and by volatile macros when deterministicMode is true).
	 * Defaults to "pi-sillytavern".
	 */
	seed?: string;
	/** Optional fixed Date used for {{date}}, {{time}}, {{isodate}}, {{isotime}}. */
	now?: Date;
	/**
	 * Cache-safety mode for Tier 0 / Tier 1 prompt compilation.
	 * When true:
	 * - Volatile macros ({{time}}, {{date}}, {{isotime}}, {{isodate}}, {{random}}, {{roll}}, mutable vars)
	 *   are stabilized deterministically (never calling Math.random() or current wall-clock time)
	 * - Every volatile macro encountered is recorded in `usedVolatileMacros` and `isCacheSafe` becomes `false`.
	 */
	deterministicMode?: boolean;
}

export interface CbsEvalResult {
	text: string;
	/** Deduplicated list of volatile macro names encountered during evaluation. */
	usedVolatileMacros: string[];
	/** True iff no cache-breaking volatile macros were used. */
	isCacheSafe: boolean;
	/** Final state of variables after evaluation. */
	variables: Record<string, string>;
	/** Final state of temp variables after evaluation. */
	tempVariables: Record<string, string>;
}

const TRIM_SENTINEL = "\uE000TRIM\uE001";

function toStringRecord(input?: Record<string, string | number | boolean>): Record<string, string> {
	const out: Record<string, string> = {};
	if (!input) return out;
	for (const [k, v] of Object.entries(input)) {
		if (v !== undefined && v !== null) {
			out[k] = String(v);
		}
	}
	return out;
}

function deterministicIndex(seed: string, salt: string, count: number): number {
	if (count <= 1) return 0;
	const digest = createHash("sha256").update(`${seed}\0${salt}`).digest();
	return digest.readUInt32BE(0) % count;
}

function isTruthy(value: string): boolean {
	const trimmed = value.trim().toLowerCase();
	if (trimmed === "" || trimmed === "0" || trimmed === "false" || trimmed === "null" || trimmed === "undefined") {
		return false;
	}
	return true;
}

function toNumber(value: string): number {
	const n = Number(value.trim());
	return Number.isFinite(n) ? n : 0;
}

/**
 * Splits a CBS macro body on top-level `::` separators (ignoring `::` inside nested `{{...}}`).
 */
function splitTopLevelArgs(body: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	let i = 0;

	while (i < body.length) {
		if (body[i] === "{" && body[i + 1] === "{") {
			depth++;
			i += 2;
			continue;
		}
		if (body[i] === "}" && body[i + 1] === "}") {
			if (depth > 0) depth--;
			i += 2;
			continue;
		}
		if (depth === 0 && body[i] === ":" && body[i + 1] === ":") {
			parts.push(body.slice(start, i));
			i += 2;
			start = i;
			continue;
		}
		i++;
	}

	parts.push(body.slice(start));
	return parts;
}

/**
 * Finds the matching `}}` for a `{{` starting at `openPos`, respecting nested `{{...}}`.
 * Returns the index of the first `}` in the matching `}}`, or -1 if unclosed.
 */
function findMatchingClose(input: string, openPos: number): number {
	let depth = 0;
	let i = openPos;
	while (i < input.length - 1) {
		if (input[i] === "{" && input[i + 1] === "{") {
			depth++;
			i += 2;
			continue;
		}
		if (input[i] === "}" && input[i + 1] === "}") {
			depth--;
			if (depth === 0) return i;
			i += 2;
			continue;
		}
		i++;
	}
	return -1;
}

interface IfBlockMatch {
	trueBranch: string;
	falseBranch: string;
	endIndex: number; // index right after closing {{/if}}
}

/**
 * Scans forward from `startPos` (right after `{{#if ...}}`) to find the matching `{{/if}}`
 * and optional top-level `{{:else}}` / `{{else}}`.
 */
function findMatchingIfEnd(input: string, startPos: number): IfBlockMatch | null {
	let nesting = 0;
	let elseStart = -1;
	let elseEnd = -1;
	let i = startPos;

	while (i < input.length - 1) {
		if (input[i] === "{" && input[i + 1] === "{") {
			const closeIdx = findMatchingClose(input, i);
			if (closeIdx === -1) return null;
			const rawInner = input.slice(i + 2, closeIdx).trim();
			const lower = rawInner.toLowerCase();

			if (
				lower.startsWith("#if ") ||
				lower.startsWith("#if\t") ||
				lower.startsWith("#if\n") ||
				lower.startsWith("#if_pure ") ||
				lower.startsWith("#if_pure\t") ||
				lower.startsWith("#if_pure\n") ||
				lower === "#if" ||
				lower === "#if_pure"
			) {
				nesting++;
			} else if (lower === "/if" || lower === "/if_pure" || lower === "/") {
				if (nesting === 0) {
					if (elseStart !== -1) {
						return {
							trueBranch: input.slice(startPos, elseStart),
							falseBranch: input.slice(elseEnd, i),
							endIndex: closeIdx + 2,
						};
					}
					return {
						trueBranch: input.slice(startPos, i),
						falseBranch: "",
						endIndex: closeIdx + 2,
					};
				}
				nesting--;
			} else if (nesting === 0 && elseStart === -1 && (lower === ":else" || lower === "else")) {
				elseStart = i;
				elseEnd = closeIdx + 2;
			}

			i = closeIdx + 2;
			continue;
		}
		i++;
	}

	return null;
}

class CbsEvaluator {
	private readonly ctx: CbsContext;
	private readonly variables: Record<string, string>;
	private readonly globalVariables: Record<string, string>;
	private readonly tempVariables: Record<string, string>;
	private readonly volatileSet = new Set<string>();
	private readonly volatileOrder: string[] = [];
	private readonly seed: string;

	constructor(ctx: CbsContext) {
		this.ctx = ctx;
		this.variables = toStringRecord(ctx.variables);
		this.globalVariables = toStringRecord(ctx.globalVariables);
		this.tempVariables = toStringRecord(ctx.tempVariables);
		this.seed = ctx.seed ?? "pi-sillytavern";
	}

	private markVolatile(macroName: string): void {
		if (!this.volatileSet.has(macroName)) {
			this.volatileSet.add(macroName);
			this.volatileOrder.push(macroName);
		}
	}

	private getDate(): Date {
		if (this.ctx.now) return this.ctx.now;
		if (this.ctx.deterministicMode) {
			return new Date(0);
		}
		return new Date();
	}

	evaluate(input: string): CbsEvalResult {
		const rawOut = this.evalSegment(input);
		const text = rawOut.includes(TRIM_SENTINEL)
			? rawOut.replace(new RegExp(`[ \\t\\r\\n]*${TRIM_SENTINEL}[ \\t\\r\\n]*`, "g"), "")
			: rawOut;

		return {
			text,
			usedVolatileMacros: [...this.volatileOrder],
			isCacheSafe: this.volatileOrder.length === 0,
			variables: { ...this.variables },
			tempVariables: { ...this.tempVariables },
		};
	}

	private evalSegment(input: string): string {
		let out = "";
		let i = 0;

		while (i < input.length) {
			const openIdx = input.indexOf("{{", i);
			if (openIdx === -1) {
				out += input.slice(i);
				break;
			}

			out += input.slice(i, openIdx);
			const closeIdx = findMatchingClose(input, openIdx);
			if (closeIdx === -1) {
				out += input.slice(openIdx);
				break;
			}

			const inner = input.slice(openIdx + 2, closeIdx);
			const trimmedInner = inner.trim();

			// Handle comments {{// ...}}
			if (trimmedInner.startsWith("//")) {
				i = closeIdx + 2;
				continue;
			}

			// Handle block conditionals {{#if ...}} and {{#if_pure ...}}
			const ifPureMatch = /^#if_pure(?:\s+([\s\S]*))?$/i.exec(trimmedInner);
			const ifMatch = !ifPureMatch ? /^#if(?:\s+([\s\S]*))?$/i.exec(trimmedInner) : null;

			if (ifPureMatch || ifMatch) {
				const isPure = Boolean(ifPureMatch);
				const condExpr = (ifPureMatch ? ifPureMatch[1] : ifMatch?.[1]) ?? "";
				const block = findMatchingIfEnd(input, closeIdx + 2);
				if (block) {
					const condValue = this.evalSegment(condExpr);
					const chosenBranch = isTruthy(condValue) ? block.trueBranch : block.falseBranch;
					const evaluatedBranch = this.evalSegment(chosenBranch);
					out += isPure ? evaluatedBranch : evaluatedBranch.trim();
					i = block.endIndex;
					continue;
				}
			}

			out += this.evalMacro(inner);
			i = closeIdx + 2;
		}

		return out;
	}

	private evalMacro(rawInner: string): string {
		const rawParts = splitTopLevelArgs(rawInner);
		const name = this.evalSegment(rawParts[0]).trim().toLowerCase();
		const args = rawParts.slice(1).map((arg) => this.evalSegment(arg));

		switch (name) {
			// Identity & card macros
			case "char":
				return this.ctx.char ?? "";
			case "user":
				return this.ctx.user ?? "";
			case "persona":
				return this.ctx.persona ?? "";
			case "description":
				return this.ctx.description ?? "";
			case "personality":
				return this.ctx.personality ?? "";
			case "scenario":
				return this.ctx.scenario ?? "";
			case "original":
				return this.ctx.original ?? "";
			case "lastmessage":
				this.markVolatile("lastmessage");
				return this.ctx.lastMessage ?? "";
			case "lastusermessage":
				this.markVolatile("lastusermessage");
				return this.ctx.lastUserMessage ?? "";
			case "lastcharmessage":
				this.markVolatile("lastcharmessage");
				return this.ctx.lastCharMessage ?? "";

			// Variables
			case "getvar": {
				this.markVolatile("getvar");
				const key = (args[0] ?? "").trim();
				return this.variables[key] ?? "";
			}
			case "setvar": {
				this.markVolatile("setvar");
				const key = (args[0] ?? "").trim();
				const value = args[1] ?? "";
				if (key) {
					this.variables[key] = value;
				}
				return "";
			}
			case "addvar": {
				this.markVolatile("addvar");
				const key = (args[0] ?? "").trim();
				const delta = toNumber(args[1] ?? "0");
				if (key) {
					const current = toNumber(this.variables[key] ?? "0");
					this.variables[key] = String(current + delta);
				}
				return "";
			}
			case "getglobalvar": {
				this.markVolatile("getglobalvar");
				const key = (args[0] ?? "").trim();
				return this.globalVariables[key] ?? "";
			}
			case "tempvar":
			case "gettempvar": {
				const key = (args[0] ?? "").trim();
				return this.tempVariables[key] ?? "";
			}
			case "settempvar": {
				const key = (args[0] ?? "").trim();
				const value = args[1] ?? "";
				if (key) {
					this.tempVariables[key] = value;
				}
				return "";
			}

			// Logic & comparison
			case "equal":
				return (args[0] ?? "").trim() === (args[1] ?? "").trim() ? "1" : "0";
			case "not_equal":
				return (args[0] ?? "").trim() !== (args[1] ?? "").trim() ? "1" : "0";
			case "greater":
				return toNumber(args[0] ?? "0") > toNumber(args[1] ?? "0") ? "1" : "0";
			case "less":
				return toNumber(args[0] ?? "0") < toNumber(args[1] ?? "0") ? "1" : "0";
			case "greater_equal":
				return toNumber(args[0] ?? "0") >= toNumber(args[1] ?? "0") ? "1" : "0";
			case "less_equal":
				return toNumber(args[0] ?? "0") <= toNumber(args[1] ?? "0") ? "1" : "0";
			case "and":
				return isTruthy(args[0] ?? "") && isTruthy(args[1] ?? "") ? "1" : "0";
			case "or":
				return isTruthy(args[0] ?? "") || isTruthy(args[1] ?? "") ? "1" : "0";
			case "not":
				return isTruthy(args[0] ?? "") ? "0" : "1";

			// Utilities
			case "random": {
				this.markVolatile("random");
				if (args.length === 0) return "";
				if (this.ctx.deterministicMode) {
					const idx = deterministicIndex(this.seed, `random:${args.join("|")}`, args.length);
					return args[idx];
				}
				return args[Math.floor(Math.random() * args.length)];
			}
			case "pick": {
				if (args.length === 0) return "";
				const idx = deterministicIndex(this.seed, `pick:${args.join("|")}`, args.length);
				return args[idx];
			}
			case "roll": {
				this.markVolatile("roll");
				return this.evalRoll(args[0] ?? "1d6");
			}
			case "trim":
				return TRIM_SENTINEL;
			case "br":
			case "newline":
				return "\n";
			case "date": {
				this.markVolatile("date");
				const d = this.getDate();
				return d.toISOString().slice(0, 10);
			}
			case "time": {
				this.markVolatile("time");
				const d = this.getDate();
				return d.toISOString().slice(11, 19);
			}
			case "isodate": {
				this.markVolatile("isodate");
				const d = this.getDate();
				return d.toISOString().slice(0, 10);
			}
			case "isotime": {
				this.markVolatile("isotime");
				const d = this.getDate();
				return d.toISOString();
			}

			default:
				// Preserve unknown macros verbatim
				return `{{${rawInner}}}`;
		}
	}

	private evalRoll(expr: string): string {
		const trimmed = expr.trim().toLowerCase();
		const match = /^(\d*)d(\d+)([+-]\d+)?$/.exec(trimmed);
		let count = 1;
		let sides = 6;
		let modifier = 0;

		if (match) {
			count = match[1] ? Math.max(1, Math.min(1000, Number.parseInt(match[1], 10))) : 1;
			sides = Math.max(1, Number.parseInt(match[2], 10));
			modifier = match[3] ? Number.parseInt(match[3], 10) : 0;
		} else {
			const single = Number.parseInt(trimmed, 10);
			if (Number.isFinite(single) && single > 0) {
				sides = single;
			} else {
				return "0";
			}
		}

		let total = modifier;
		for (let i = 0; i < count; i++) {
			if (this.ctx.deterministicMode) {
				total += deterministicIndex(this.seed, `roll:${trimmed}:${i}`, sides) + 1;
			} else {
				total += Math.floor(Math.random() * sides) + 1;
			}
		}
		return String(total);
	}
}

/**
 * Evaluates RisuAI & SillyTavern CBS (`{{...}}`) macros in a single nested pass.
 */
export function evaluateCbs(input: string, context: CbsContext = {}): CbsEvalResult {
	const evaluator = new CbsEvaluator(context);
	return evaluator.evaluate(input);
}
