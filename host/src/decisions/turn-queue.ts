// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * What the shadow roles that ask Kev about a finished turn share (toolkit
 * selection, the thinking need, the reply depth): a bounded queue in memory,
 * asked when Kev is up, the device is free and no chat is waiting. A role
 * says which turns count (`wants`) and what is asked and recorded (`decide`).
 * `observe` returns nothing on purpose: no turn can depend on an answer.
 */

import type { DeviceSlot } from "../kernel/device.ts";
import type { Logger } from "../log.ts";
import type { Db } from "../state/db.ts";
import type { DecisionClient, Role } from "./client.ts";
import { IdleLoop } from "./idle.ts";
import type { TurnInfo } from "./toolkit-selection.ts";

export interface TurnShadowDeps {
	db: Db;
	client: DecisionClient;
	device: DeviceSlot;
	chatPending: () => boolean;
	/** The decision service is up: until then a turn waits, since an ask would be journaled as skipped. */
	ready?: () => boolean;
	log: Logger;
	maxQueue?: number;
	pollMs?: number;
}

/** `T`: what is asked about, a finished turn unless the role has more to ask. */
export abstract class TurnShadow<T = TurnInfo> {
	protected readonly d: Required<TurnShadowDeps>;
	protected readonly queue: TurnInfo[] = [];
	private readonly role: string;
	private readonly loop: IdleLoop;

	constructor(role: Role, deps: TurnShadowDeps) {
		this.role = role.name;
		this.d = {
			db: deps.db,
			client: deps.client,
			device: deps.device,
			chatPending: deps.chatPending,
			ready: deps.ready ?? (() => true),
			log: deps.log,
			maxQueue: deps.maxQueue ?? 50,
			pollMs: deps.pollMs ?? 2000,
		};
		this.loop = new IdleLoop({ pollMs: this.d.pollMs, drain: () => this.drainOnce() });
	}

	/** Whether a finished turn is asked about at all. */
	protected abstract wants(turn: TurnInfo): boolean;

	/** Ask, and record the outcome. The state is the pre-decision state only: what was asked, never the result. */
	protected abstract decide(item: T): Promise<void>;

	/** The next thing to ask about; null when there is none. */
	protected abstract next(): T | null;

	protected more(): boolean {
		return this.queue.length > 0;
	}

	/** Called after every turn. */
	observe(turn: TurnInfo): void {
		if (!turn.ok || !this.wants(turn)) return;
		this.queue.push(turn);
		if (this.queue.length > this.d.maxQueue) {
			this.queue.shift();
			this.d.log.warn(`decisions: ${this.role.replaceAll("_", "-")} queue full; dropped the oldest turn`);
		}
		this.loop.wake();
	}

	/** `/forget` (plan 0.002 L6): queued turns of these scopes are never asked. */
	forgetScopes(scopes: readonly string[]): void {
		for (let i = this.queue.length - 1; i >= 0; i--) {
			if (scopes.includes(this.queue[i]!.scope)) this.queue.splice(i, 1);
		}
	}

	get pending(): number {
		return this.queue.length;
	}

	start(): void {
		this.loop.start();
	}

	stop(): Promise<void> {
		return this.loop.stop();
	}

	/** Ask what can be asked now; returns how many were decided (exposed for tests). */
	async drainOnce(): Promise<number> {
		let done = 0;
		while (this.more()) {
			if (!this.d.ready() || this.d.chatPending()) break; // chat first; try again later
			const release = this.d.device.tryAcquire(`decision:${this.role}`);
			if (!release) break;
			try {
				const item = this.next();
				if (item === null) break;
				await this.decide(item);
				done++;
			} catch (err) {
				this.d.log.warn(`decisions: ${this.role.replaceAll("_", " ")} failed`, { error: (err as Error).message });
				break; // what failed may come up again at once: wait for the next poll
			} finally {
				release();
			}
		}
		return done;
	}
}
