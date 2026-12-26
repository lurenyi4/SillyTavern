import { type CharacterCard, createScopedVariables, type Lorebook } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import { evaluateEjs, lodashLite, matchKeys } from "../src/index.ts";

const sampleCharacter: CharacterCard = {
	id: "char-1",
	spec: "chara_card_v3",
	specVersion: "3.0",
	name: "Seraphina",
	description: "A wandering chronomancer.",
	personality: "Curious and calm.",
	scenario: "The Observatory of Glass",
	firstMes: "Time flows strangely here.",
	mesExample: "",
	creatorNotes: "",
	systemPrompt: "Stay in character.",
	postHistoryInstructions: "",
	alternateGreetings: [],
	tags: ["fantasy"],
	creator: "tester",
	characterVersion: "1.0",
	extensions: {},
};

const sampleLorebook: Lorebook = {
	id: "lb-1",
	name: "Chronicle",
	entries: [
		{
			uid: "wi-1",
			keys: ["clocktower"],
			secondaryKeys: [],
			comment: "Clocktower Lore",
			content: "The Clocktower strikes thirteen at dusk.",
			constant: false,
			selective: false,
			insertionOrder: 100,
			enabled: true,
		},
	],
};

describe("ST-Prompt-Template EJS Engine", () => {
	it("renders scriptlets, escaped output, raw output, comments, and whitespace trimming", async () => {
		const tpl = [
			"<%# comment that should disappear -%>",
			"<% const items = ['<b>a</b>', 'c']; -%>",
			"Escaped: <%= items[0] %>",
			"Raw: <%- items[0] %>",
			"  <%_ const joined = items.join(','); _%>  ",
			"Joined: <%- joined %>",
			"Literal: <%%= notEvaluated %%>",
		].join("\n");

		const res = await evaluateEjs(tpl);
		expect(res.hasEjsTags).toBe(true);
		expect(res.output).toContain("Escaped: &lt;b&gt;a&lt;/b&gt;");
		expect(res.output).toContain("Raw: <b>a</b>");
		expect(res.output).toContain("Joined: <b>a</b>,c");
		expect(res.output).toContain("Literal: <%= notEvaluated %>");
		expect(res.output).not.toContain("comment that should disappear");
	});

	it("preserves literal EJS tags inside <#escape-ejs> blocks", async () => {
		const tpl =
			"Before <%= 1 + 1 %> <#escape-ejs>Literal <%= 2 + 2 %> <% const x = 1; %></#escape-ejs> After <%= 3 + 3 %>";
		const res = await evaluateEjs(tpl);
		expect(res.output).toBe("Before 2 Literal <%= 2 + 2 %> <% const x = 1; %> After 6");
	});

	it("supports async/await inside templates and enforces timeout + sandbox isolation", async () => {
		const asyncTpl = "<% const val = await Promise.resolve(42); %>Answer=<%= val %>";
		const res = await evaluateEjs(asyncTpl);
		expect(res.output).toBe("Answer=42");

		// Sandbox must not expose Node.js `process`
		const sandboxCheck = await evaluateEjs("<%= typeof process %>");
		expect(sandboxCheck.output).toBe("undefined");

		// Sync infinite loop must time out
		await expect(evaluateEjs("<% while (true) {} %>", { timeoutMs: 50 })).rejects.toThrow(/timed out/i);

		// Async hanging promise must time out
		await expect(evaluateEjs("<% await new Promise(() => {}); %>", { timeoutMs: 50 })).rejects.toThrow(/timed out/i);
	});

	it("supports getvar, setvar, variables proxy, getwi, getchar, injectPrompt, matchKeys, and _ helpers", async () => {
		const variables = createScopedVariables({
			global: { worldName: "Aethelgard" },
			character: { stats: { hp: 100, mp: 50 } },
			chat: { gold: 10 },
		});

		const tpl = [
			"<% setvar('stats.hp', getvar('stats.hp') - 15); -%>",
			"<% variables.gold = variables.gold + 5; -%>",
			"<% injectPrompt('Keep status bar updated.', { id: 'status-rule', role: 'system' }); -%>",
			"Char: <%= getchar('name') %> | First: <%= getchar('first_mes') %>",
			"World: <%= getvar('worldName') %> | Missing: <%= getvar('nope', { defaults: 'fallback' }) %>",
			"HP: <%= getvar('stats.hp', { scope: 'chat' }) %> | Gold: <%= variables.gold %>",
			"Lore: <%= getwi('Chronicle', 'Clocktower Lore') %>",
			"Match: <%= matchKeys('The Clocktower rings', ['/clocktower/i']) %>",
			"Clamp: <%= _.clamp(150, 0, 100) %> | Uniq: <%= _.uniq([1, 2, 2, 3]).join('-') %>",
			"InjectedCount: <%= getPromptsInjected().length %>",
		].join("\n");

		const res = await evaluateEjs(tpl, {
			variables,
			character: sampleCharacter,
			lorebooks: [sampleLorebook],
		});

		expect(res.output).toContain("Char: Seraphina | First: Time flows strangely here.");
		expect(res.output).toContain("World: Aethelgard | Missing: fallback");
		expect(res.output).toContain("HP: 85 | Gold: 15");
		expect(res.output).toContain("Lore: The Clocktower strikes thirteen at dusk.");
		expect(res.output).toContain("Match: true");
		expect(res.output).toContain("Clamp: 100 | Uniq: 1-2-3");
		expect(res.output).toContain("InjectedCount: 1");

		expect(res.usedDynamicFeatures).toBe(true);
		expect(res.mutatedScopes).toContain("chat");
		expect(res.injections).toHaveLength(1);
		expect(res.injections[0].tier).toBe(2);
		expect(res.injections[0].id).toBe("status-rule");
		expect(variables.chat.gold).toBe(15);
		expect((variables.chat.stats as Record<string, unknown>).hp).toBe(85);
	});

	it("provides safe lodash-lite helpers and blocks prototype pollution paths", () => {
		const target: Record<string, unknown> = { a: { b: 1 } };
		lodashLite.merge(target, { a: { c: 2 }, d: [3, 4] });
		expect(lodashLite.get(target, "a.c")).toBe(2);
		expect(lodashLite.has(target, "a.b")).toBe(true);
		expect(lodashLite.isEmpty({})).toBe(true);
		expect(lodashLite.isEmpty([1])).toBe(false);
		expect(lodashLite.sample(["only"])).toBe("only");
		expect(matchKeys("hello world", ["WORLD"])).toBe(true);
		expect(matchKeys("hello world", ["nope"])).toBe(false);

		expect(() => lodashLite.set({}, "__proto__.polluted", true)).toThrow(/Forbidden property path segment/);
		expect(() => lodashLite.get({}, "constructor.prototype")).toThrow(/Forbidden property path segment/);
	});
});
