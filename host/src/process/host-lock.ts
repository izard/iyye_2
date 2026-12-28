// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * One holder per state directory. The host takes `host.lock` for as long as
 * it runs: two hosts would fight over the router and the database. An offline
 * decision-training session (plan 0.017 N3) takes the same lock, so it never
 * runs beside a host and a host started by mistake refuses to start.
 *
 * `host.lock` holds the holder's pid, as it always has; `host.lock.who` says
 * what the holder is, so a refusal can name it. A lock whose process is gone
 * is stale and is taken over.
 *
 * Looking at the lock and taking it is one step: it happens inside an exclusive
 * SQLite transaction on `host.lock.guard` (an empty file that stays), because
 * a lock file alone can be seen before its pid is written, and two processes
 * can both find it stale. The system drops that transaction's lock when a
 * process dies, so the guard itself can never be left behind held.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { pidAlive } from "./supervised.ts";

export const HOST = "the Iyye host";

export type LockResult = { ok: true } | { ok: false; pid: number; who: string };

const lockPath = (stateDir: string) => join(stateDir, "host.lock");
const guardPath = (stateDir: string) => join(stateDir, "host.lock.guard");
const whoPath = (stateDir: string) => join(stateDir, "host.lock.who");

function holder(stateDir: string): { pid: number; who: string } | null {
	let pid: number;
	try {
		pid = Number(readFileSync(lockPath(stateDir), "utf8"));
	} catch {
		return null;
	}
	// pid <= 1 (e.g. an empty lock file) is stale: kill(0, 0) would "succeed" for our own group.
	if (!Number.isInteger(pid) || pid <= 1 || !pidAlive(pid)) return null;
	let who = HOST;
	try {
		who = readFileSync(whoPath(stateDir), "utf8").trim() || HOST;
	} catch {
		// A lock written before this file existed is a host's.
	}
	return { pid, who };
}

/** Take the lock for this process, or say who holds it. */
export function acquireHostLock(stateDir: string, who: string = HOST): LockResult {
	const guard = new Database(guardPath(stateDir), { timeout: 10_000 });
	try {
		return guard
			.transaction((): LockResult => {
				const h = holder(stateDir);
				if (h && h.pid !== process.pid) return { ok: false, pid: h.pid, who: h.who };
				writeFileSync(whoPath(stateDir), `${who}\n`);
				writeFileSync(lockPath(stateDir), String(process.pid));
				return { ok: true };
			})
			.exclusive();
	} finally {
		guard.close();
	}
}

/** Give the lock back, if this process holds it. */
export function releaseHostLock(stateDir: string): void {
	let pid: number;
	try {
		pid = Number(readFileSync(lockPath(stateDir), "utf8"));
	} catch {
		return;
	}
	if (pid !== process.pid) return;
	rmSync(whoPath(stateDir), { force: true });
	rmSync(lockPath(stateDir), { force: true });
}
