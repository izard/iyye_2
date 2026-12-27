// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { readJsonBody } from "../src/models/openai-http.ts";

test("a pass-through's request body: a JSON object, or an answer that says why not (never silence)", async () => {
	const server = createServer(async (req, res) => {
		const body = await readJsonBody(req, res);
		if (body) res.end(JSON.stringify(body));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const send = async (body: string) => {
		const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {
			method: "POST",
			body,
			signal: AbortSignal.timeout(5000),
		});
		return { status: res.status, text: await res.text() };
	};
	try {
		assert.deepEqual(await send('{"a":1}'), { status: 200, text: '{"a":1}' });
		for (const bad of ["{", "null", "3", ""]) assert.equal((await send(bad)).status, 400, bad);
		assert.match((await send("{")).text, /body must be JSON/);
	} finally {
		server.close();
	}
});
