// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * Reasoning depths (owner decision 2026-12-04): a model whose template knows depths (registry
 * `reasoning_effort`, e.g. Qwen4: off, low, high, xhigh) gets the depth on every request, the owner sets it per
 * selection with `/think`, and a model without depths keeps its registry default.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { createLocalModelRuntime, outputCap, thinkingLevelFor } from "../src/integration/pi/runtime.ts";
import { PiConversations, RECOVERY_NOTE_EMPTY } from "../src/integration/pi/sessions.ts";
import { handleOwnerCommand, isKnownCommand } from "../src/kernel/commands.ts";
import { silentLogger } from "../src/log.ts";
import { RouterClient } from "../src/models/client.ts";
import { renderPreset } from "../src/models/preset.ts";
import { loadRegistry, parseRegistry, type Registry, RegistryError } from "../src/models/registry.ts";
import type { RouterProcess } from "../src/models/router.ts";
import { thinkCommand } from "../src/models/thinking-depth.ts";
import { openDb } from "../src/state/db.ts";
import { getThinkingDepth, setSelectedModel } from "../src/state/models.ts";
import { fakeRouterProcess, freePort, type Sandbox, sandbox, waitFor } from "./model-helpers.ts";

const QWEN4_DEPTHS = { off: "off", low: "low", high: "high", xhigh: "xhigh" };
const base = (models: unknown[]) => ({ models_dir: "/m", models });
const model = (o: Record<string, unknown> = {}) => ({
	name: "a",
	file: "a.gguf",
	ram_required_gb: 1,
	startup_s: 1,
	...o,
});

