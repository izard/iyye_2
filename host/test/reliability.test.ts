// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/** Regressions of 2026-12-28's bug reports: failures at odd moments, stale decisions, and what `/forget` missed. */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { type AddressInfo, createServer as tcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createServer as tlsServer } from "node:tls";
import { runInNewContext } from "node:vm";
import { ImapSession } from "../src/channels/email/imap.ts";
import { EmailPoller } from "../src/channels/email/poller.ts";
import { loadInboundSettings } from "../src/channels/email/settings.ts";
import { TelegramPoller } from "../src/channels/telegram/poller.ts";
import { TelegramSender } from "../src/channels/telegram/sender.ts";
import { admitEmail, admitTelegramUpdate } from "../src/kernel/admission.ts";
import { CommitmentClock } from "../src/kernel/commitments.ts";
import { DeviceSlot } from "../src/kernel/device.ts";
import { Scheduler, type SchedulerDeps } from "../src/kernel/scheduler.ts";
import { parseWhen } from "../src/kernel/when.ts";
import type { Logger } from "../src/log.ts";
import { silentLogger } from "../src/log.ts";
import { forgetBusy, forgetRecords, forgetTarget } from "../src/memory/forget.ts";
import { type ChannelAdapter, Outbox, type OutboxDeps, type SendResult } from "../src/outbox/outbox.ts";
import { runShutdown } from "../src/process/shutdown.ts";
import { getCommitment, insertCommitment } from "../src/state/commitments.ts";
import { getContact } from "../src/state/contacts.ts";
import { type Db, openDb } from "../src/state/db.ts";
import { clearEmail, setEmail } from "../src/state/emails.ts";
import { getEvent } from "../src/state/events.ts";
import { getJob, markJobRunning } from "../src/state/jobs.ts";
import { searchConversationTool } from "../src/tools/history.ts";
import { FAKE_IMAP_CA } from "./fixtures/fake-imap.ts";
import { waitFor } from "./model-helpers.ts";

const AT = "2026-12-28T10:00:00.000Z";
const OK: SendResult = { ok: true, level: "provider_accepted" };
const NO: SendResult = { ok: false, level: "none", error: "blocked" };
const LATER: SendResult = { ok: false, level: "none", error: "429", retryable: true };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const deps = (db: Db) => ({ db, now: () => new Date(), newId: () => crypto.randomUUID() });

function contact(db: Db, id: string, name: string): void {
	db.prepare(
		"INSERT INTO contacts (id, display_name, kind, trusted, created_at) VALUES (?, ?, 'contact', 1, 't')",
	).run(id, name);
}

function outboxOf(
	db: Db,
	send: (text: string, index: number) => SendResult,
	more: Partial<OutboxDeps> & { max?: number } = {},
): Outbox {
	const { max, ...rest } = more;
	const adapters = (["telegram", "email"] as const).map(
		(channel): ChannelAdapter => ({
			channel,
			maxChunkChars: max ?? 4096,
			sendChunk: async (_a, c) => send(c.text, c.index),
		}),
	);
	return new Outbox({ db, log: silentLogger, adapters, ...rest });
}

let updateId = 1;
function telegram(db: Db, text: string, from = 7) {
	const r = admitTelegramUpdate(deps(db), {
		updateId: updateId++,
		message: {
			messageId: updateId,
			chatId: from,
			chatType: "private",
			fromUserId: from,
			fromIsBot: false,
			username: null,
			firstName: "Julia",
			text,
			dateUnix: null,
		},
	});
	assert.ok(r.outcome === "admitted");
	return r;
}

function forget(db: Db, id: string): void {
	const t = forgetTarget(db, getContact(db, id)!);
	assert.ok(typeof t !== "string");
	forgetRecords(db, t, "owner_web", new Date().toISOString());
}

