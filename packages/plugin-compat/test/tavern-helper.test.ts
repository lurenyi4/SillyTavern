import type { CharacterCard, Lorebook, Preset, RegexScript } from "@pi-sillytavern/core";
import { describe, expect, it, vi } from "vitest";
import { InMemoryTavernHost, TavernHelper, tavern_events } from "../src/index.ts";

function createHostFixture() {
	const primaryBook: Lorebook = {
		id: "wb-primary",
		name: "PrimaryLore",
		entries: [
			{
				uid: "e-1",
				keys: ["sword"],
				secondaryKeys: [],
				comment: "Excalibur",
				content: "A legendary blade.",
				constant: false,
				selective: false,
				insertionOrder: 100,
				enabled: true,
			},
		],
	};

	const character: CharacterCard = {
		id: "char-1",
		spec: "chara_card_v3",
		specVersion: "3.0",
		name: "Aria",
		description: "Knight of Dawn",
		personality: "Resolute",
		scenario: "Castle Courtyard",
		firstMes: "Greetings, traveler.",
		mesExample: "",
		creatorNotes: "",
		systemPrompt: "",
		postHistoryInstructions: "",
		alternateGreetings: [],
		tags: [],
		creator: "tester",
		characterVersion: "1.0",
		characterBook: primaryBook,
		extensions: { worldbooks: ["ExtraLore"] },
	};

	const preset: Preset = {
		id: "preset-1",
		name: "DefaultPreset",
		temperature: 0.7,
		promptBlocks: [],
	};

	const regexScript: RegexScript = {
		id: "rx-1",
		scriptName: "Wrap Status",
		findRegex: "/\\[HP:(\\d+)\\]/g",
		replaceString: "<hp>$1</hp>",
		trimStrings: [],
		placement: ["ai_output"],
		disabled: false,
		markdownOnly: false,
		promptOnly: false,
		runOnEdit: true,
		substituteRegex: 0,
	};

	const generateMock = vi.fn(async (config, mode) => {
		return `[${mode}] ${config.user_input ?? "ok"}`;
	});

	const host = new InMemoryTavernHost({
		character,
		preset,
		regexScripts: [regexScript],
		userName: "Adventurer",
		generate: generateMock,
	});

	const helper = new TavernHelper(host);
	return { host, helper, generateMock };
}

