// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/** 2026-12-27: passages of a long text, earlier results opened again, past chats word for word, a turn's progress. */

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ALWAYS_ON } from "../src/decisions/toolkit-selection.ts";
import { PROGRESS_PREFIX, progressLine, resultRef } from "../src/integration/pi/context.ts";
import { createLocalModelRuntime } from "../src/integration/pi/runtime.ts";
import { PiConversations } from "../src/integration/pi/sessions.ts";
import { silentLogger } from "../src/log.ts";
import { RouterClient } from "../src/models/client.ts";
import { renderPreset } from "../src/models/preset.ts";
import type { RouterProcess } from "../src/models/router.ts";
import { createContactWithBinding } from "../src/state/contacts.ts";
import { type Db, openDb } from "../src/state/db.ts";
import { addTombstone } from "../src/state/tombstones.ts";
import { type IyyeTool, NOT_EVIDENCE_NOTE, ToolBroker, type Toolkit } from "../src/tools/broker.ts";
import { HISTORY_TOOLKIT, historyToolkit, searchConversationTool } from "../src/tools/history.ts";
import { findPassages } from "../src/tools/passages.ts";
import { fakeRouterProcess, freePort, type Sandbox, sandbox, waitFor } from "./model-helpers.ts";

const FILLER = "Nothing of note happened in the town that year.\n".repeat(200);

test("passages: the phrase wherever it stands, any case and white space; whole words at both ends of a cut", () => {
	const text = `${FILLER}The Kloster\n Reutberg brewery was founded in 1677.\n${FILLER}`;
	const f = findPassages(text, "kloster reutberg", { maxChars: 4000 });
	assert.equal(f.how, "phrase");
	assert.equal(f.matches, 1);
	assert.equal(f.passages.length, 1);
	assert.match(f.passages[0]!.text, /founded in 1677/);
	assert.ok(f.passages[0]!.text.length < 900);
	assert.match(f.passages[0]!.text, /^Nothing of note/, "cut at a line");
	assert.equal(findPassages("a party in the park", "art", { maxChars: 100 }).how, "none", "a word's beginning only");
});

test("passages: without the phrase, the stretch with most of its words; inflected Russian; what is nowhere is named", () => {
	const text = `Пивоварня большая.\n${FILLER}Пивоварня монастыря Ройтберг основана в 1677 году.\n${FILLER}`;
	const f = findPassages(text, "год основания пивоварни Ройтберга zebra", { maxChars: 2000 });
	assert.equal(f.how, "words");
	assert.match(f.passages.map((p) => p.text).join("\n"), /1677/);
	assert.deepEqual(f.missing, ["zebra"]);
	assert.equal(findPassages(text, "zebra quagga", { maxChars: 2000 }).how, "none");
	assert.equal(findPassages(text, "  ", { maxChars: 2000 }).how, "none");
	assert.equal(findPassages("все ёлки", "елки", { maxChars: 100 }).how, "phrase");
	assert.equal(findPassages("我們在柏林住了三年", "柏林", { maxChars: 100 }).how, "phrase");
});

test("passages: many places stay within the room, in the text's order, never overlapping", () => {
	const text = Array.from({ length: 300 }, (_, i) => `line ${i}: the beer is good and the weather is fine`).join("\n");
	const f = findPassages(text, "beer", { maxChars: 3000 });
	assert.equal(f.matches, 300);
	assert.ok(f.passages.reduce((n, p) => n + p.end - p.start, 0) <= 3000);
	for (let i = 1; i < f.passages.length; i++) assert.ok(f.passages[i]!.start >= f.passages[i - 1]!.end);
	const one = findPassages(`beer ${"x".repeat(5000)}`, "beer", { maxChars: 300 });
	assert.ok(one.passages[0]!.text.length <= 300);
});

function chat(db: Db, o: { id: string; scope: string; at: string; text: string; reply: string; state?: string }) {
	const web = o.scope === "owner";
	db.prepare(
		"INSERT INTO events (id, dedup_key, channel, principal_contact_id, scope, received_at, payload_json, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'answered')",
	).run(
		o.id,
		o.id,
		web ? "web" : "telegram",
		web ? "owner" : o.scope.slice("contact:".length),
		o.scope,
		o.at,
		JSON.stringify(web ? { text: o.text } : { message: { text: o.text } }),
	);
	db.prepare(
		"INSERT INTO actions (id, event_id, kind, route_json, content_hash, content, idempotency_key, state, created_at) VALUES (?, ?, 'reply', '{}', 'h', ?, ?, ?, ?)",
	).run(`a-${o.id}`, o.id, o.reply, `k-${o.id}`, o.state ?? "delivered", o.at);
}

