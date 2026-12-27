// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * The watch over one local service (Hindsight, SearXNG, Kev): bring it up in
 * the background, check it at an interval, restart it with backoff, and say
 * honestly which state it is in. What "healthy" means, and how the service is
 * brought up, stay with the service.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log.ts";
import type { SupervisedProcess } from "./supervised.ts";

/** States in which the service was never run, so a stop leaves them as they are. */
const NEVER_RAN = ["disabled", "not installed", "needs provisioning"];

type LoopState = "starting" | "up" | "retrying" | "stopped";

export interface ServiceLoopOptions {
	/** The log lines' prefix ("memory", "web", "decisions"). */
	name: string;
	log: Logger;
	/** Created, owner-only, before the first start. */
	stateDir: string;
	healthIntervalMs: number;
	restartBackoffMs: readonly number[];
	healthy(): Promise<boolean>;
	bringUp(): Promise<void>;
	/** The status detail of a first start, and of a running service. */
	starting(): string;
	upDetail(): string;
	/** After each pass that found or brought it up. */
	onUp?(): void;
}

export class ServiceLoop<S extends string> {
	private readonly o: ServiceLoopOptions;
	private current: { state: S | LoopState; detail: string } = { state: "stopped", detail: "not started" };
	private on = false;
	private loop: Promise<void> = Promise.resolve();
	private wake: (() => void) | null = null;

	constructor(opts: ServiceLoopOptions) {
		this.o = opts;
	}

	get status(): { state: S | LoopState; detail: string } {
		return this.current;
	}

	get running(): boolean {
		return this.on;
	}

	start(): void {
		if (this.on) return;
		this.on = true;
		mkdirSync(this.o.stateDir, { recursive: true, mode: 0o700 });
		this.loop = this.supervise();
	}

	/** Stop watching. The service stops its processes next, then calls `stopped`. */
	async halt(): Promise<void> {
		this.on = false;
		this.wake?.();
		await this.loop;
	}

	stopped(): void {
		if (!NEVER_RAN.includes(this.current.state)) this.set("stopped", "stopped");
	}

	set(state: S | LoopState, detail: string): void {
		if (this.current.state !== state || this.current.detail !== detail) {
			const level = state === "failed" || state === "retrying" ? "warn" : "info";
			this.o.log[level](`${this.o.name}: ${state}`, { detail });
		}
		this.current = { state, detail };
	}

	private async supervise(): Promise<void> {
		let failures = 0;
		while (this.on) {
			try {
				if (!(await this.o.healthy())) {
					this.set("starting", failures === 0 ? this.o.starting() : "restarting");
					await this.o.bringUp();
				}
				failures = 0;
				this.set("up", this.o.upDetail());
				this.o.onUp?.();
				await this.pause(this.o.healthIntervalMs);
			} catch (err) {
				if (!this.on) break;
				failures++;
				const backoff = this.o.restartBackoffMs[Math.min(failures - 1, this.o.restartBackoffMs.length - 1)]!;
				this.set("retrying", `${(err as Error).message}; retrying in ${Math.round(backoff / 1000)} s`);
				await this.pause(backoff);
			}
		}
	}

	private pause(ms: number): Promise<void> {
		// halt() may have come during the check or the start, when there was no wait to wake: do not start one.
		if (!this.on) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.wake = null;
				resolve();
			};
			const timer = setTimeout(done, ms);
			timer.unref();
			this.wake = done;
		});
	}
}

/**
 * Bring a process up. One already running (adopted after a host crash) is kept only if it proves to be Iyye's;
 * otherwise it is replaced, and the new one must prove it too.
 */
export async function adoptOrStart(
	proc: SupervisedProcess,
	isOurs: () => Promise<boolean>,
	say: { log: Logger; notOurs: string; rejected: string },
): Promise<void> {
	if (proc.isAlive() || proc.tryAdopt()) {
		if (await isOurs()) return;
		say.log.warn(say.notOurs);
		await proc.stop();
	}
	await proc.start();
	if (!(await isOurs())) throw new Error(say.rejected);
}

/** A random key of the host's own in `<stateDir>/secrets/<name>` (0600), created once. */
export function ownSecret(stateDir: string, name: string): string {
	const file = join(stateDir, "secrets", name);
	if (!existsSync(file)) {
		mkdirSync(join(stateDir, "secrets"), { recursive: true, mode: 0o700 });
		writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600 });
	}
	chmodSync(file, 0o600);
	return readFileSync(file, "utf8").trim();
}