let uid = 0;
function mail(db: Db, address: string, o: { authenticated?: boolean; id?: string } = {}) {
	return admitEmail(
		deps(db),
		{ ownAddress: "iyye@example.org", untrustedDailyMax: 50, senderDailyMax: 50, trustedSenderDailyMax: 50 },
		{
			mailbox: "INBOX",
			uidvalidity: 1,
			uid: ++uid,
			mail: {
				from: { address, name: "J Smith" },
				subject: "My diagnosis",
				text: "hello",
				truncated: false,
				messageId: o.id ?? null,
				inReplyTo: null,
				references: null,
				date: null,
				authenticated: o.authenticated ?? false,
				authSummary: "none",
				machine: null,
				attachments: 0,
			},
		},
	);
}

describe("/forget", () => {
	const kept = (db: Db, address: string) =>
		JSON.stringify([
			db.prepare("SELECT * FROM events").all(),
			db.prepare("SELECT * FROM email_inbox").all(),
			db.prepare("SELECT * FROM contact_email_history").all(),
		]).includes(address);

	test("finds dropped mail whatever the case of the stored address, and by an address since changed or removed", () => {
		for (const how of ["capitals", "changed", "removed"]) {
			const db = openDb(":memory:");
			contact(db, "julia", "Julia");
			setEmail(db, "julia", how === "capitals" ? "Julia@Corp.example" : "julia@corp.example", "owner_web", "t");
			assert.equal(mail(db, "julia@corp.example").outcome, "dropped");
			mail(db, "someone@else.example");
			if (how === "changed") setEmail(db, "julia", "new@corp.example", "owner_web", new Date().toISOString());
			if (how === "removed") assert.ok(clearEmail(db, "julia", new Date().toISOString()));
			forget(db, "julia");
			assert.ok(!kept(db, "julia@corp.example"), how);
			assert.ok(kept(db, "someone@else.example"), how);
		}
	});

	test("an address someone else has now: only the mail of the forgotten person's time goes", () => {
		const db = openDb(":memory:");
		contact(db, "julia", "Julia");
		contact(db, "ann", "Ann");
		setEmail(db, "julia", "shared@corp.example", "owner_web", "t");
		const hers = mail(db, "shared@corp.example");
		db.prepare("UPDATE email_inbox SET received_at = '2026-12-01T00:00:00.000Z'").run();
		clearEmail(db, "julia", "2026-12-02T00:00:00.000Z");
		setEmail(db, "ann", "shared@corp.example", "owner_web", "2026-12-02T00:00:00.000Z");
		const anns = mail(db, "shared@corp.example");
		forget(db, "julia");
		assert.doesNotMatch(getEvent(db, hers.eventId)!.payload_json, /shared@corp/);
		assert.match(getEvent(db, anns.eventId)!.payload_json, /shared@corp/);
	});

	test("a mail's Message-ID goes, and a second copy of the mail is still known", () => {
		const db = openDb(":memory:");
		contact(db, "julia", "Julia");
		setEmail(db, "julia", "julia@corp.example", "owner_web", "t");
		const id = "<private-id@corp.example>";
		assert.equal(mail(db, "julia@corp.example", { authenticated: true, id }).outcome, "admitted");
		forget(db, "julia");
		assert.ok(!kept(db, "private-id"));
		setEmail(db, "julia", "julia@corp.example", "owner_web", "t");
		const again = mail(db, "julia@corp.example", { authenticated: true, id });
		assert.equal(again.outcome === "dropped" && again.reason, "duplicate_message");
	});

	test("waits for a message the person asked for, and forgotten words are never sent", async () => {
		const db = openDb(":memory:");
		contact(db, "ann", "Ann");
		contact(db, "bob", "Bob");
		const sent: string[] = [];
		let answer = LATER;
		const outbox = outboxOf(
			db,
			(t) => {
				if (answer.ok) sent.push(t);
				return answer;
			},
			{ backoffMs: [0] },
		);
		db.prepare(
			`INSERT INTO sent_messages (id, dedup_key, recipient_contact_id, scope, route_json, text, requested_via, created_at,
				requested_by, requester_contact_id, requester_scope)
			 VALUES ('m1', 'k', 'bob', 'contact:bob', '{}', 'secret words', 'Telegram', ?, 'contact', 'ann', 'contact:ann')`,
		).run(AT);
		const a = await outbox.sendOwn({
			key: "send:m1",
			route: { channel: "telegram", chatId: 9 },
			content: "From Ann: secret words",
		});
		assert.equal(a.state, "failed");
		assert.match(forgetBusy(db, ["contact:ann"]) ?? "", /to or for them/);
		// Even past that check (an action that was uncertain, then sent again), nothing goes out.
		forget(db, "ann");
		answer = OK;
		await sleep(5);
		await outbox.dispatchDue();
		assert.equal(outbox.get(a.id)!.state, "terminal_failure");
		assert.equal((await outbox.resolve(a.id, "resend", "owner_web")).state, "terminal_failure");
		assert.deepEqual(sent, []);
	});
});

