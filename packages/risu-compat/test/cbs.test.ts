import { evaluateCbs } from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe("CBS (Curly Braced Syntax) Macro Engine", () => {
	it("evaluates identity, card macros, comments, and formatting utilities", () => {
		const res = evaluateCbs(
			"{{// hidden comment}}Hello {{user}}, I am {{char}} ({{persona}}).{{br}}Scenario: {{scenario}}   {{trim}}   !",
			{
				char: "Lyra",
				user: "Traveler",
				persona: "Bard",
				scenario: "Starlit Inn",
			},
		);

		expect(res.text).toBe("Hello Traveler, I am Lyra (Bard).\nScenario: Starlit Inn!");
		expect(res.isCacheSafe).toBe(true);
		expect(res.usedVolatileMacros).toEqual([]);
	});

	it("evaluates nested conditionals (#if, #if_pure, else) and logic operators with short-circuiting", () => {
		const template = [
			"{{setvar::hp::15}}",
			"{{setvar::state::alive}}",
			"{{#if {{and::{{greater::{{getvar::hp}}::10}}::{{not_equal::{{getvar::state}}::dead}}}}}}",
			"  Healthy {{char}}!",
			"{{:else}}",
			"  {{setvar::hp::0}}Fallen",
			"{{/if}}",
			"|{{#if_pure {{equal::1::1}}}}  spaced  {{/if}}",
		].join("");

		const res = evaluateCbs(template, { char: "Aria" });
		expect(res.text).toBe("Healthy Aria!|  spaced  ");
		// False branch's {{setvar::hp::0}} must NOT have executed
		expect(res.variables.hp).toBe("15");
		expect(res.usedVolatileMacros).toContain("setvar");
		expect(res.usedVolatileMacros).toContain("getvar");
	});

	it("handles variables (setvar, getvar, addvar, getglobalvar, settempvar, tempvar)", () => {
		const res = evaluateCbs(
			"{{setvar::gold::100}}{{addvar::gold::25}}{{settempvar::tmp::ok}}Gold={{getvar::gold}}, Global={{getglobalvar::world}}, Temp={{tempvar::tmp}}",
			{
				globalVariables: { world: "Aethel" },
			},
		);
		expect(res.text).toBe("Gold=125, Global=Aethel, Temp=ok");
		expect(res.variables.gold).toBe("125");
		expect(res.tempVariables.tmp).toBe("ok");
	});

	it("evaluates deterministic {{pick}} stably without marking volatile", () => {
		const a = evaluateCbs("{{pick::red::green::blue}}", { seed: "session-42" });
		const b = evaluateCbs("{{pick::red::green::blue}}", { seed: "session-42" });
		expect(a.text).toBe(b.text);
		expect(["red", "green", "blue"]).toContain(a.text);
		expect(a.isCacheSafe).toBe(true);
		expect(a.usedVolatileMacros).toEqual([]);
	});

	it("flags volatile macros and stabilizes output in deterministicMode", () => {
		const template = "Date={{isodate}} Time={{time}} Rand={{random::a::b::c}} Roll={{roll::2d6+1}}";
		const run1 = evaluateCbs(template, {
			deterministicMode: true,
			seed: "cache-tier-0",
		});
		const run2 = evaluateCbs(template, {
			deterministicMode: true,
			seed: "cache-tier-0",
		});

		expect(run1.text).toBe(run2.text);
		expect(run1.isCacheSafe).toBe(false);
		expect(run1.usedVolatileMacros).toEqual(["isodate", "time", "random", "roll"]);
		expect(run1.text).toContain("Date=1970-01-01 Time=00:00:00");
	});
});
