// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { composeDaySummary } from "../src/kernel/day-summary.ts";
import { completeOnce } from "../src/models/complete.ts";
import { openDb } from "../src/state/db.ts";
import { routerVoice } from "../src/voice/prompt.ts";

test("one completion: sampling only when given, and a day summary cut off at its limit is never sent", async () => {
	const seen: Record<string, unknown>[] = [];
	let finish = "stop";
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const c of req) raw += c;
		seen.push(JSON.parse(raw));
		res.end(JSON.stringify({ choices: [{ message: { content: "A quiet day." }, finish_reason: finish }] }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const db = openDb(":memory:");
	try {
		const w = { from: "2026-10-10T00:00:00.000Z", to: "2026-10-11T00:00:00.000Z" } as Parameters<
			typeof composeDaySummary
		>[1];
		const summary = () =>
			composeDaySummary(db, w, {
				complete: (system, user) => completeOnce(url, { model: "m", system, user, maxTokens: 400 }),
			});
		await summary();
		assert.equal(seen[0]!.max_tokens, 400);
		assert.ok(!("temperature" in seen[0]!) && !("repeat_penalty" in seen[0]!), "the registry's sampling");
		assert.deepEqual(seen[0]!.chat_template_kwargs, { enable_thinking: false });
		finish = "length";
		const cut = await summary();
		assert.equal(cut.source, "digest");
		assert.equal(cut.problem, "the model did not answer");
		await assert.rejects(routerVoice(url)("m", "s", "u", 60, new AbortController().signal), /cut off at 60 tokens/);
		assert.equal(seen[2]!.temperature, 0.3);
		assert.equal(seen[2]!.repeat_penalty, 1);
	} finally {
		server.close();
		db.close();
	}
});