describe("outbox", () => {
	test("a repeated confirmation does not confirm the next part in doubt", async () => {
		const db = openDb(":memory:");
		const outbox = outboxOf(
			db,
			(_t, i) => {
				if (i > 0) throw new Error("timed out");
				return OK;
			},
			{ max: 10 },
		);
		const a = await outbox.sendOwn({
			key: "k",
			route: { channel: "telegram", chatId: 7 },
			content: "aaaaaaaaa bbbbbbbbb ccccccccc",
		});
		const seen = outbox.inDoubt(a.id)!;
		assert.equal(seen.part, 1);
		assert.equal((await outbox.resolve(a.id, "delivered", "owner_web", seen)).state, "unknown");
		await assert.rejects(outbox.resolve(a.id, "delivered", "owner_web", seen), /changed since/);
		assert.deepEqual(
			outbox.receipts(a.id).map((r) => r.outcome),
			["delivered", "delivered", "unknown"],
		);
	});

	test("a failed reminder sent again is fulfilled; a failed mail reply sent again is answered in the inbox", async () => {
		const db = openDb(":memory:");
		contact(db, "julia", "Julia");
		setEmail(db, "julia", "julia@corp.example", "owner_web", "t");
		let answer = NO;
		const outbox = outboxOf(db, () => answer);
		insertCommitment(db, {
			id: "rem-1",
			scope: "contact:julia",
			recipient_contact_id: "julia",
			route_json: JSON.stringify({ channel: "telegram", chatId: 7 }),
			text: "the call",
			due_at: new Date(Date.now() - 1000).toISOString(),
			timezone: "UTC",
			recurrence: "none",
			series_id: "rem-1",
			created_by: "test",
			created_event_id: null,
			created_at: "t",
		});
		await new CommitmentClock({ db, outbox, mode: () => "awake", log: silentLogger }).tick();
		assert.equal(getCommitment(db, "rem-1")!.state, "failed");
		const m = mail(db, "julia@corp.example", { authenticated: true });
		await scheduler(db, outbox, async () => ({ ok: true, text: "re", model: "m" })).step();
		const inbox = () => db.prepare("SELECT verdict, reason FROM email_inbox WHERE event_id = ?").get(m.eventId);
		assert.equal((inbox() as { verdict: string }).verdict, "failed");
		answer = OK;
		await outbox.resolve(getCommitment(db, "rem-1")!.action_id!, "resend", "owner_web");
		assert.equal(getCommitment(db, "rem-1")!.state, "fulfilled");
		const reply = db.prepare("SELECT id FROM actions WHERE event_id = ?").get(m.eventId) as { id: string };
		await outbox.resolve(reply.id, "resend", "owner_web");
		assert.deepEqual(inbox(), { verdict: "replied", reason: null });
	});

	test("a database error in a pass nobody waits for is logged, never an unhandled rejection", async () => {
		const db = openDb(":memory:");
		const errors: string[] = [];
		const log: Logger = { ...silentLogger, error: (m) => errors.push(m) };
		const outbox = outboxOf(db, () => OK, { log, dispatchIntervalMs: 5 });
		const clock = new CommitmentClock({ db, outbox, mode: () => "awake", log, tickMs: 5 });
		db.close();
		// node:test fails the test on an unhandled rejection.
		outbox.start();
		clock.start();
		await waitFor(() => errors.some((e) => /^outbox/.test(e)) && errors.some((e) => /^commitments/.test(e)));
		await outbox.stop();
		await clock.stop();
	});
});

