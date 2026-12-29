// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/** Email addresses the owner stored and mails Iyye sent (plan 0.014, migration 041). */

import { localStamp } from "../local-time.ts";
import type { Db } from "./db.ts";

export interface SentEmail {
	id: string;
	dedup_key: string;
	recipient_contact_id: string | null;
	recipient_scope: string | null;
	address: string;
	subject: string;
	text: string;
	requested_event_id: string | null;
	requested_via: string;
	requested_by: "owner" | "contact";
	requester_contact_id: string | null;
	requester_scope: string;
	created_at: string;
}

/** The idempotency key of a mail's outbox action, without the `notice:` prefix `Outbox.sendOwn` adds. */
export const emailKey = (id: string) => `email:${id}`;
/** The SQL join from `sent_emails m` to its action `a` (by key: the action exists before `sendOwn` returns). */
export const EMAIL_ACTION_JOIN = "actions a ON a.idempotency_key = 'notice:email:' || m.id";

/**
 * One address, nothing else: a local part and a domain with a dot, no spaces,
 * quotes, angle brackets, commas or line breaks (a mail header must never be
 * able to carry a second recipient or header).
 */
const ADDRESS_RE =
	/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$/;

export function validAddress(s: string): boolean {
	return s.length <= 254 && ADDRESS_RE.test(s) && !s.includes("..");
}

/** Every address written in a text (as a person types it: "mail it to bob@example.com, please"). */
export function addressesIn(text: string): string[] {
	const found = text.match(/[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
	return [...new Set(found.map((a) => a.replace(/\.+$/, "")).filter(validAddress))];
}

export function emailOf(db: Db, contactId: string): string | null {
	return (
		(
			(db.prepare("SELECT address FROM contact_emails WHERE contact_id = ?").get(contactId) as
				| { address: string }
				| undefined) ?? null
		)?.address ?? null
	);
}

/** The person whose stored address this is, if any. */
export function contactByEmail(db: Db, address: string): string | null {
	return (
		(
			(db.prepare("SELECT contact_id FROM contact_emails WHERE lower(address) = lower(?)").get(address) as
				| { contact_id: string }
				| undefined) ?? null
		)?.contact_id ?? null
	);
}

/** Keep an address that is about to be replaced or removed: `/forget` finds the person's old mail by it. */
function keepOldEmail(db: Db, contactId: string, at: string): void {
	db.prepare(
		`INSERT INTO contact_email_history (contact_id, address, held_from, replaced_at)
		 SELECT contact_id, lower(address), set_at, ? FROM contact_emails WHERE contact_id = ?`,
	).run(at, contactId);
}

/** Every address someone has or had: stored by the owner (now or earlier), or that an earlier mail came from. */
export function addressesOf(db: Db, contactIds: readonly string[]): string[] {
	const marks = contactIds.map(() => "?").join(", ");
	return (
		db
			.prepare(
				`SELECT lower(address) AS a FROM contact_emails WHERE contact_id IN (${marks})
				 UNION SELECT address FROM contact_email_history WHERE contact_id IN (${marks})
				 UNION SELECT lower(external_id) FROM channel_bindings WHERE channel = 'email' AND contact_id IN (${marks})`,
			)
			.all(...contactIds, ...contactIds, ...contactIds) as { a: string }[]
	).map((r) => r.a);
}

/**
 * Whose address it was at a time, for a mail that names nobody (dropped before admission): the person the
 * owner had stored it for, else the account an earlier mail had created; when nobody held it then, the next
 * one to, else the last one who did. Null: nobody ever.
 *
 * A stretch from before migration 054 has no start. One person at a time has an address stored, and a mail
 * creates an account only for an address nobody has stored: so it began after every stretch that ended, and
 * every account that was created, before its own end.
 *
 * Known limit: before 054 only a person's last stretch was kept, so "A, then B, then A again" reads as "B,
 * then A", and mail from A's first time counts as B's. The records of the two are the same; nothing here can
 * tell them apart. Stretches that ended since 054 have both dates.
 */
export function emailHolderAt(db: Db, address: string, at: string): string | null {
	const rows = db
		.prepare(
			`SELECT contact_id AS id, set_at AS since, NULL AS until, 1 AS stored FROM contact_emails WHERE lower(address) = @a
			 UNION ALL SELECT contact_id, held_from, replaced_at, 1 FROM contact_email_history WHERE address = @a
			 UNION ALL SELECT contact_id, created_at, NULL, 0 FROM channel_bindings WHERE channel = 'email' AND lower(external_id) = @a`,
		)
		.all({ a: address.toLowerCase() }) as {
		id: string;
		since: string | null;
		until: string | null;
		stored: number;
	}[];
	const startOf = (until: string) =>
		rows
			.map((r) => (r.stored ? r.until : r.since) ?? "")
			.filter((t) => t < until)
			.reduce((a, b) => (a > b ? a : b), "");
	const claims = rows
		.map((r) => ({ ...r, since: r.since ?? startOf(r.until ?? "") }))
		.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : a.stored - b.stored));
	const then = claims.filter((c) => c.since <= at && (c.until === null || at <= c.until));
	const last = [...claims].sort((a, b) => ((a.until ?? "") < (b.until ?? "") ? -1 : 1)).at(-1);
	return (then.findLast((c) => c.stored) ?? then.at(-1) ?? claims.find((c) => c.since > at) ?? last)?.id ?? null;
}

