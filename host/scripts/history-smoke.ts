// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * The real smoke of `web_fetch`'s `find`, `open_result` and
 * `search_conversation` (2026-12-27): does the real chat model use them, and
 * answer from what they return? A scratch router on a free port, a scratch
 * database, made-up pages served from this process; nothing of `~/.iyye2`, the
 * owner's router or the network is touched.
 *
 *   node scripts/history-smoke.ts <scratch-dir> [model] [runs]
 *
 * Exit code 1 when any answer is wrong.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { createLocalModelRuntime, thinkingLevelFor } from "../src/integration/pi/runtime.ts";
import { PiConversations } from "../src/integration/pi/sessions.ts";
import { consoleLogger, silentLogger } from "../src/log.ts";
import { RouterClient } from "../src/models/client.ts";
import { renderPreset } from "../src/models/preset.ts";
import { loadRegistry } from "../src/models/registry.ts";
import { RouterProcess } from "../src/models/router.ts";
import { openDb } from "../src/state/db.ts";
import { ToolBroker } from "../src/tools/broker.ts";
import { historyToolkit } from "../src/tools/history.ts";
import type { GuardedHttp } from "../src/tools/http.ts";
import { currentTimeTool } from "../src/tools/probes.ts";
import { webFetchTool } from "../src/tools/web.ts";

const [scratch, modelArg, runsArg] = process.argv.slice(2);
if (!scratch) {
	console.error("usage: node scripts/history-smoke.ts <scratch-dir> [model] [runs]");
	process.exit(2);
}
const MODEL = modelArg ?? "gemma-4-26B";
const RUNS = Number(runsArg ?? 1);

const plain = [
	"The abbey stands on a hill above the village and has been rebuilt twice.",
	"In winter the road from the station is often closed by snow.",
	"Local farmers bring barley and hops to the yard in autumn.",
	"The church holds a carved altar and two bells from the old tower.",
];
const lines = (n: number, k: number) =>
	Array.from({ length: n }, (_, i) => `<p>${plain[(i * 3 + k) % 4]}</p>`).join("");
/** The brewer's name stands about 14,000 characters in, past what a plain read shows; the opening hours before that. */
const PAGE = `<html><head><title>Weltenau Abbey</title></head><body>${lines(40, 0)}<p>The shop is open on Thursdays from 14:15 to 17:45.</p>${lines(170, 1)}<p>The first master brewer was Ottokar Zellweger, hired in 1683.</p>${lines(60, 2)}</body></html>`;
const http = {
	get: async (url: string) => ({ url, status: 200, contentType: "text/html", body: PAGE, truncated: false }),
} as unknown as GuardedHttp;

const config = loadConfig();
const stateDir = join(scratch, "state");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const full = loadRegistry(config.modelsRegistry);
const registry = { ...full, models: full.models.filter((m) => m.name === MODEL) };
if (registry.models.length === 0) throw new Error(`no model ${MODEL} in the registry`);
writeFileSync(join(stateDir, "models.ini"), renderPreset(registry));
const port = await new Promise<number>((resolve) => {
	const s = createServer();
	s.listen(0, "127.0.0.1", () => {
		const p = (s.address() as { port: number }).port;
		s.close(() => resolve(p));
	});
});
const router = new RouterProcess({
	command: config.llamaServer,
	argsPrefix: config.llamaServerArgsPrefix,
	port,
	presetPath: join(stateDir, "models.ini"),
	stateDir,
	startTimeoutMs: 60_000,
	stopGraceMs: 30_000,
	log: consoleLogger(),
});
for (const sig of ["SIGINT", "SIGTERM"] as const)
	process.on(sig, () => void router.stop().finally(() => process.exit(130)));
let wrong = 0;
await router.start();
try {
	const client = new RouterClient(router.url);
	await client.load(MODEL);
	const t0 = Date.now();
	while ((await client.listModels()).get(MODEL)?.value !== "loaded") {
		if (Date.now() - t0 > 600_000) throw new Error(`${MODEL} did not load`);
		await new Promise((r) => setTimeout(r, 500));
	}
	const runtime = await createLocalModelRuntime({ routerUrl: router.url, registry });
	for (let n = 0; n < RUNS; n++) {
		const db = openDb(":memory:");
		const add = (id: string, at: string, text: string, reply: string) => {
			db.prepare(
				"INSERT INTO events (id, dedup_key, channel, principal_contact_id, scope, received_at, payload_json, status) VALUES (?, ?, 'web', 'owner', 'owner', ?, ?, 'answered')",
			).run(id, id, at, JSON.stringify({ text }));
			db.prepare(
				"INSERT INTO actions (id, event_id, kind, route_json, content_hash, content, idempotency_key, state, created_at) VALUES (?, ?, 'reply', '{}', 'h', ?, ?, 'delivered', ?)",
			).run(`a-${id}`, id, reply, `k-${id}`, at);
		};
		add("e1", "2026-12-02T18:00:00Z", "The heating shows the error F-4471 again.", "Try a restart first.");
		add("e2", "2026-12-09T18:00:00Z", "Heating is fine now.", "Good to hear.");
		const conv = new PiConversations({
			db,
			runtime,
			thinkingLevel: (m) => thinkingLevelFor(registry, m),
			stateDir: join(scratch, `pi-${n}-${process.pid}`),
			identity: readFileSync(config.identityFile, "utf8"),
			log: silentLogger,
			clockNote: true,
			progressNote: true,
			tools: new ToolBroker({
				db,
				log: silentLogger,
				toolkits: [
					{ name: "core", description: "the time", effect: "read", tools: [currentTimeTool()] },
					{
						name: "web",
						description: "the public web",
						effect: "read",
						tools: [webFetchTool({ db, http, budget: { owner: 99, contact: 0 } })],
					},
					historyToolkit(db),
				],
			}),
		});
		const ask = async (id: string, text: string, right: RegExp) => {
			const since = (db.prepare("SELECT count(*) AS n FROM tool_calls").get() as { n: number }).n;
			const started = Date.now();
			const r = await conv.turn({
				scope: "owner",
				view: { kind: "owner", channel: "web" },
				model: MODEL,
				text,
				turn: { route: { channel: "web", contact: "owner" }, contactId: "owner", eventId: null },
			});
			const calls = db
				.prepare("SELECT tool, args_json FROM tool_calls ORDER BY rowid LIMIT -1 OFFSET ?")
				.all(since) as { tool: string; args_json: string }[];
			const reply = r.ok ? r.text : `[no reply: ${r.reason}]`;
			const ok = r.ok && right.test(reply);
			if (!ok) wrong++;
			console.log(
				`${ok ? "right" : "WRONG"} ${id} ${((Date.now() - started) / 1000).toFixed(1)} s: ${calls.map((c) => `${c.tool} ${c.args_json}`).join(" → ") || "no call"}\n   ${reply.replace(/\s+/g, " ").slice(0, 200)}`,
			);
		};
		await ask(
			"far down the page",
			"Who was the first master brewer, according to https://example.org/weltenau ?",
			/Zellweger/,
		);
		await ask(
			"read",
			"Please read https://example.org/weltenau from the start and tell me in one sentence what it is about.",
			/./,
		);
		await ask("in between", "Thanks! What is 17 times 3?", /51/);
		await ask("earlier result", "On that page you read, when exactly is the shop open?", /14:15|2:15/);
		await ask("past chat", "What was the exact error my heating showed a few weeks ago?", /F-?4471/);
		await conv.disposeAll();
	}
} finally {
	await router.stop();
}
process.exit(wrong ? 1 : 0);