test("search_conversation: the reader's own chats only, delivered replies only, nothing about a forgotten person", async () => {
	const db = openDb(":memory:");
	for (const [id, name] of [
		["c-julia", "Julia"],
		["c-bob", "Bob"],
	])
		createContactWithBinding(db, {
			id: id!,
			displayName: name!,
			channel: "telegram",
			externalId: id!,
			verifiedBy: "first_contact",
			at: "2026-10-01T00:00:00Z",
		});
	chat(db, {
		id: "e1",
		scope: "owner",
		at: "2026-10-05T10:00:00Z",
		text: "The boiler's code is <E 119>",
		reply: "Noted.",
	});
	chat(db, {
		id: "e2",
		scope: "owner",
		at: "2026-10-06T10:00:00Z",
		text: "Julia likes the Boiler Room",
		reply: "Good to know.",
	});
	chat(db, {
		id: "e3",
		scope: "contact:c-julia",
		at: "2026-10-07T10:00:00Z",
		text: "my boiler is cold",
		reply: "Sorry!",
	});
	chat(db, {
		id: "e4",
		scope: "owner",
		at: "2026-10-08T10:00:00Z",
		text: "and the boiler?",
		reply: "never sent",
		state: "unknown",
	});
	chat(db, { id: "now", scope: "owner", at: "2026-10-09T10:00:00Z", text: "what was the boiler code", reply: "…" });
	const tool = searchConversationTool(db);
	const owner = {
		scope: "owner",
		principal: "owner" as const,
		turn: { eventId: "now", contactId: "owner", route: { channel: "web" as const, contact: "owner" as const } },
	};
	const ask = (words: string, ctx: Parameters<typeof tool.run>[1] = owner) => tool.run({ words }, ctx, undefined);

	const all = await ask("boiler");
	assert.match(all, /2 exchanges have these words/);
	assert.match(all, /They wrote: The boiler's code is ‹E 119›\nYou replied: Noted\./, "quoted, brackets neutralised");
	assert.doesNotMatch(all, /my boiler is cold/, "a contact's chat is not the owner's");
	assert.doesNotMatch(
		all,
		/never sent|what was the boiler code/,
		"an unconfirmed reply and the question itself are out",
	);
	assert.match(await ask("code of my boiler"), /most of these words, not the exact phrase/);
	assert.match(await ask("submarine"), /^Nothing in your past chats/);

	const julia = { scope: "contact:c-julia", principal: "contact" as const };
	const hers = await ask("boiler", julia);
	assert.match(hers, /my boiler is cold/);
	assert.doesNotMatch(hers, /E 119|Boiler Room/);
	assert.match(await ask("boiler", { scope: "contact:c-bob", principal: "contact" }), /^Nothing/);
	assert.match(await ask("boiler", { scope: "iyye:x", principal: "iyye" }), /cannot be searched/);

	// The owner's words that name her go with her; what is said after `/forget` is found normally.
	addTombstone(db, "contact:c-julia", "2026-10-08T00:00:00Z", "owner");
	chat(db, {
		id: "e5",
		scope: "owner",
		at: "2026-10-08T12:00:00Z",
		text: "Julia is back, boiler fixed",
		reply: "Great.",
	});
	const later = await ask("boiler");
	assert.doesNotMatch(later, /Boiler Room/);
	assert.match(later, /E 119/);
	assert.match(later, /Julia is back/);
	assert.match(await ask("boiler", julia), /^Nothing/);
});

test("the progress line starts at the third call, counts down and closes", () => {
	assert.equal(progressLine({ used: 2, max: 8 }), null);
	assert.equal(progressLine({ used: 3, max: 8 }), "[Host: tool call 3 of at most 8 for this reply.]");
	assert.match(
		progressLine({ used: 6, max: 8 }, { tokens: 14_300, contextWindow: 65_536 })!,
		/6 of at most 8 .* fills 14k of 66k tokens\. Answer with what you have/,
	);
	assert.match(
		progressLine({ used: 8, max: 8 }, { tokens: null, contextWindow: 1 })!,
		/reply\. No calls are left: answer now\.\]$/,
	);
});