export function setEmail(db: Db, contactId: string, address: string, by: string, at: string): void {
	if (emailOf(db, contactId)?.toLowerCase() !== address.toLowerCase()) keepOldEmail(db, contactId, at);
	db.prepare(
		`INSERT INTO contact_emails (contact_id, address, set_by, set_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT (contact_id) DO UPDATE SET address = excluded.address, set_by = excluded.set_by,
			set_at = CASE WHEN lower(address) = lower(excluded.address) THEN set_at ELSE excluded.set_at END`,
	).run(contactId, address, by, at);
}

export function clearEmail(db: Db, contactId: string, at: string): boolean {
	keepOldEmail(db, contactId, at);
	return db.prepare("DELETE FROM contact_emails WHERE contact_id = ?").run(contactId).changes > 0;
}

export function insertSentEmail(db: Db, m: SentEmail): boolean {
	return (
		db
			.prepare(
				`INSERT OR IGNORE INTO sent_emails (id, dedup_key, recipient_contact_id, recipient_scope, address, subject, text,
					requested_event_id, requested_via, requested_by, requester_contact_id, requester_scope, created_at)
				 VALUES (@id, @dedup_key, @recipient_contact_id, @recipient_scope, @address, @subject, @text,
					@requested_event_id, @requested_via, @requested_by, @requester_contact_id, @requester_scope, @created_at)`,
			)
			.run(m).changes > 0
	);
}

export function sentEmailByKey(db: Db, dedupKey: string): SentEmail | undefined {
	return db.prepare("SELECT * FROM sent_emails WHERE dedup_key = ?").get(dedupKey) as SentEmail | undefined;
}

/** `/sent`'s email part: the latest mails, with the state their action rests on. */
export function emailReportLines(db: Db, limit = 20): string[] {
	const rows = db
		.prepare(
			`SELECT m.*, a.id AS action_id, a.state, c.display_name, r.display_name AS requester FROM sent_emails m
			 LEFT JOIN ${EMAIL_ACTION_JOIN} LEFT JOIN contacts c ON c.id = m.recipient_contact_id
			 LEFT JOIN contacts r ON r.id = m.requester_contact_id
			 ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
		)
		.all(limit) as (SentEmail & {
		action_id: string | null;
		state: string | null;
		display_name: string | null;
		requester: string | null;
	})[];
	if (rows.length === 0) return [];
	return [
		"",
		`emails Iyye sent (latest ${limit}; delivered = accepted by the mail server, not read):`,
		...rows.map((r) => {
			const to =
				r.recipient_contact_id === "owner"
					? "you"
					: r.display_name
						? `${r.display_name} <${r.address}>`
						: r.address;
			const asked =
				r.requested_by === "owner"
					? `asked by you in the ${r.requested_via}`
					: `asked by ${JSON.stringify((r.requester ?? "a contact").slice(0, 64))} ${r.requested_via === "email" ? "by" : "on"} ${r.requested_via}`;
			return `  ${localStamp(r.created_at)} to ${to} (${asked}) · ${r.state ?? "not sent"} · ${JSON.stringify(r.subject.slice(0, 80))}`;
		}),
	];
}
