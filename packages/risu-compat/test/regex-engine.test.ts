import {
	applyRegexScripts,
	normalizeRegexScripts,
	normalizeRisuScript,
	normalizeSillyTavernRegexScript,
} from "@pi-sillytavern/risu-compat";
import { describe, expect, it } from "vitest";

describe("Regex / Edit Script Engine", () => {
	it("executes RisuAI customscripts across editinput, editoutput, editprocess, and editdisplay stages", () => {
		const scripts = normalizeRegexScripts([
			{
				comment: "Input alias",
				in: "\\bhi\\b",
				out: "Greetings, {{char}}",
				type: "editinput",
				flag: "gi",
				ableFlag: true,
			},
			{ comment: "Output cleanup", in: "\\s+\\.", out: ".", type: "editoutput", flag: "g", ableFlag: true },
			{ comment: "Prompt strip", in: "<ooc>.*?</ooc>", out: "", type: "editprocess", flag: "gs", ableFlag: true },
			{
				comment: "Display wrap",
				in: "\\*(.*?)\\*",
				out: "<em>$1</em>",
				type: "editdisplay",
				flag: "g",
				ableFlag: true,
			},
		]);

		const cbsContext = { char: "Seraphina", user: "Hero" };

		expect(applyRegexScripts("hi there", scripts, { stage: "editinput", cbsContext })).toBe(
			"Greetings, Seraphina there",
		);
		expect(applyRegexScripts("Hello   .", scripts, { stage: "editoutput", cbsContext })).toBe("Hello.");
		expect(applyRegexScripts("Action <ooc>note</ooc> done", scripts, { stage: "editprocess", cbsContext })).toBe(
			"Action  done",
		);
		expect(applyRegexScripts("She *smiles* softly.", scripts, { stage: "editdisplay", cbsContext })).toBe(
			"She <em>smiles</em> softly.",
		);
		// Display-only script must NOT run during editoutput
		expect(applyRegexScripts("She *smiles* softly.", scripts, { stage: "editoutput", cbsContext })).toBe(
			"She *smiles* softly.",
		);
	});

	it("supports SillyTavern Regex scripts with depth filtering, trimStrings, {{match}}, and substituteRegex", () => {
		const stScript = normalizeSillyTavernRegexScript({
			id: "st-1",
			scriptName: "Highlight Char Name",
			findRegex: "/{{char}}/g",
			replaceString: "[{{match}}]",
			trimStrings: ["!"],
			placement: [2], // ai_output
			disabled: false,
			markdownOnly: false,
			promptOnly: false,
			runOnEdit: true,
			substituteRegex: 2, // escaped CBS substitution
			minDepth: 0,
			maxDepth: 3,
		});

		const cbsContext = { char: "A.I." };

		// Within depth range [0..3], dot in "A.I." is escaped so "AXIX" does not match
		expect(applyRegexScripts("Hello A.I. and AXIX", [stScript], { stage: "editoutput", depth: 2, cbsContext })).toBe(
			"Hello [A.I.] and AXIX",
		);

		// Outside depth range (> maxDepth) -> untouched
		expect(applyRegexScripts("Hello A.I.", [stScript], { stage: "editoutput", depth: 5, cbsContext })).toBe(
			"Hello A.I.",
		);
	});

	it("gracefully skips malformed regex patterns without throwing", () => {
		const bad = normalizeRisuScript({
			comment: "Broken regex",
			in: "[unclosed(",
			out: "replaced",
			type: "editoutput",
			flag: "g",
			ableFlag: true,
		});
		expect(applyRegexScripts("safe text", [bad], { stage: "editoutput" })).toBe("safe text");
	});
});
