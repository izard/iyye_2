// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Logger } from "../src/log.ts";
import { ownSecret, ServiceLoop, type ServiceLoopOptions } from "../src/process/service-loop.ts";
import { waitFor } from "./model-helpers.ts";

const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
const dir = () => mkdtempSync(join(tmpdir(), "iyye-loop-"));

test("the watch: a failed start is retried with backoff, then up; a stop is said once it ran", async () => {
	let starts = 0;
	let healthy = false;
	const states: string[] = [];
	const opts: ServiceLoopOptions = {
		name: "x",
		log: { ...log, info: (m: string) => states.push(m), warn: (m: string) => states.push(m) } as unknown as Logger,
		stateDir: dir(),
		healthIntervalMs: 5,
		restartBackoffMs: [1],
		healthy: async () => healthy,
		bringUp: async () => {
			if (++starts === 1) throw new Error("no");
			healthy = true;
		},
		starting: () => "starting x",
		upDetail: () => "x is up",
	};
	const loop = new ServiceLoop<"disabled">(opts);
	loop.start();
	await waitFor(() => loop.status.state === "up");
	await loop.halt();
	loop.stopped();
	assert.deepEqual(states, ["x: starting", "x: retrying", "x: starting", "x: up", "x: stopped"]);
	const off = new ServiceLoop<"disabled">({ ...opts, log });
	off.set("disabled", "off");
	await off.halt();
	off.stopped();
	assert.equal(off.status.state, "disabled", "it never ran");
});

test("a stop that comes while the service is starting does not wait for the next health check", async () => {
	let finish = () => {};
	const loop = new ServiceLoop({
		name: "x",
		log,
		stateDir: dir(),
		healthIntervalMs: 60_000,
		restartBackoffMs: [60_000],
		healthy: async () => false,
		bringUp: () =>
			new Promise<void>((r) => {
				finish = r;
			}),
		starting: () => "",
		upDetail: () => "",
	});
	loop.start();
	await waitFor(() => loop.status.state === "starting");
	const halted = loop.halt();
	finish();
	const guard = setTimeout(() => assert.fail("the stop waited for the health interval"), 3000);
	await halted;
	clearTimeout(guard);
});

test("ownSecret: made once, owner-only", () => {
	const d = dir();
	const key = ownSecret(d, "k");
	assert.match(key, /^[0-9a-f]{64}$/);
	assert.equal(ownSecret(d, "k"), key);
	assert.equal(statSync(join(d, "secrets", "k")).mode & 0o777, 0o600);
});
