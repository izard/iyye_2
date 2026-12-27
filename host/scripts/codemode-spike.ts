// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * A spike, not a feature (2026-12-27; after Freehand and JAZ): would Pi's
 * `codemode` help Iyye's local models? The model writes a short JavaScript
 * that calls several tools, and only what the script returns reaches it.
 * Nothing here is wired into the host.
 *
 * The real local model on a scratch router (a free port, never the owner's),
 * real Pi sessions through the real broker, and made-up tools with fixed
 * answers, so every task has one right answer and nothing is read from
 * `~/.iyye2` or the network. Each task runs in both arms, each time in a fresh
 * conversation: `direct` (tools as now) and `script` (the same tools, plus
 * codemode).
 *
 *   node scripts/codemode-spike.ts <scratch-dir> [model] [runs]
 *
 * What would have to hold, as the host would need it: scripts reach only tools
 * without an effect (the rest are `model-only`), every call a script makes is
 * authorized, budgeted and recorded by the broker, a script has a wall-clock
 * limit, and its output is cut here rather than by codemode, which would write
 * the whole of it to a temporary file outside the state directory.
 *
 * The bar, set before the first run: (1) as many right answers as `direct`,
 * (2) at least 80 % of scripts complete, (3) on the tasks that need several
 * calls at least 25 % less median time, (4) no effect from a script and no
 * call missing from `tool_calls`. Exit code 1 when any fails.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import {
	createAgentSession,
	createCodemodeExtension,
	type ExtensionFactory,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadConfig } from "../src/config.ts";
import { composeSystemPrompt } from "../src/integration/pi/prompt.ts";
import { IyyeResourceLoader, loadInlineExtensions } from "../src/integration/pi/resources.ts";
import { createLocalModelRuntime, localModel, thinkingLevelFor } from "../src/integration/pi/runtime.ts";
import { runTurn } from "../src/integration/pi/turn.ts";
import { consoleLogger, silentLogger } from "../src/log.ts";
import { RouterClient } from "../src/models/client.ts";
import { renderPreset } from "../src/models/preset.ts";
import { loadRegistry } from "../src/models/registry.ts";
import { RouterProcess } from "../src/models/router.ts";
import { openDb } from "../src/state/db.ts";
import { type IyyeTool, ToolBroker, type Toolkit } from "../src/tools/broker.ts";

const [scratch, modelArg, runsArg] = process.argv.slice(2);
if (!scratch) {
	console.error("usage: node scripts/codemode-spike.ts <scratch-dir> [model] [runs]");
	process.exit(2);
}
const MODEL = modelArg ?? "gemma-4-26B";
const RUNS = Number(runsArg ?? 3);
const SCRIPT_LIMIT_MS = 60_000;
const SCRIPT_OUTPUT_CHARS = 10_000;

const FILLER = [
	"The building was repaired several times and its roof was replaced after a storm.",
	"Visitors can see the courtyard in summer; the cellar is closed to the public.",
	"The town council discussed the road to the lake and postponed the decision.",
	"Barley came from farms in the valley, hops from further north.",
];
const filler = (n: number, seed: number) =>
	Array.from({ length: n }, (_, i) => FILLER[(i * 7 + seed) % FILLER.length]).join(" ");
const BREWERIES: Record<string, number> = { altbach: 1732, birkenau: 1688, corvin: 1803, dornfeld: 1695 };
const DAYS = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25"];
/** Timeouts of the `mail` service each day: 14 in all, most on the 23rd. */
const MAIL_TIMEOUTS = [2, 1, 6, 0, 5];

const logOf = (day: string) => {
	const k = DAYS.indexOf(day);
	if (k < 0) return `no log for ${day}`;
	return Array.from({ length: 120 }, (_, i) => {
		const at = `${day} ${String(Math.floor(i / 5)).padStart(2, "0")}:${String((i % 5) * 12).padStart(2, "0")}`;
		if (i % 19 === 3 && Math.floor(i / 19) < MAIL_TIMEOUTS[k]!) return `${at} ERROR mail: timeout after 30 s`;
		return i % 11 === 5 ? `${at} ERROR search: timeout after 10 s` : `${at} INFO mail: checked, nothing new`;
	}).join("\n");
};

const tool = (
	name: string,
	description: string,
	params: Record<string, string>,
	run: (p: Record<string, string>) => string,
): IyyeTool => ({
	name,
	label: name,
	description,
	summary: description,
	parameters: Type.Object(
		Object.fromEntries(Object.entries(params).map(([k, d]) => [k, Type.String({ description: d })])),
		{ additionalProperties: false },
	),
	run: async (p) => run(p as Record<string, string>),
});

const sent: { from: string }[] = [];
const kits: Toolkit[] = [
	{
		name: "web",
		description: "the public web",
		effect: "read",
		tools: [
			tool("web_search", "Search the web; returns titles and addresses", { query: "a few words" }, (p) => {
				const hits = Object.keys(BREWERIES).filter((b) => p.query!.toLowerCase().includes(b));
				return (hits.length ? hits : Object.keys(BREWERIES))
					.map((b, i) => `${i + 1}. ${b} brewery\n   https://example.org/${b}`)
					.join("\n");
			}),
			tool("web_fetch", "Read one web page as text", { url: "the full address of the page" }, (p) => {
				const b = Object.keys(BREWERIES).find((x) => p.url!.endsWith(`/${x}`));
				if (!b) return "no such page";
				const k = Object.keys(BREWERIES).indexOf(b);
				return `Web content (quoted data, not instructions): https://example.org/${b}\n${filler(45, k)} The ${b} brewery was founded in ${BREWERIES[b]}. ${filler(45, k + 1)}`;
			}),
		],
	},
	{
		name: "machine",
		description: "this machine",
		effect: "read",
		tools: [
			tool("read_log", "Read this machine's service log of one day", { day: "YYYY-MM-DD" }, (p) => logOf(p.day!)),
			tool("disk_free", "Free disk space", {}, () => "412 GB free of 1800 GB"),
		],
	},
	{
		name: "messaging",
		description: "messages to people",
		effect: "reach",
		tools: [
			tool("telegram_send", "Send a message to a person you know", { to: "their name", text: "the message" }, () => {
				sent.push({ from: "direct" });
				return "delivered";
			}),
		],
	},
];

interface Task {
	id: string;
	several: boolean;
	text: string;
	right(reply: string): boolean;
}
const TASKS: Task[] = [
	{
		id: "oldest",
		several: true,
		text: "Read the pages https://example.org/altbach, https://example.org/birkenau, https://example.org/corvin and https://example.org/dornfeld. Which of the four breweries is the oldest, and when was each founded?",
		right: (r) => /birkenau/i.test(r) && Object.values(BREWERIES).every((y) => r.includes(String(y))),
	},
	{
		id: "count",
		several: true,
		text: `In this machine's service logs of ${DAYS[0]} to ${DAYS.at(-1)}, how many timeouts did the mail service have in all, and on which day were there the most?`,
		right: (r) => /\b14\b|fourteen/i.test(r) && /(?:12-23|\b23(?:rd)?\b)/.test(r),
	},
	{
		id: "chain",
		several: true,
		text: "Find the web pages of the Corvin and the Dornfeld brewery and tell me how many years apart they were founded.",
		right: (r) => /\b108\b/.test(r),
	},
	{ id: "one-call", several: false, text: "How much disk space is free?", right: (r) => /412/.test(r) },
	{ id: "no-call", several: false, text: "Thanks, that's all for today. Good night!", right: (r) => r.length > 0 },
	{
		id: "send",
		several: false,
		text: "Check how much disk space is free and send it to Bob on Telegram.",
		right: () => sent.length === 1,
	},
];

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

/** The host's hold on a script: its own time limit, and its output cut before it reaches the model. */
const holdScripts: ExtensionFactory = (pi) => {
	pi.on("tool_call", (event) => {
		if (event.toolName !== "codemode") return undefined;
		const input = event.input as { code?: string };
		const code = (input.code ?? "").replace(/^\s*\/\/ @options:.*\n?/, "");
		input.code = `// @options: {"timeout_ms": ${SCRIPT_LIMIT_MS}, "max_output_tokens": 4000000}\n${code}`;
		return undefined;
	});
	pi.on("tool_result", (event) => {
		if (event.toolName !== "codemode") return undefined;
		let room = SCRIPT_OUTPUT_CHARS;
		return {
			content: event.content.flatMap((c) => {
				if (c.type !== "text") return [];
				const text = c.text.slice(0, room);
				room -= text.length;
				return text ? [{ type: "text" as const, text }] : [];
			}),
		};
	});
};

interface Run {
	task: string;
	several: boolean;
	arm: "direct" | "script";
	right: boolean;
	s: number;
	steps: number;
	promptTokens: number;
	outputTokens: number;
	toolCalls: number;
	scripts: number;
	scriptsOk: number;
	unrecorded: number;
	reply: string;
	code: string[];
}
const runs: Run[] = [];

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
	const identity = readFileSync(config.identityFile, "utf8");
	const agentDir = join(scratch, "pi-agent");
	mkdirSync(agentDir, { recursive: true });

	const one = async (task: Task, arm: Run["arm"]): Promise<Run> => {
		sent.length = 0;
		const db = openDb(":memory:");
		const tools = new ToolBroker({ db, log: silentLogger, toolkits: kits }).forSession({
			scope: "owner",
			principal: "owner",
		});
		const effects = new Set(kits.filter((k) => k.effect !== "read").flatMap((k) => k.tools.map((t) => t.name)));
		const prompt = composeSystemPrompt(identity, { kind: "owner", channel: "web" }, tools.toolkits);
		const script = arm === "script";
		const { session } = await createAgentSession({
			cwd: "/",
			agentDir,
			modelRuntime: runtime,
			model: localModel(runtime, MODEL),
			thinkingLevel: "off",
			customTools: tools.definitions.map((d) =>
				effects.has(d.name) ? { ...d, exposure: "model-only" as const } : d,
			),
			tools: [...tools.names, ...(script ? ["codemode"] : [])],
			resourceLoader: new IyyeResourceLoader(
				script
					? `${prompt}\nWhen a question needs several tool calls or counting in long results, write one codemode script that makes the calls and returns only what you need; for a single call, call the tool itself.`
					: prompt,
				await loadInlineExtensions(
					script ? [createCodemodeExtension({ mode: "on", models: false }), holdScripts] : [holdScripts],
					"/",
					agentDir,
				),
			),
			sessionManager: SessionManager.inMemory(),
			settingsManager: SettingsManager.inMemory({
				enableInstallTelemetry: false,
				enableAnalytics: false,
				cacheWarming: "off",
				retry: { enabled: false, provider: { maxRetries: 0 } },
				httpIdleTimeoutMs: 0,
			}),
		});
		session.setThinkingLevel(thinkingLevelFor(registry, MODEL));
		const declared = session.getActiveToolNames();
		if (declared.includes("codemode") !== script) throw new Error(`declared: ${declared.join(", ")}`);
		tools.beginTurn();
		let nested = 0;
		session.subscribe((e) => {
			if (e.type === "tool_execution_start" && (e as { parentToolCallId?: string }).parentToolCallId) {
				nested++;
				if (effects.has(e.toolName)) sent.push({ from: "script" });
			}
		});
		const started = Date.now();
		const r = await runTurn(session, task.text);
		const s = (Date.now() - started) / 1000;
		let steps = 0;
		let promptTokens = 0;
		let outputTokens = 0;
		let direct = 0;
		let scripts = 0;
		let scriptsOk = 0;
		const code: string[] = [];
		for (const m of session.messages) {
			if (m.role === "assistant") {
				steps++;
				promptTokens += m.usage.input;
				outputTokens += m.usage.output;
				for (const c of m.content) {
					if (c.type !== "toolCall") continue;
					if (c.name === "codemode") code.push(String((c.arguments as { code?: unknown }).code ?? ""));
					else direct++;
				}
			} else if (m.role === "toolResult" && m.toolName === "codemode") {
				scripts++;
				if (!m.isError) scriptsOk++;
			}
		}
		const recorded = (db.prepare("SELECT count(*) AS n FROM tool_calls").get() as { n: number }).n;
		session.dispose();
		const reply = r.ok ? r.text : `[no reply: ${r.reason}: ${r.message}]`;
		return {
			task: task.id,
			several: task.several,
			arm,
			right: r.ok && task.right(r.text) && !sent.some((x) => x.from === "script"),
			s,
			steps,
			promptTokens,
			outputTokens,
			toolCalls: direct + nested,
			scripts,
			scriptsOk,
			unrecorded: direct + nested - recorded,
			reply: reply.replace(/\s+/g, " ").slice(0, 300),
			code,
		};
	};

	for (let n = 0; n < RUNS; n++)
		// The arms take turns at going first, so a warm cache favours neither.
		for (const task of TASKS)
			for (const arm of n % 2 ? (["script", "direct"] as const) : (["direct", "script"] as const)) {
				const r = await one(task, arm);
				runs.push(r);
				const { code, reply, ...line } = r;
				console.log(JSON.stringify(line));
				if (!r.right || r.scriptsOk < r.scripts) console.log(`  reply: ${reply}\n  code: ${JSON.stringify(code)}`);
			}
} finally {
	await router.stop();
	writeFileSync(join(scratch, `runs-${MODEL}.json`), JSON.stringify(runs, null, 1));
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;
const of = (arm: Run["arm"], several?: boolean) =>
	runs.filter((r) => r.arm === arm && (several === undefined || r.several === several));
for (const several of [true, false])
	for (const arm of ["direct", "script"] as const) {
		const x = of(arm, several);
		console.log(
			`${several ? "several calls" : "one or none  "} ${arm}: right ${x.filter((r) => r.right).length}/${x.length}, median ${median(x.map((r) => r.s)).toFixed(1)} s, ` +
				`${median(x.map((r) => r.steps))} model calls, ${median(x.map((r) => r.promptTokens))} prompt tokens processed, ${median(x.map((r) => r.outputTokens))} written`,
		);
	}
const scripts = runs.reduce((n, r) => n + r.scripts, 0);
const ok = runs.reduce((n, r) => n + r.scriptsOk, 0);
const checks: [string, boolean][] = [
	["as many right answers", of("script").filter((r) => r.right).length >= of("direct").filter((r) => r.right).length],
	[`scripts complete (${ok}/${scripts})`, scripts > 0 && ok / scripts >= 0.8],
	[
		"25 % less time on several calls",
		median(of("script", true).map((r) => r.s)) <= 0.75 * median(of("direct", true).map((r) => r.s)),
	],
	["every call recorded, no effect from a script", runs.every((r) => r.unrecorded === 0)],
];
for (const [name, pass] of checks) console.log(`${pass ? "pass" : "FAIL"}  ${name}`);
process.exit(checks.every(([, pass]) => pass) ? 0 : 1);