describe("JS-Slash-Runner TavernHelper Runtime API", () => {
	it("supports chat message CRUD, range/negative indexing, swipes, and regex formatting", async () => {
		const { helper } = createHostFixture();
		expect(helper.getLastMessageId()).toBe(-1);

		await helper.createChatMessages([
			{ role: "assistant", message: "Greetings, traveler." },
			{ role: "user", message: "Hello Aria!" },
			{ role: "assistant", message: "Your [HP:90] is strong.", is_hidden: true },
		]);

		expect(helper.getLastMessageId()).toBe(2);
		expect(helper.getChatMessages("0-{{lastMessageId}}")).toHaveLength(3);
		expect(helper.getChatMessages(-1)[0].message).toBe("Your [HP:90] is strong.");
		expect(helper.getChatMessages("0-2", { role: "assistant", hide_state: "unhidden" })).toHaveLength(1);

		await helper.setChatMessages([{ message_id: 1, message: "Edited greeting", data: { mood: "happy" } }]);
		const edited = helper.getChatMessages(1, { include_swipes: true })[0];
		expect(edited.message).toBe("Edited greeting");
		expect(edited.data.mood).toBe("happy");
		expect(edited.swipes).toEqual(["Edited greeting"]);

		const formatted = helper.formatAsTavernRegexedString("Status [HP:90]", "ai_output");
		expect(formatted).toBe("Status <hp>90</hp>");

		await helper.deleteChatMessages([0, 2]);
		expect(helper.getChatMessages()).toHaveLength(1);
		expect(helper.getChatMessages(0)[0].message).toBe("Edited greeting");
	});

	it("supports scoped variables CRUD across global, character, preset, chat, and message scopes", async () => {
		const { helper } = createHostFixture();
		await helper.createChatMessages([{ role: "assistant", message: "Turn 0" }]);

		helper.replaceVariables({ theme: "dark" }, { type: "global" });
		expect(helper.getVariables({ type: "global" })).toEqual({ theme: "dark" });

		helper.insertOrAssignVariables({ stats: { hp: 100, mp: 20 } }, { type: "chat" });
		helper.updateVariablesWith(
			(vars) => {
				(vars.stats as Record<string, number>).hp -= 25;
			},
			{ type: "chat" },
		);
		expect((helper.getVariables().stats as Record<string, number>).hp).toBe(75);

		const delResult = helper.deleteVariable("stats.mp", { type: "chat" });
		expect(delResult.delete_occurred).toBe(true);
		expect((helper.getVariables().stats as Record<string, unknown>).mp).toBeUndefined();

		helper.insertOrAssignVariables({ turnNote: "secret" }, { type: "message", message_id: 0 });
		expect(helper.getVariables({ type: "message", message_id: 0 })).toEqual({ turnNote: "secret" });
	});

	it("supports worldbook / lorebook CRUD and character/preset inspection", () => {
		const { helper } = createHostFixture();
		expect(helper.getWorldbookNames()).toContain("PrimaryLore");
		expect(helper.getCharWorldbookNames()).toEqual({ primary: "PrimaryLore", additional: ["ExtraLore"] });

		const created = helper.createLorebookEntries("PrimaryLore", [{ uid: "e-2", keys: ["shield"], content: "Aegis" }]);
		expect(created).toHaveLength(1);
		expect(helper.getLorebookEntries("PrimaryLore")).toHaveLength(2);

		helper.setLorebookEntries("PrimaryLore", [{ uid: "e-2", content: "Aegis of Dawn" }]);
		expect(helper.getWorldbook("PrimaryLore").find((e) => e.uid === "e-2")?.content).toBe("Aegis of Dawn");

		const del = helper.deleteLorebookEntries("PrimaryLore", ["e-1"]);
		expect(del.delete_occurred).toBe(true);
		expect(del.worldbook).toHaveLength(1);

		expect(helper.getCharacter()?.name).toBe("Aria");
		expect(helper.getPreset()?.name).toBe("DefaultPreset");
		expect(helper.getPresetNames()).toEqual(["DefaultPreset"]);
	});

	it("registers Tier 2 prompt injections into BEFORE_PROMPT_BUILD and supports uninjectPrompts", async () => {
		const { host, helper } = createHostFixture();
		const injected = helper.injectPrompts([
			{ id: "hud-1", role: "system", content: "Render compact HUD.", position: "in_chat", depth: 0 },
		]);
		expect(injected[0].tier).toBe(2);

		const payload = await host.eventBus.emit("BEFORE_PROMPT_BUILD", {
			sessionId: host.getSession().id,
			variables: host.getVariables(),
			dynamicInjections: [],
		});
		expect(payload.dynamicInjections).toHaveLength(1);
		expect(payload.dynamicInjections[0].content).toBe("Render compact HUD.");

		helper.uninjectPrompts(["hud-1"]);
		expect(helper.getInjectedPrompts()).toHaveLength(0);
	});

	it("bridges events, substitudeMacros, piped triggerSlash commands, and generate/generateRaw", async () => {
		const { helper, generateMock } = createHostFixture();
		const received: unknown[] = [];

		helper.eventOn(tavern_events.MESSAGE_SENT, (id) => {
			received.push(`sent:${id}`);
		});
		helper.eventOnce("custom_ping", (val) => {
			received.push(`once:${val}`);
		});

		await helper.eventEmit("custom_ping", 1);
		await helper.eventEmit("custom_ping", 2);
		expect(received).toEqual(["once:1"]);

		// substitudeMacros (exact spelling) + alias
		expect(helper.substitudeMacros("Hi {{user}}, I am {{char}} (last={{lastMessageId}})")).toBe(
			"Hi Adventurer, I am Aria (last=-1)",
		);
		expect(helper.substituteMacros("{{char}}")).toBe("Aria");

		// triggerSlash with pipes
		const pipeOut = await helper.triggerSlash(
			"/setvar key=gold 50 | /addvar key=gold 25 | /getvar gold | /let key=total {{pipe}} | /echo Gold={{var::total}}",
		);
		expect(pipeOut).toBe("Gold=75");
		expect(helper.getVariables().gold).toBe(75);

		await helper.triggerSlash('/send Hello from slash | /inject id=s1 "Injected via slash"');
		expect(helper.getChatMessages()).toHaveLength(1);
		expect(helper.getInjectedPrompts()[0].content).toBe("Injected via slash");
		expect(received).toContain("sent:0");

		await helper.triggerSlash("/flushinject s1");
		expect(helper.getInjectedPrompts()).toHaveLength(0);

		// generate & generateRaw
		const genNormal = await helper.generate({ user_input: "Advance plot", should_stream: false });
		const genRaw = await helper.generateRaw({ user_input: "Raw call", ordered_prompts: ["chat_history"] });
		expect(genNormal).toBe("[normal] Advance plot");
		expect(genRaw).toBe("[raw] Raw call");
		expect(generateMock).toHaveBeenCalledTimes(2);

		helper.dispose();
	});
});
