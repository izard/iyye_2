// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * How carefully should a reply be thought through? Shadow only (owner
 * decision 2026-12-25).
 *
 * The reasoning depth of a chat reply is fixed: the owner's `/think` depth
 * for the channel, or the model's default. This role asks Kev whether a
 * message deserves more than a quick reply, so the owner can later decide
 * whether Kev may choose the depth turn by turn (yes → one step deeper, no →
 * the model's lightest, unsure → the owner's setting).
 *
 * - **Shadow by construction:** `observe` returns nothing and the decision
 *   journal is the only writer. No depth is read from here.
 * - **Never slows a reply:** the state is the message alone, asked after the
 *   turn, when Kev is up, the device is free and no chat is waiting.
 * - **There is no weak label.** Nothing on record says which depth a message
 *   deserved, so only the owner's labels (`/decisions queue reply_depth`)
 *   judge this role. The outcome is the record of the turn: its model and
 *   depth, and whether the session asked the thinking model.
 * - **Earlier messages too:** the owner writes a few messages a day, too few
 *   to judge within weeks. The owner's messages the thinking need was asked
 *   about are asked again here, newest first, when no new turn waits. The
 *   message is all the role ever sees, so an old one is as good an example;
 *   its outcome says `earlier`, since the turn's depth was not recorded.
 * - **What acting would cost:** a change of depth changes the prompt the
 *   template renders, so that turn reprocesses the whole conversation. How
 *   often Kev would switch matters as much as how often it is right.
 * - **Known limit:** without the conversation, "and with five instead?"
 *   cannot be judged.
 */

import type { DeviceSlot } from "../kernel/device.ts";
import type { Logger } from "../log.ts";
import { mentionsAny } from "../memory/mentions.ts";
import type { Db } from "../state/db.ts";
import { thinkingCalls } from "../tools/thinking.ts";
import type { DecisionClient, NoulQuestion, Role } from "./client.ts";
import { IdleLoop } from "./idle.ts";
import { THINKING_NEED } from "./thinking-need.ts";
import type { TurnInfo } from "./toolkit-selection.ts";

export const REPLY_DEPTH: Role = {
	name: "reply_depth",
	schemaVersion: 1,
	abstain: { low: 0.3, high: 0.6 },
	fallback: "the depth is the owner's /think setting, or the model's default",
};

/** The role's question, and the one the owner labels. */
export const CAREFUL_QUESTION: NoulQuestion = {
	id: "needs_careful_thought",
	instructions:
		"The state is a message someone sent to their personal assistant. To answer it well, should the assistant think it through carefully before replying, rather than reply quickly?",
};

/** A second wording, about the kind of work the message asks for. Scored against the same labels. */
export const REASONING_QUESTION: NoulQuestion = {
	id: "needs_step_by_step",
	instructions:
		"The state is a message someone sent to their personal assistant. To answer it well, does the assistant need careful step-by-step reasoning, as for a puzzle, math, logic, planning or a tricky analysis, rather than a quick reply, a lookup or small talk?",
};

export const DEPTH_QUESTIONS: readonly NoulQuestion[] = [CAREFUL_QUESTION, REASONING_QUESTION];

/**
 * What the owner's labels must show before letting the role act is worth
 * considering, fixed before any answer was seen: enough labels of both kinds,
 * and a wording that ranks them well. Meeting it is not permission: turning
 * the role on is the owner's decision.
 */
export const DEPTH_BAR = { labels: 30, perClass: 8, auc: 0.8 } as const;

/** The record of the turn; `earlier` messages have no recorded depth. */
export interface ReplyDepthOutcome {
	model: string | null;
	depth: string | null;
	/** The session asked the thinking model in that turn. */
	asked_thinking: boolean | null;
	earlier: boolean;
}

interface Item {
	scope: string;
	subjectRef: string;
	text: string;
	turn: TurnInfo | null;
}

export class ReplyDepthShadow {
	private readonly d: {
		db: Db;
		client: DecisionClient;
		device: DeviceSlot;
		chatPending: () => boolean;
		ready: () => boolean;
		forgotten: () => readonly string[];
		log: Logger;
		maxQueue: number;
		pollMs: number;
	};
	private readonly queue: TurnInfo[] = [];
	private readonly loop: IdleLoop;
	/** No earlier message is left (every later turn comes through `observe`). */
	private caughtUp = false;
	private stopping = false;

