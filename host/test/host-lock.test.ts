// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/** The host lock under a race: of processes that start together, one gets it (fresh, empty or stale lock). */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const LOCK = new URL("../src/process/host-lock.ts", import.meta.url).href;
const ROUNDS = 150;
const STEP_MS = 15;

/** Tries every round's lock at its moment, prints 1 or 0 for each, and lives until its stdin closes. */
const CHILD = `
const { acquireHostLock } = await import(${JSON.stringify(LOCK)});
process.stdout.write("r");
process.stdin.once("data", (d) => {
	const [base, t0] = JSON.parse(String(d));
	let out = "";
	for (let i = 0; i < ${ROUNDS}; i++) {
		while (Date.now() < t0 + i * ${STEP_MS}) {}
		out += acquireHostLock(base + "/" + i).ok ? "1" : "0";
	}
	process.stdout.write(out);
});
process.stdin.on("end", () => process.exit(0));
`;

test("four processes at once: exactly one takes the lock", async () => {
	const base = mkdtempSync(join(tmpdir(), "iyye-lock-race-"));
	const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
	await new Promise((x) => dead.once("exit", x));
	for (let i = 0; i < ROUNDS; i++) {
		mkdirSync(join(base, String(i)));
		if (i % 3 === 1) writeFileSync(join(base, String(i), "host.lock"), String(dead.pid));
		if (i % 3 === 2) writeFileSync(join(base, String(i), "host.lock"), "");
	}
	const children = [0, 1, 2, 3].map(() => {
		const c = spawn(process.execPath, ["--input-type=module", "-e", CHILD], { stdio: ["pipe", "pipe", "inherit"] });
		const seen = { out: "" };
		const until = (n: number) =>
			new Promise<void>((resolve, reject) => {
				const look = () => seen.out.length >= n && resolve();
				c.stdout.on("data", look);
				c.once("exit", () => reject(new Error("a child ended early")));
				look();
			});
		c.stdout.on("data", (d) => {
			seen.out += String(d);
		});
		return { c, seen, until };
	});
	try {
		await Promise.all(children.map((k) => k.until(1)));
		const start = JSON.stringify([base, Date.now() + 100]);
		for (const k of children) k.c.stdin.write(start);
		await Promise.all(children.map((k) => k.until(1 + ROUNDS)));
		const winners = Array.from(
			{ length: ROUNDS },
			(_, i) => children.filter((k) => k.seen.out[i + 1] === "1").length,
		);
		assert.deepEqual(winners, Array(ROUNDS).fill(1));
	} finally {
		for (const k of children) k.c.stdin.end();
		rmSync(base, { recursive: true, force: true });
	}
});