function scheduler(db: Db, outbox: Outbox, turn: SchedulerDeps["conversations"]["turn"], more: object = {}): Scheduler {
	return new Scheduler({
		db,
		log: silentLogger,
		pollMs: 5,
		outbox,
		models: {
			selected: () => "m",
			acquire: async () => ({ model: "m", valid: () => true, release: () => {} }),
			onRouterLost: () => {},
		},
		conversations: { turn },
		...more,
	});
}

describe("scheduler", () => {
	test("a turn or anything around it that throws fails the job with a notice; it is never left running", async () => {
		for (const where of ["turn", "routing"]) {
			const db = openDb(":memory:");
			const sent: string[] = [];
			const outbox = outboxOf(db, (t) => {
				sent.push(t);
				return OK;
			});
			const e = telegram(db, "hi");
			const s = scheduler(
				db,
				outbox,
				async () => {
					throw new Error("boom");
				},
				where === "routing"
					? {
							outbox: {
								deliver: (r: Parameters<Outbox["deliver"]>[0]) => outbox.deliver(r),
								typing: () => {
									throw new Error("boom");
								},
							},
						}
					: {},
			);
			assert.equal(await s.step(), true);
			assert.equal(getJob(db, e.jobId)!.status, "failed", where);
			assert.deepEqual(sent, ["Sorry, I couldn't answer that just now."], where);
		}
	});

	test("a running job whose lease ran out is taken up again without a restart; one still leased is left alone", async () => {
		const db = openDb(":memory:");
		const lost = telegram(db, "lost", 7);
		const held = telegram(db, "held", 8);
		markJobRunning(db, lost.jobId, "m", "2000-01-01T00:00:00Z");
		markJobRunning(db, held.jobId, "m", "2999-01-01T00:00:00Z");
		const s = scheduler(
			db,
			outboxOf(db, () => OK),
			async () => ({ ok: true, text: "answer", model: "m" }),
		);
		await s.step();
		assert.equal(getEvent(db, lost.eventId)!.status, "answered");
		assert.equal(getJob(db, held.jobId)!.status, "running");
	});

	test("a job waiting for the device when Iyye stops stays queued", async () => {
		const db = openDb(":memory:");
		const e = telegram(db, "hi");
		const device = new DeviceSlot();
		const release = await device.acquire("memory");
		let turns = 0;
		const s = scheduler(
			db,
			outboxOf(db, () => OK),
			async () => {
				turns++;
				return { ok: true, text: "answer", model: "m" };
			},
			{ device },
		);
		s.start();
		await waitFor(() => device.contended);
		const stopped = s.stop();
		release();
		await stopped;
		assert.equal(turns, 0);
		assert.equal(getJob(db, e.jobId)!.status, "queued");
		assert.equal(device.holder, null, "given back");
	});
});

