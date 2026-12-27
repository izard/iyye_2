// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * The real smoke of PDFs in web_fetch (plan 0.004 §12), on the Spark: real
 * Poppler in a real runc container, on the root provisioned in `--from`
 * (default: the live state directory, only read), with folders in a scratch
 * directory. With `--router <url> --model <name>` (never the live router) the
 * scanned page of the fixture is read by that vision model too. `--url` reads
 * a real PDF through the guarded client.
 *
 *   node scripts/pdf-smoke.ts <scratch-dir> [--from <state-dir>] [--router <url> --model <name>] [--url <pdf>]...
 */

import { mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.ts";
import { consoleLogger } from "../src/log.ts";
import { checkProvisioned, missingPackages, sandboxPaths } from "../src/sandbox/provision.ts";
import { Sandbox } from "../src/sandbox/sandbox.ts";
import { openDb } from "../src/state/db.ts";
import { GuardedHttp } from "../src/tools/http.ts";
import { PdfReader, pageReader } from "../src/tools/pdf.ts";
import { webFetchTool } from "../src/tools/web.ts";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		from: { type: "string" },
		router: { type: "string" },
		model: { type: "string" },
		url: { type: "string", multiple: true, default: [] },
	},
});
const scratch = positionals[0];
if (!scratch || (values.router && !values.model)) {
	console.error(
		"usage: node scripts/pdf-smoke.ts <scratch-dir> [--from <state-dir>] [--router <url> --model <name>] [--url <pdf>]...",
	);
	process.exit(2);
}
const from = values.from ?? loadConfig().stateDir;
const bad =
	checkProvisioned(from) ?? (missingPackages(from).length ? `lacks ${missingPackages(from).join(", ")}` : null);
if (bad) {
	console.error(`pdf-smoke: the root in ${from} is not usable: ${bad}`);
	process.exit(2);
}
const dir = join(scratch, "pdf-smoke");
mkdirSync(join(dir, "sandbox"), { recursive: true });
symlinkSync(sandboxPaths(from).rootfs, sandboxPaths(dir).rootfs);
const box = new Sandbox({ stateDir: dir, log: consoleLogger(), name: "pdf", skipManifestCheck: true });
const problem = box.init();
if (problem) {
	console.error(`pdf-smoke: not available: ${problem}`);
	process.exit(1);
}

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown) => {
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${String(detail).slice(0, 600)}`}`);
};
const fixture = (name: string) => readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url));
const why = (p: Promise<unknown>) =>
	p.then(
		() => "it was read",
		(e: Error) => e.message,
	);
const timed = async <T>(what: string, p: () => Promise<T>): Promise<T> => {
	const t0 = Date.now();
	const r = await p();
	console.log(`     ${what}: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
	return r;
};

try {
	const reader = new PdfReader(box);
	const mixed = fixture("mixed.pdf");
	const doc = await timed("reading three pages", () => reader.read(mixed));
	check(
		"title and pages",
		doc.title === "Guild papers" && doc.total === 3 && doc.pages.length === 3,
		JSON.stringify(doc),
	);
	check(
		"text in both scripts",
		/guild papers[\s\S]*бумаги гильдии/.test(doc.pages[0]?.text ?? ""),
		doc.pages[0]?.text,
	);
	check("the scan is recognised", doc.pages.map((p) => p.kind).join() === "text,scan,text", JSON.stringify(doc.pages));
	const pictures = await timed("drawing one page", () => reader.render(mixed, [2]));
	check("the scan is drawn as a JPEG", (pictures.get(2)?.length ?? 0) > 20_000, pictures.get(2)?.length);
	check(
		"a locked file",
		/password/.test(await why(reader.read(fixture("locked.pdf")))),
		await why(reader.read(fixture("locked.pdf"))),
	);
	check("a broken file", /damaged/.test(await why(reader.read(Buffer.from("%PDF-1.7\nnothing")))), "");
	if (values.router) {
		const read = pageReader({
			model: values.model!,
			hasProjector: () => true,
			models: { acquire: async () => ({ release: () => {} }) as never },
			url: values.router,
		});
		const r = await timed("the vision model reading one page", () => read(pictures));
		const text = r.texts.get(2) ?? "";
		console.log(text.replace(/^/gm, "     | "));
		check("no trouble", r.problem === null, r.problem);
		for (const [what, re] of [
			["the date", /14 March 1677/],
			["the figures", /418[\s\S]*1,250[\s\S]*36[\s\S]*310/],
			["Russian", /Иван Кузьмин[\s\S]*9 июня/],
		] as const)
			check(`read from the picture: ${what}`, re.test(text), text);
	}
	const db = openDb(":memory:");
	const tool = webFetchTool({
		db,
		http: new GuardedHttp(),
		budget: { owner: 50, contact: 50 },
		pdf: { tools: reader, scans: null, scanDailyMax: 0 },
	});
	for (const url of values.url) {
		const out = await timed(url, () =>
			tool.run({ url }, { scope: "owner", principal: "owner" }, undefined).catch((e: Error) => e.message),
		);
		check("a real PDF from the web", /^\[page 1\]/m.test(out), out);
		console.log(`${out.slice(0, 700)}\n     …\n${out.slice(-300)}`.replace(/^/gm, "     | "));
	}
} finally {
	box.wipeAll();
	rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `pdf-smoke: ${failed} check(s) failed` : "pdf-smoke: all checks passed");
process.exit(failed ? 1 : 0);
