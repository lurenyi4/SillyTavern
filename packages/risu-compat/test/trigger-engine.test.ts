import type { TriggerScript } from "@pi-sillytavern/core";
import { describe, expect, it } from "vitest";
import {
	encodeRisum,
	InMemoryTriggerHost,
	parseCharacterCard,
	parseRisum,
	TriggerEngine,
	writeZip,
} from "../src/index.ts";

describe("TriggerEngine (RisuAI Trigger V1 + V2/Lua)", () => {
	it("evaluates Trigger V1 conditions (var, chatindex, exists) and effects (setvar, systemprompt -> Tier 2, modifychat, stop)", async () => {
		const host = new InMemoryTriggerHost({
			name: "Lyra",
			chatVars: { hp: "100", flag: "yes" },
			chat: [
				{ role: "char", data: "The ancient gate hums softly." },
				{ role: "user", data: "I open the SECRET door!" },
			],
		});

		const scripts: TriggerScript[] = [
			{
				comment: "Damage & Tier 2 Prompt Injection",
				type: "input",
				conditions: [
					{ type: "var", var: "hp", value: "50", operator: ">" },
					{ type: "chatindex", value: "2", operator: ">=" },
					{ type: "exists", value: "secret door", type2: "loose", depth: 2 },
				],
				effect: [
					{ type: "setvar", operator: "-=", var: "hp", value: "25" },
					{ type: "systemprompt", location: "start", value: "Player HP is now {{getvar::hp}}." },
					{ type: "modifychat", index: "-1", value: "I open the SECRET door! [trap triggered]" },
				],
			},
			{
				comment: "Regex Stopper",
				type: "input",
				conditions: [{ type: "exists", value: "trap\\s+triggered", type2: "regex", depth: 1 }],
				effect: [{ type: "stop" }],
			},
			{
				comment: "Should Be Skipped After Stop",
				type: "input",
				conditions: [],
				effect: [{ type: "setvar", operator: "=", var: "should_not_run", value: "1" }],
			},
		];

		const engine = new TriggerEngine();
		try {
			const res = await engine.runTriggers("input", scripts, host);
			expect(host.getChatVar("hp")).toBe("75");
			expect(host.getChat(-1)?.data).toBe("I open the SECRET door! [trap triggered]");
			expect(res.stopped).toBe(true);
			expect(host.getChatVar("should_not_run")).toBe("");

			// systemprompt is ALWAYS routed to Tier 2, and emits a cache warning when requesting "start"
			expect(res.promptInjections).toHaveLength(1);
			expect(res.promptInjections[0].tier).toBe(2);
			expect(res.promptInjections[0].content).toBe("Player HP is now 75.");
			expect(res.warnings.some((w) => w.includes("Tier 2"))).toBe(true);
		} finally {
			engine.dispose();
		}
	});

	it("supports V2 / Lua trigger scripts across lifecycle modes and listenEdit hooks", async () => {
		const host = new InMemoryTriggerHost({
			name: "Aria",
			chat: [{ role: "char", data: "Hello." }],
		});

		const scripts: TriggerScript[] = [
			{
				comment: "Main Lua Script",
				type: "start",
				conditions: [],
				effect: [
					{
						type: "triggerlua",
						code: `
							function onStart(id)
								setChatVar(id, "stage", "started")
							end

							function onOutput(id)
								setChatVar(id, "stage", "after-output")
							end

							listenEdit("editDisplay", function(id, text)
								return text .. " [" .. getChatVar(id, "stage") .. "]"
							end)
						`,
					},
				],
			},
		];

		const engine = new TriggerEngine();
		try {
			await engine.runTriggers("start", scripts, host);
			expect(host.getChatVar("stage")).toBe("started");

			const display1 = await engine.runEditHooks("editDisplay", "Greetings", scripts, host);
			expect(display1.text).toBe("Greetings [started]");

			await engine.runTriggers("output", scripts, host);
			expect(host.getChatVar("stage")).toBe("after-output");

			const display2 = await engine.runEditHooks("editDisplay", "Greetings", scripts, host);
			expect(display2.text).toBe("Greetings [after-output]");
		} finally {
			engine.dispose();
		}
	});

	it("preserves Lua triggerscripts when parsing .risum modules and .charx cards", () => {
		const luaCode = `function onStart(id) setChatVar(id, "ready", "1") end`;
		const risumBytes = encodeRisum({
			id: "mod-lua-1",
			name: "Lua Test Module",
			trigger: [
				{
					comment: "Module Lua",
					type: "start",
					conditions: [],
					effect: [{ type: "triggerlua", code: luaCode }],
				},
			],
		});

		const parsedMod = parseRisum(risumBytes);
		expect(parsedMod.triggerScripts).toHaveLength(1);
		expect(parsedMod.triggerScripts[0].comment).toBe("Module Lua");
		expect((parsedMod.triggerScripts[0].effect[0] as { code?: string }).code).toBe(luaCode);

		const cardJson = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "LuaChar",
				description: "Test character with Lua triggers.",
				extensions: {
					risuai: {
						triggerscript: [
							{
								comment: "Card Lua",
								type: "start",
								conditions: [],
								effect: [{ type: "triggerlua", code: `function onOutput(id) setChatVar(id, "seen", "yes") end` }],
							},
						],
					},
				},
			},
		};

		const charxBytes = writeZip([
			{ name: "card.json", data: new TextEncoder().encode(JSON.stringify(cardJson)) },
			{ name: "module.risum", data: risumBytes },
		]);

		const bundle = parseCharacterCard(charxBytes, "luachar.charx");
		expect(bundle.triggerScripts).toHaveLength(2);
		expect(bundle.triggerScripts.map((t) => t.comment)).toEqual(["Card Lua", "Module Lua"]);
	});
});