test("registry: reasoning_effort names the template's depths; thinking may be one of them", () => {
	const r = parseRegistry(base([model({ thinking: "low", reasoning_effort: QWEN4_DEPTHS })]), "/");
	assert.equal(r.models[0]!.thinking, "low");
	assert.deepEqual(r.models[0]!.reasoningEffort, QWEN4_DEPTHS);
	assert.equal(parseRegistry(base([model({ thinking: "on" })]), "/").models[0]!.thinking, "medium");
	assert.equal(parseRegistry(base([model()]), "/").models[0]!.reasoningEffort, undefined);
	const bad: [Record<string, unknown>, RegExp][] = [
		[{ thinking: "high" }, /needs reasoning_effort/],
		[{ thinking: "medium", reasoning_effort: QWEN4_DEPTHS }, /one of reasoning_effort's depths/],
		[{ thinking: "on", reasoning_effort: QWEN4_DEPTHS }, /"on" is "medium", which reasoning_effort lacks/],
		[{ reasoning_effort: { off: "off" } }, /names no depth but "off"/],
		[{ reasoning_effort: { max: "max" } }, /unknown depth "max"/],
		[{ reasoning_effort: { low: "lo w" } }, /invalid characters/],
	];
	for (const [o, re] of bad)
		assert.throws(
			() => parseRegistry(base([model(o)]), "/"),
			(e: Error) => e instanceof RegistryError && re.test(e.message),
		);
});

test("the turn's level: the owner's depth only when the model's template knows it, else the registry default", () => {
	const reg: Registry = parseRegistry(
		base([
			model({ name: "q4", thinking: "low", reasoning_effort: QWEN4_DEPTHS }),
			model({ name: "g", file: "g.gguf", thinking: "on" }),
			model({ name: "plain", file: "p.gguf" }),
		]),
		"/",
	);
	assert.equal(thinkingLevelFor(reg, "q4"), "low");
	assert.equal(thinkingLevelFor(reg, "q4", "xhigh"), "xhigh");
	assert.equal(thinkingLevelFor(reg, "q4", "off"), "off");
	assert.equal(thinkingLevelFor(reg, "q4", "medium"), "low", "a depth the template does not name");
	assert.equal(thinkingLevelFor(reg, "g", "high"), "medium", "a model without depths keeps its default");
	assert.equal(thinkingLevelFor(reg, "plain", "high"), "off");
	assert.equal(thinkingLevelFor(reg, "missing", "high"), "off");
	const q4 = reg.models[0]!;
	assert.equal(outputCap({ c: 65536 }, q4), 16_384, "a model that may think gets room for it");
	assert.equal(outputCap({ c: 65536 }, { ...q4, thinking: "off" }), 16_384, "even when its default is off");
	assert.equal(outputCap({ c: 65536 }, reg.models[2]!), 4096);
});

test("/think: shows each selection, sets a depth the model knows, refuses one it does not, and goes back to default", async () => {
	const reg: Registry = parseRegistry(
		base([
			model({ name: "q4", thinking: "low", reasoning_effort: QWEN4_DEPTHS }),
			model({ name: "g", file: "g.gguf" }),
		]),
		"/",
	);
	const db = openDb(":memory:");
	const at = "2026-12-04T19:00:00.000Z";
	setSelectedModel(db, "web", "q4", "owner_web", at);
	setSelectedModel(db, "telegram", "q4", "owner_web", at);
	setSelectedModel(db, "background", "g", "owner_web", at);
	const think = (args: string) => thinkCommand(args ? args.split(" ") : [], "owner_web", { db, registry: reg });

	assert.match(think(""), /web: q4 at low \(the model's default\); accepts off, low, high, xhigh/);
	assert.match(think(""), /background: g at off \(the model's default\); no reasoning depths/);

	assert.match(think("high"), /web: q4 now thinks at high[\s\S]*telegram: q4 now thinks at high/);
	assert.equal(getThinkingDepth(db, "web"), "high");
	assert.equal(getThinkingDepth(db, "background"), null, "no selection named: both chat channels only");

	assert.match(think("xhigh telegram"), /telegram: q4 now thinks at xhigh/);
	assert.equal(getThinkingDepth(db, "web"), "high");
	assert.equal(getThinkingDepth(db, "telegram"), "xhigh");

	assert.match(think("medium web"), /q4 has no depth medium; it accepts off, low, high, xhigh/);
	assert.equal(getThinkingDepth(db, "web"), "high", "a refused depth changes nothing");

	assert.match(
		think("high background"),
		/depth high kept; g has no reasoning depths, so it stays at its default \(off\)/,
	);
	assert.match(think(""), /background: g at off \(your choice high waits: this model has no such depth\)/);

	assert.match(think("default web"), /web: back to the model's default \(q4: low\)/);
	assert.equal(getThinkingDepth(db, "web"), null);

	for (const wrong of ["deep", "high sms", "high web extra"]) assert.match(think(wrong), /^usage: \/think/);

	assert.ok(isKnownCommand("/think high"));
	const viaCommands = await handleOwnerCommand("/think low web", {
		db,
		issuer: "owner_web",
		models: {} as never,
		thinking: { command: (args, issuer) => thinkCommand(args, issuer, { db, registry: reg }) },
	});
	assert.match(viaCommands.reply, /web: q4 now thinks at low/);
});

describe("depths on the wire (fake router)", () => {
	const sb: Sandbox = sandbox();
	let router: RouterProcess;
	const requestsFile = join(sb.stateDir, "fake-router-requests.jsonl");
	const requests = () =>
		existsSync(requestsFile)
			? readFileSync(requestsFile, "utf8")
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l) as { max_tokens?: number; chat_template_kwargs?: Record<string, unknown> })
			: [];

	before(async () => {
		const raw = JSON.parse(readFileSync(sb.registryPath, "utf8"));
		const q = raw.models.find((m: { name: string }) => m.name === "small-2");
		q.thinking = "low";
		q.reasoning_effort = QWEN4_DEPTHS;
		writeFileSync(sb.registryPath, JSON.stringify(raw));
		sb.registry = loadRegistry(sb.registryPath);
		writeFileSync(join(sb.stateDir, "models.ini"), renderPreset(sb.registry));
		router = fakeRouterProcess(sb, await freePort());
		await router.start();
		const client = new RouterClient(router.url);
		for (const m of ["small", "small-2"]) await client.load(m);
		await waitFor(async () => {
			const s = await client.listModels();
			return s.get("small")?.value === "loaded" && s.get("small-2")?.value === "loaded";
		});
	});
	after(async () => {
		await router.stop();
		sb.cleanup();
	});
	beforeEach(() => rmSync(requestsFile, { force: true }));

	async function conversations() {
		const db = openDb(":memory:");
		const conv = new PiConversations({
			db,
			runtime: await createLocalModelRuntime({ routerUrl: router.url, registry: sb.registry }),
			thinkingLevel: (m, depth) => thinkingLevelFor(sb.registry, m, depth ? getThinkingDepth(db, depth) : null),
			stateDir: sb.stateDir,
			identity: "You are Iyye.",
			log: silentLogger,
		});
		return { db, conv };
	}
	const owner = { kind: "owner" as const, channel: "web" as const };

	test("the default depth, the owner's depth from the next turn, and off as the template's own off", async () => {
		const { db, conv } = await conversations();
		await conv.turn({ scope: "d", view: owner, model: "small-2", text: "hi", depth: "web" });
		assert.deepEqual(requests().at(-1)!.chat_template_kwargs, { enable_thinking: true, reasoning_effort: "low" });
		assert.equal(requests().at(-1)!.max_tokens, 2048, "the thinking output cap");

		thinkCommand(["xhigh", "web"], "owner_web", { db, registry: sb.registry });
		await conv.turn({ scope: "d", view: owner, model: "small-2", text: "again", depth: "web" });
		assert.deepEqual(requests().at(-1)!.chat_template_kwargs, { enable_thinking: true, reasoning_effort: "xhigh" });

		thinkCommand(["off", "web"], "owner_web", { db, registry: sb.registry });
		await conv.turn({ scope: "d", view: owner, model: "small-2", text: "quick", depth: "web" });
		assert.deepEqual(requests().at(-1)!.chat_template_kwargs, { enable_thinking: false, reasoning_effort: "off" });

		// Another selection's depth does not reach this one.
		thinkCommand(["high", "telegram"], "owner_web", { db, registry: sb.registry });
		await conv.turn({ scope: "b", view: owner, model: "small-2", text: "hi", depth: "background" });
		assert.deepEqual(requests().at(-1)!.chat_template_kwargs, { enable_thinking: true, reasoning_effort: "low" });
		await conv.disposeAll();
	});

	test("a model without depths gets no reasoning_effort, whatever the owner chose", async () => {
		const { db, conv } = await conversations();
		thinkCommand(["high", "web"], "owner_web", { db, registry: sb.registry });
		await conv.turn({ scope: "p", view: owner, model: "small", text: "hi", depth: "web" });
		assert.deepEqual(requests().at(-1)!.chat_template_kwargs, { enable_thinking: false });
		await conv.disposeAll();
	});

	test("a recovery request with thinking off drops the depth, which the template would refuse beside it", async () => {
		const { conv } = await conversations();
		const r = await conv.turn({ scope: "r", view: owner, model: "small-2", text: "x [[empty]]", depth: "web" });
		assert.ok(r.ok && r.text === `echo: ${RECOVERY_NOTE_EMPTY}`, JSON.stringify(r));
		const [first, recovery] = requests();
		assert.deepEqual(first!.chat_template_kwargs, { enable_thinking: true, reasoning_effort: "low" });
		assert.deepEqual(recovery!.chat_template_kwargs, { enable_thinking: false });
		await conv.disposeAll();
	});
});
