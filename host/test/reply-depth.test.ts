// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/** The `reply_depth` shadow role (2026-12-25): did a message deserve more thought than the fixed reasoning depth? */

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { DecisionClient } from "../src/decisions/client.ts";
import { labelDecision, labelQueue, queueReport } from "../src/decisions/labels.ts";
import {
	CAREFUL_QUESTION,
	DEPTH_BAR,
	REASONING_QUESTION,
	REPLY_DEPTH,
	ReplyDepthShadow,
} from "../src/decisions/reply-depth.ts";
import { auc, decisionsReport, roleReport } from "../src/decisions/report.ts";
import { NEED_QUESTIONS, THINKING_NEED } from "../src/decisions/thinking-need.ts";
import type { TurnInfo } from "../src/decisions/toolkit-selection.ts";
import { DeviceSlot } from "../src/kernel/device.ts";
import { silentLogger } from "../src/log.ts";
import { type Db, openDb } from "../src/state/db.ts";
import { FakeKev } from "./fixtures/fake-kev-http.ts";

const NOW = new Date("2026-12-25T18:00:00Z");
const rows = (db: Db) =>
	db.prepare("SELECT * FROM decisions WHERE role = 'reply_depth' ORDER BY created_at, rowid").all() as Record<
		string,
		string
	>[];

function turn(text: string, at: string, more: Partial<TurnInfo> = {}): TurnInfo {
	return {
		scope: "owner",
		principal: "owner",
		text,
		toolkits: [],
		model: "muse",
		depth: "low",
		startedAt: at,
		endedAt: new Date(Date.parse(at) + 30_000).toISOString(),
		ok: true,
		...more,
	};
}

