import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
	extractIframeBlocks,
	generateIframeClientShim,
	IframeRpcHost,
	InMemoryTavernHost,
	type PostMessageTarget,
	TavernHelper,
	wrapIframeHtml,
} from "../src/index.ts";

describe("Sandboxed Iframe RPC Bridge & HTML Block Extractor", () => {
	it("executes a full round-trip between generated client shim and IframeRpcHost including event push", async () => {
		const host = new InMemoryTavernHost({ userName: "Alice" });
		const helper = new TavernHelper(host);
		helper.insertOrAssignVariables({ hp: 88, location: "Tavern" });

		const rpcHost = new IframeRpcHost(helper);

		// Simulate an isolated iframe window inside node:vm
		const iframeMessageListeners: Array<(evt: { data: unknown }) => void> = [];
		const iframeTarget: PostMessageTarget = {
			postMessage(message: unknown) {
				for (const listener of iframeMessageListeners) {
					listener({ data: message });
				}
			},
		};
		rpcHost.registerTarget("iframe-1", iframeTarget);

		const fakeWindow: Record<string, unknown> = {
			addEventListener(type: string, fn: (evt: { data: unknown }) => void) {
				if (type === "message") iframeMessageListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					void rpcHost.handleMessage(msg, iframeTarget, { targetId: "iframe-1" });
				},
			},
		};

		const iframeCtx = vm.createContext({
			window: fakeWindow,
			Map,
			Array,
			Promise,
			Error,
			Date,
			setTimeout,
			clearTimeout,
		});

		// Install the generated zero-dependency client shim inside the simulated iframe
		vm.runInContext(generateIframeClientShim(), iframeCtx);

		// Verify window.TavernHelper and global aliases work via postMessage Promises
		const vars = await vm.runInContext("window.getVariables()", iframeCtx);
		expect(vars).toEqual({ hp: 88, location: "Tavern" });

		const macroResult = await vm.runInContext('window.TavernHelper.substitudeMacros("Hello {{user}}")', iframeCtx);
		expect(macroResult).toBe("Hello Alice");

		const slashResult = await vm.runInContext('window.triggerSlash("/setvar key=hp 99 | /getvar hp")', iframeCtx);
		expect(slashResult).toBe("99");
		expect(helper.getVariables().hp).toBe("99");

		// Test host -> iframe event push via eventOn
		const eventPromise = vm.runInContext(
			`new Promise((resolve) => {
				window.eventOn("status_changed", (payload) => resolve(payload));
			})`,
			iframeCtx,
		);
		// Wait a tick for __subscribeEvent RPC to settle
		await new Promise((r) => setTimeout(r, 10));
		await helper.eventEmit("status_changed", { hp: 99, status: "buffed" });
		await expect(eventPromise).resolves.toEqual({ hp: 99, status: "buffed" });

		rpcHost.dispose();
		helper.dispose();
	});

	it("rejects non-allowlisted RPC methods and disallowed origins for security", async () => {
		const host = new InMemoryTavernHost();
		const helper = new TavernHelper(host);
		const rpcHost = new IframeRpcHost(helper, {
			allowedOrigins: ["null"],
		});

		const posted: unknown[] = [];
		const target: PostMessageTarget = {
			postMessage(msg) {
				posted.push(msg);
			},
		};

		// Attempt to call `dispose` (not in allowlist)
		const deniedMethod = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-1", method: "dispose", args: [] },
			target,
			{ origin: "null" },
		);
		expect(deniedMethod?.error?.code).toBe("METHOD_NOT_ALLOWED");

		// Attempt prototype escape method
		const deniedProto = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-2", method: "constructor", args: [] },
			target,
			{ origin: "null" },
		);
		expect(deniedProto?.error?.code).toBe("METHOD_NOT_ALLOWED");

		// Attempt disallowed origin
		const deniedOrigin = await rpcHost.handleMessage(
			{ __piStRpc: true, id: "req-3", method: "getVariables", args: [] },
			target,
			{ origin: "https://evil.example" },
		);
		expect(deniedOrigin?.error?.code).toBe("ORIGIN_DENIED");
		expect(posted).toHaveLength(3);
	});

	it("extracts fenced ```html, raw <html>, and @@iframe blocks and wraps them with the client shim", () => {
		const msgWithFencedAndRaw = [
			"Here is your status widget:",
			"```html",
			"<div id='hud'>HP: 100</div><script>getVariables()</script>",
			"```",
			"And a full document:",
			"<!DOCTYPE html><html><head><title>Map</title></head><body>Map UI</body></html>",
		].join("\n");

		const extracted = extractIframeBlocks(msgWithFencedAndRaw);
		expect(extracted.blocks).toHaveLength(2);
		expect(extracted.blocks[0].source).toBe("fenced_html");
		expect(extracted.blocks[1].source).toBe("raw_html");
		expect(extracted.textWithPlaceholders).toContain("<!--PI_ST_IFRAME:iframe-block-1-->");
		expect(extracted.textWithPlaceholders).toContain("<!--PI_ST_IFRAME:iframe-block-2-->");

		const decorated = extractIframeBlocks("@@iframe height=300\n<div>Status Bar</div>");
		expect(decorated.blocks).toHaveLength(1);
		expect(decorated.blocks[0].source).toBe("decorator_iframe");
		expect(decorated.blocks[0].iframeOptions).toBe("height=300");

		const wrapped = wrapIframeHtml(extracted.blocks[1].html);
		expect(wrapped).toContain("window.TavernHelper = helper;");
		expect(wrapped).toContain("<title>Map</title>");
	});
});