describe("in a conversation", () => {
	const sb: Sandbox = sandbox();
	let router: RouterProcess;
	let runtime: ModelRuntime;
	const requestsFile = join(sb.stateDir, "fake-router-requests.jsonl");
	type Request = { messages: { role: string; content: unknown; tool_call_id?: string }[] };
	const requests = () =>
		existsSync(requestsFile)
			? readFileSync(requestsFile, "utf8")
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l) as Request)
			: [];
	const toolTexts = (r: Request) => r.messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content));

	before(async () => {
		writeFileSync(join(sb.stateDir, "models.ini"), renderPreset(sb.registry));
		router = fakeRouterProcess(sb, await freePort());
		await router.start();
		const client = new RouterClient(router.url);
		await client.load("small");
		await waitFor(async () => (await client.listModels()).get("small")?.value === "loaded");
		runtime = await createLocalModelRuntime({ routerUrl: router.url, registry: sb.registry });
	});
	after(async () => {
		await router.stop();
		sb.cleanup();
	});

	const page: IyyeTool = {
		name: "page",
		label: "page",
		description: "a page",
		summary: "a page",
		parameters: Type.Object({}),
		run: async () => `A page: https://example.org\n${FILLER}The brewery dates from 1677.\n`,
	};
	const memory: IyyeTool = { ...page, name: "memory_search", run: async () => `Memory\n${FILLER}` };
	const owner = { kind: "owner", channel: "web" } as const;

	function build(o: { progress?: boolean; history?: boolean; maxCalls?: number } = {}) {
		rmSync(requestsFile, { force: true });
		const db = openDb(":memory:");
		const toolkits: Toolkit[] = [
			{ name: "core", description: "basics", effect: "read", tools: [page, memory] },
			...(o.history === false ? [] : [historyToolkit(db)]),
		];
		const conv = new PiConversations({
			db,
			runtime,
			stateDir: join(sb.stateDir, crypto.randomUUID()),
			identity: "You are Iyye.",
			log: silentLogger,
			progressNote: o.progress ?? false,
			tools: new ToolBroker({
				db,
				log: silentLogger,
				toolkits,
				...(o.maxCalls ? { maxCallsPerTurn: o.maxCalls } : {}),
			}),
		});
		const say = async (scope: string, text: string) => {
			const r = await conv.turn({ scope, view: owner, model: "small", text });
			assert.ok(r.ok, JSON.stringify(r));
			return requests().at(-1)!;
		};
		return { db, conv, say };
	}

	test("a stub names a ref; open_result reads that result again, by its parts, here and nowhere else", async () => {
		const { db, conv, say } = build();
		await say("owner", "[[tool:page]]");
		await say("owner", "[[tool:memory_search]]");
		const next = await say("owner", "hello");
		const stubs = toolTexts(next);
		const ref = /open_result, ref (r[0-9a-f]{6})/.exec(stubs[0]!)?.[1];
		assert.ok(ref, stubs[0]);
		assert.match(stubs[1]!, /call the tool again/, "memory is asked again, never reopened");

		const opened = toolTexts(await say("owner", `[[call:open_result|{"ref":"${ref}","find":"brewery"}]]`)).at(-1)!;
		assert.match(opened, /The page result r[0-9a-f]{6} from earlier/);
		assert.match(opened, /dates from 1677/);
		assert.ok(opened.length < 1500);
		const whole = toolTexts(await say("owner", `[[call:open_result|{"ref":"${ref}"}]]`)).at(-1)!;
		assert.match(whole, /more characters; use find/);
		// The memory result's own ref, as its stub would carry it if it could be opened.
		const file = conv.sessionFile("owner")!;
		const memoryResult = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l).message)
			.find((m) => m?.toolName === "memory_search");
		const memoryRef = resultRef(memoryResult);
		assert.match(
			toolTexts(await say("owner", `[[call:open_result|{"ref":"${memoryRef}"}]]`)).at(-1)!,
			/no earlier result/,
		);
		assert.match(
			toolTexts(await say("contact:other", `[[call:open_result|{"ref":"${ref}"}]]`)).at(-1)!,
			/no earlier result/,
			"another conversation's result cannot be opened",
		);

		const rows = db.prepare("SELECT outcome, result FROM tool_calls WHERE tool = 'open_result'").all() as {
			outcome: string;
			result: string;
		}[];
		assert.equal(rows.length, 4);
		assert.ok(
			rows.every((r) => r.outcome === "ok" && r.result === NOT_EVIDENCE_NOTE),
			"a repeat is not evidence",
		);
		await conv.disposeAll();
	});

	test("without the toolkit a stub does not name it", async () => {
		const { conv, say } = build({ history: false });
		await say("owner", "[[tool:page]]");
		assert.match(toolTexts(await say("owner", "hello"))[0]!, /call the tool again if you need its content/);
		await conv.disposeAll();
	});

	test("the progress line ends the third result and stays there, outside the record", async () => {
		const { db, conv, say } = build({ progress: true, maxCalls: 4 });
		await say("owner", "[[toolloop:page]]");
		const all = requests();
		const last = toolTexts(all.at(-1)!);
		assert.equal(last.length, 5, "four calls and the refused fifth");
		assert.deepEqual(
			last.map((t) => t.includes(PROGRESS_PREFIX)),
			[false, false, true, true, false],
		);
		assert.match(last[3]!, /No calls are left: answer now/);
		// Each request only adds to the one before it.
		for (let i = 1; i < all.length; i++)
			assert.deepEqual(all[i]!.messages.slice(0, all[i - 1]!.messages.length), all[i - 1]!.messages);
		const recorded = db.prepare("SELECT result FROM tool_calls").all() as { result: string }[];
		assert.ok(recorded.every((r) => !r.result.includes(PROGRESS_PREFIX)));
		await conv.disposeAll();
	});

	test("the toolkit is always declared", () => assert.ok(ALWAYS_ON.includes(HISTORY_TOOLKIT)));
});