describe("reply depth (shadow)", () => {
	const kev = new FakeKev();
	before(() => kev.start());
	after(() => kev.stop());
	beforeEach(() => {
		kev.answer = () => 0.5;
		kev.up = true;
		kev.requests.length = 0;
	});

	function make(db: Db, state = { chat: false }, forgotten: string[] = []) {
		const device = new DeviceSlot();
		let tick = 0;
		const client = new DecisionClient({
			db,
			service: kev.service,
			now: () => new Date(NOW.getTime() + 1000 * tick++),
		});
		const shadow = new ReplyDepthShadow({
			db,
			client,
			device,
			chatPending: () => state.chat,
			ready: () => kev.up,
			forgotten: () => forgotten,
			log: silentLogger,
		});
		return { device, client, shadow };
	}

	test("asked after the turn from the message alone, when nothing else needs the device; the turn's depth is its record", async () => {
		const db = openDb(":memory:");
		const state = { chat: true };
		const { device, shadow } = make(db, state);
		assert.equal(REPLY_DEPTH.mode ?? "shadow", "shadow");
		const t = turn("plan my move to Lisbon", "2026-12-25T17:00:00.000Z");
		assert.equal(shadow.observe(t), undefined, "shadow: nothing comes back");
		shadow.observe({ ...t, ok: false });
		shadow.observe({ ...t, text: " " });
		assert.equal(shadow.pending, 1);
		assert.equal(await shadow.drainOnce(), 0, "a chat is waiting");
		state.chat = false;
		kev.up = false;
		assert.equal(await shadow.drainOnce(), 0, "Kev is not up");
		kev.up = true;
		const release = device.tryAcquire("chat:job")!;
		assert.equal(await shadow.drainOnce(), 0, "the device is busy");
		release();
		kev.answer = (id) => (id === CAREFUL_QUESTION.id ? 0.8 : 0.1);
		assert.equal(await shadow.drainOnce(), 1);
		assert.equal(device.holder, null);
		const [r] = rows(db);
		assert.equal(r!.mode, "shadow");
		assert.deepEqual(kev.requests.at(-1)!.state, { message: t.text });
		assert.deepEqual(JSON.parse(r!.verdicts_json!), { [CAREFUL_QUESTION.id]: "yes", [REASONING_QUESTION.id]: "no" });
		assert.deepEqual(JSON.parse(r!.outcome_json!), {
			model: "muse",
			depth: "low",
			asked_thinking: false,
			earlier: false,
		});
		assert.equal(await shadow.drainOnce(), 0);
	});

	test("the owner's earlier messages are asked once each, new turns first; never a contact's or one naming a forgotten person", async () => {
		const db = openDb(":memory:");
		const { client, shadow } = make(db, undefined, ["Julia"]);
		for (const [scope, message] of [
			["owner", "first"],
			["contact:c1", "a contact's"],
			["owner", "what did Julia say?"],
			["owner", "second"],
		] as const)
			await client.ask(THINKING_NEED, {
				scope,
				subjectRef: `turn@${message}`,
				state: { message },
				questions: [...NEED_QUESTIONS],
			});
		shadow.observe(turn("new", "2026-12-25T17:00:00.000Z"));
		assert.equal(await shadow.drainOnce(), 3);
		assert.deepEqual(
			rows(db).map((r) => (JSON.parse(r.state_json!) as { message: string }).message),
			["new", "second", "first"],
		);
		assert.deepEqual(JSON.parse(rows(db)[1]!.outcome_json!), {
			model: null,
			depth: null,
			asked_thinking: null,
			earlier: true,
		});
		const again = make(db, undefined, ["Julia"]).shadow; // a restart
		assert.equal(await again.drainOnce(), 0, "nothing is asked twice");
	});

	test("/forget: a queued turn of the forgotten scope is never asked", async () => {
		const db = openDb(":memory:");
		const { shadow } = make(db);
		shadow.observe(turn("mine", "2026-12-25T17:00:00.000Z", { scope: "contact:c1", principal: "contact" }));
		shadow.forgetScopes(["contact:c1"]);
		assert.equal(await shadow.drainOnce(), 0);
	});

	test("the owner labels it from a queue of its own, inside the one daily allowance, and the turn's record stays", async () => {
		const db = openDb(":memory:");
		const { client, shadow } = make(db);
		await client.ask(THINKING_NEED, {
			scope: "owner",
			subjectRef: "turn@a",
			state: { message: "hi" },
			questions: [...NEED_QUESTIONS],
		});
		shadow.observe(turn("prove it", "2026-12-25T17:00:00.000Z"));
		await shadow.drainOnce();
		const q = labelQueue(db, { n: 5, daily: 2, now: NOW, role: REPLY_DEPTH.name });
		assert.deepEqual(
			q.items.map((i) => [i.role, i.question]),
			[
				[REPLY_DEPTH.name, CAREFUL_QUESTION.id],
				[REPLY_DEPTH.name, CAREFUL_QUESTION.id],
			],
		);
		assert.equal(
			labelQueue(db, { n: 5, daily: 2, now: NOW, role: THINKING_NEED.name }).items.length,
			0,
			"allowance used",
		);
		assert.match(queueReport(db, 5, 2, NOW, REPLY_DEPTH.name), /reply_depth · needs_careful_thought/);
		const id = rows(db)[0]!.id!;
		assert.equal(
			labelDecision(db, [id, "yes"], "owner_web", "t"),
			`labelled ${id.slice(0, 8)} (reply_depth): the message deserved careful thought`,
		);
		assert.equal((JSON.parse(rows(db)[0]!.outcome_json!) as { depth: string }).depth, "low");
	});

	test("/decisions scores it on the owner's labels only, and says when they are enough", async () => {
		const db = openDb(":memory:");
		const { shadow } = make(db);
		const say = async (i: number, p: number, label: "yes" | "no") => {
			kev.answer = (id) => (id === CAREFUL_QUESTION.id ? p : 0.5);
			shadow.observe(turn(`message ${i}`, new Date(NOW.getTime() - i * 60_000).toISOString()));
			await shadow.drainOnce();
			labelDecision(db, [rows(db).at(-1)!.id!, label], "owner_web", "t");
		};
		shadow.observe(turn("x", "2026-12-25T10:00:00.000Z"));
		await shadow.drainOnce();
		assert.match(
			decisionsReport(db, { state: "up", detail: "" }, 0, 0, 0, 2),
			/no labels from you yet \(\/decisions queue reply_depth\)[\s\S]*cannot be judged yet: it takes 30 labels with 8 of each kind\n {2}2 turn\(s\) waiting/,
		);
		await say(1, 0.9, "yes");
		await say(2, 0.2, "yes");
		await say(3, 0.7, "no");
		await say(4, 0.1, "no");
		const early = decisionsReport(db, { state: "up", detail: "" });
		assert.match(early, /mode: shadow \(nothing acts/);
		assert.match(early, /5 messages \(0 earlier ones\); answered at low 5\n/);
		assert.match(early, /your labels: 2 deserved careful thought · 2 a quick reply \(always .* right on 2 of 4\)/);
		assert.match(
			early,
			/right on 2 of 4 it decided \(0 unsure\) · too quick 1 · needlessly careful 1\n {4}ranks them 0\.75/,
		);
		assert.match(early, /cannot be judged yet/);
		for (let i = 5; i <= DEPTH_BAR.labels; i++) await say(i, i % 2 ? 0.95 : 0.05, i % 2 ? "yes" : "no");
		assert.match(
			decisionsReport(db, { state: "up", detail: "" }),
			/the bar is AUC 0\.8: met; turning it on is your decision/,
		);
		assert.match(
			roleReport(db, REPLY_DEPTH.name),
			/^reply_depth \(schema 1.*shadow — the depth is the owner's \/think setting/,
		);
		assert.equal(auc([{ p: 0.5, yes: true }]), null);
		assert.equal(
			auc([
				{ p: 0.5, yes: true },
				{ p: 0.5, yes: false },
			]),
			0.5,
		);
	});
});