	constructor(deps: {
		db: Db;
		client: DecisionClient;
		device: DeviceSlot;
		chatPending: () => boolean;
		/** The decision service is up: until then everything waits. */
		ready?: () => boolean;
		/** Names of forgotten people: an earlier message naming one is not asked. */
		forgotten?: () => readonly string[];
		log: Logger;
		maxQueue?: number;
		pollMs?: number;
	}) {
		this.d = { maxQueue: 50, pollMs: 2000, ready: () => true, forgotten: () => [], ...deps };
		this.loop = new IdleLoop({ pollMs: this.d.pollMs, drain: () => this.drainOnce() });
	}

	/** Called after every person's turn; returns nothing on purpose (shadow). */
	observe(turn: TurnInfo): void {
		if (!turn.ok || !turn.text.trim()) return;
		this.queue.push(turn);
		if (this.queue.length > this.d.maxQueue) {
			this.queue.shift();
			this.d.log.warn("decisions: reply-depth queue full; dropped the oldest turn");
		}
		this.loop.wake();
	}

	/** `/forget`: queued turns of these scopes are never asked. */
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
		this.stopping = true;
		return this.loop.stop();
	}

	/** Ask what can be asked now; returns how many messages were decided (exposed for tests). */
	async drainOnce(): Promise<number> {
		let done = 0;
		while (!this.stopping && (this.queue.length > 0 || !this.caughtUp)) {
			if (!this.d.ready() || this.d.chatPending()) break; // chat first; try again later
			const release = this.d.device.tryAcquire("decision:reply_depth");
			if (!release) break;
			try {
				const item = this.next();
				if (!item) {
					this.caughtUp = true;
					break;
				}
				await this.decide(item);
				done++;
			} catch (err) {
				this.d.log.warn("decisions: reply depth failed", { error: (err as Error).message });
				break; // an earlier message would come up again at once: wait for the next poll
			} finally {
				release();
			}
		}
		return done;
	}

	private next(): Item | null {
		const turn = this.queue.shift();
		if (turn) return { scope: turn.scope, subjectRef: `turn@${turn.startedAt}`, text: turn.text, turn };
		// Whatever the answer was, a row means the message was asked: nothing is asked twice.
		const rows = this.d.db
			.prepare(
				`SELECT scope, subject_ref, state_json FROM decisions
				 WHERE role = ? AND scope = 'owner' AND status = 'ok' AND subject_ref NOT IN
					(SELECT subject_ref FROM decisions WHERE role = ? AND scope = 'owner' AND subject_ref IS NOT NULL)
				 ORDER BY created_at DESC, rowid DESC`,
			)
			.all(THINKING_NEED.name, REPLY_DEPTH.name) as { scope: string; subject_ref: string; state_json: string }[];
		const names = this.d.forgotten();
		for (const r of rows) {
			if (names.length && mentionsAny(r.state_json, names)) continue;
			const text = (JSON.parse(r.state_json) as { message?: unknown }).message;
			if (typeof text === "string" && text.trim())
				return { scope: r.scope, subjectRef: r.subject_ref, text, turn: null };
		}
		return null;
	}

	private async decide({ scope, subjectRef, text, turn }: Item): Promise<void> {
		const decision = await this.d.client.ask(REPLY_DEPTH, {
			scope,
			subjectRef,
			// The pre-decision state only: what was asked. Nothing from the turn's result.
			state: { message: text.slice(0, 4000) },
			questions: [...DEPTH_QUESTIONS],
		});
		const outcome: ReplyDepthOutcome = turn
			? {
					model: turn.model ?? null,
					depth: turn.depth ?? null,
					asked_thinking: thinkingCalls(this.d.db, scope, turn.startedAt, turn.endedAt).calls > 0,
					earlier: false,
				}
			: { model: null, depth: null, asked_thinking: null, earlier: true };
		this.d.client.recordOutcome(decision.id, outcome, "turn");
	}
}