/** A minimal IMAP server with two old mails; `idles`: answers IDLE; `uidnext`: says UIDNEXT. */
async function imap(o: { idles: boolean; uidnext: boolean }) {
	const read = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url));
	const server = tlsServer({ cert: read("remote-cert.pem"), key: read("remote-key.pem") }, (sock) => {
		sock.on("error", () => undefined);
		sock.write("* OK ready\r\n");
		let auth: string | null = null;
		sock.on("data", (d) => {
			for (const line of d.toString().split("\r\n").filter(Boolean)) {
				const [tag, ...rest] = line.split(" ");
				const cmd = rest.join(" ");
				if (auth) {
					sock.write(`${auth} OK\r\n`);
					auth = null;
				} else if (cmd.startsWith("AUTHENTICATE")) {
					auth = tag!;
					sock.write("+ \r\n");
				} else if (cmd.startsWith("SELECT"))
					sock.write(
						`* 2 EXISTS\r\n* OK [UIDVALIDITY 5] x\r\n${o.uidnext ? "* OK [UIDNEXT 3] x\r\n" : ""}${tag} OK\r\n`,
					);
				else if (cmd.startsWith("UID SEARCH"))
					sock.write(`* SEARCH ${Number(/UID (\d+):/.exec(cmd)![1]) <= 1 ? "1 2" : "2"}\r\n${tag} OK\r\n`);
				else if (cmd === "IDLE") {
					if (o.idles) sock.write("+ idling\r\n");
				} else if (tag !== "DONE") sock.write(`${tag} OK\r\n`);
			}
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	return {
		settings: {
			host: "127.0.0.1",
			port: (server.address() as AddressInfo).port,
			user: "iyye@example.org",
			password: "app-password-123",
			ca: FAKE_IMAP_CA,
			timeoutMs: 200,
		},
		close: () => server.close(),
	};
}

describe("channels", () => {
	test("email settings that are not an object, or a load that throws, turn receiving off or down, never end the host", async () => {
		const dir = mkdtempSync(join(tmpdir(), "iyye-email-"));
		try {
			writeFileSync(join(dir, "config.json"), "null");
			assert.match(String(loadInboundSettings(dir)), /not a JSON object/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		const p = new EmailPoller({
			db: openDb(":memory:"),
			log: silentLogger,
			load: () => {
				throw new Error("no such luck");
			},
			admit: () => {},
		});
		p.start();
		await waitFor(() => /^down.*no such luck/.test(p.status()));
		await p.stop();
	});

	test("a mailbox without UIDNEXT: receiving still starts after its newest mail", async () => {
		const server = await imap({ idles: true, uidnext: false });
		const db = openDb(":memory:");
		const admitted: number[] = [];
		const p = new EmailPoller({
			db,
			log: silentLogger,
			load: () => ({ imap: server.settings, authserv: "x", ownAddress: "i@x.org" }),
			admit: (i) => admitted.push(i.uid),
		});
		p.start();
		await waitFor(() => p.status().startsWith("up"));
		await sleep(50);
		await p.stop();
		server.close();
		assert.deepEqual(admitted, []);
		assert.deepEqual(db.prepare("SELECT last_uid FROM email_cursor").get(), { last_uid: 2 });
	});

	test("a server that never says it is idling is dropped", async () => {
		const server = await imap({ idles: false, uidnext: true });
		const session = await ImapSession.open(server.settings);
		await session.login();
		await session.select("INBOX");
		await assert.rejects(session.idle(60_000), /no answer to IDLE/);
		server.close();
	});

	test("a cut-off 200 from Telegram is uncertain, not a rejection", async () => {
		const server = tcpServer((sock) => {
			sock.on("error", () => undefined);
			sock.once("data", () => {
				sock.write(
					'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n{"ok":true,"resu',
				);
				setTimeout(() => sock.destroy(), 10);
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const sender = new TelegramSender({
			token: "1:fake",
			log: silentLogger,
			apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		});
		await assert.rejects(
			sender.sendChunk(
				{ id: "a", kind: "message", eventId: "", route: { channel: "telegram", chatId: 1 }, content: "hi" },
				{ index: 0, total: 1, text: "hi" },
			),
			/cut off or unreadable/,
		);
		server.close();
	});

	test("Telegram updates that cannot be recorded are asked for again only after a wait", async () => {
		let polls = 0;
		const server = httpServer((req, res) => {
			req.resume();
			const updates = req.url!.endsWith("getUpdates");
			if (updates) polls++;
			res.setHeader("content-type", "application/json");
			const message = { message_id: 1, chat: { id: 7, type: "private" }, from: { id: 7 }, text: "x" };
			res.end(JSON.stringify({ ok: true, result: updates ? [{ update_id: 5, message }] : { username: "bot" } }));
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const p = new TelegramPoller({
			token: "1:fake",
			log: silentLogger,
			wake: () => {},
			apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			minBackoffMs: 60_000,
			admission: {
				...deps(openDb(":memory:")),
				newId: () => {
					throw new Error("disk full");
				},
			},
		});
		p.start();
		await waitFor(() => p.status.state === "retrying");
		await sleep(100);
		assert.equal(polls, 1);
		assert.match(p.status.detail, /disk full/);
		await p.stop();
		server.closeAllConnections();
		server.close();
	});
});

test("shutdown: every step runs, in order, whatever fails", async () => {
	const ran: string[] = [];
	const failed = await runShutdown(
		[
			["web", () => ran.push("web")],
			[
				"memory",
				() => {
					throw new Error("sync");
				},
			],
			["plans", async () => Promise.reject(new Error("async"))],
			["models", async () => ran.push("models")],
		],
		silentLogger,
	);
	assert.deepEqual(ran, ["web", "models"]);
	assert.deepEqual(failed, ["memory", "plans"]);
});

test("times that do not exist are refused", () => {
	const now = new Date(2026, 11, 28, 12);
	for (const t of ["2026-12-29 25:75", "2026-12-29 24:00", "2026-12-29 10:60", "in 999999999999 weeks"])
		assert.equal(parseWhen(t, now).ok, false, t);
	const ok = parseWhen("2026-12-29 23:59", now);
	assert.ok(ok.ok && ok.at.getTime() === new Date(2026, 11, 29, 23, 59).getTime());
});

test("conversation search never matches its own labels, and still says who wrote what", async () => {
	const db = openDb(":memory:");
	const outbox = outboxOf(db, () => OK);
	for (const [asked, replied] of [
		["lunch at noon?", `Noon it is. ${"Filler sentence here. ".repeat(60)}Bring the zebra.`],
		["who replied to Ann?", "Nobody yet."],
	] as const) {
		const e = telegram(db, asked);
		await outbox.deliver({ jobId: e.jobId, event: getEvent(db, e.eventId)!, kind: "reply", content: replied });
	}
	const scope = (db.prepare("SELECT scope FROM events").get() as { scope: string }).scope;
	const ask = (words: string) =>
		searchConversationTool(db).run({ words }, { scope, principal: "contact" as const }, undefined);
	assert.match(
		await ask("replied"),
		/ 1 exchange has these words[\s\S]*They wrote: who replied to Ann\?\nYou replied: Nobody yet\./,
	);
	assert.match(await ask("wrote"), /^Nothing in your past chats/);
	const late = await ask("zebra");
	assert.match(late, /\nYou replied: .*Bring the zebra\./, "a passage from the middle of a reply is still labelled");
	assert.doesNotMatch(late, /They wrote|\uE000/);
});

test("web chat: a message that did not get through goes back into the input and keeps its id", async () => {
	const js = readFileSync(new URL("../src/channels/web/ui/app.js", import.meta.url), "utf8");
	const from = js.indexOf("/** A message that did not get through");
	const code = js.slice(from, js.indexOf('$("composer").addEventListener("submit"', from));
	const input = { value: "" };
	const ids: string[] = [];
	const alerts: string[] = [];
	let answer: () => { status: number; body: { error?: string } } = () => {
		throw new Error("network");
	};
	const ctx = {
		$: () => input,
		crypto,
		Uint8Array,
		Array,
		poll: () => {},
		alert: (m: string) => alerts.push(m),
		setTimeout: (f: () => void) => setTimeout(f, 0),
		api: async (_p: string, o: { body: string }) => {
			ids.push(JSON.parse(o.body).client_msg_id);
			return answer();
		},
	};
	const send = runInNewContext(`${code}\nsend`, ctx) as (t: string) => Promise<void>;
	await send("a long draft");
	assert.equal(input.value, "a long draft");
	assert.equal(alerts.length, 1);
	assert.equal(ids.length, 3);
	input.value = "typed since";
	await send("another");
	assert.equal(input.value, "another\ntyped since", "nothing typed meanwhile is lost");
	input.value = "";
	await send("a long draft");
	answer = () => ({ status: 202, body: {} });
	input.value = "";
	const before = ids.at(-1);
	await send("a long draft");
	assert.equal(ids.at(-1), before, "the same message: deduplicated if it had arrived after all");
	assert.equal(input.value, "");
	await send("a long draft");
	assert.notEqual(ids.at(-1), before, "said again later: a new message");
});
