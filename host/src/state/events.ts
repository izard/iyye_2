// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type { Channel } from "../channels/types.ts";
import type { Db } from "./db.ts";

/** `ignored` (plan 0.015): a mail Iyye read and decided not to answer, neither answered nor failed. */
export type EventStatus = "admitted" | "answered" | "dropped" | "ignored";

export interface EventRow {
	id: string;
	dedup_key: string;
	channel: Channel;
	external_ref: string | null;
	principal_contact_id: string | null;
	scope: string | null;
	observed_at: string | null;
	received_at: string;
	payload_json: string;
	status: EventStatus;
	drop_reason: string | null;
}

export interface NewEvent {
	id: string;
	dedupKey: string;
	channel: Channel;
	externalRef: string | null;
	principalContactId: string | null;
	scope: string | null;
	observedAt: string | null;
	receivedAt: string;
	payload: unknown;
	status: "admitted" | "dropped";
	dropReason: string | null;
}

/** Insert unless the dedup key already exists. Returns true when a row was written. */
export function insertEventIfNew(db: Db, e: NewEvent): boolean {
	const info = db
		.prepare(
			`INSERT INTO events (id, dedup_key, channel, external_ref, principal_contact_id, scope,
				observed_at, received_at, payload_json, status, drop_reason)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (dedup_key) DO NOTHING`,
		)
		.run(
			e.id,
			e.dedupKey,
			e.channel,
			e.externalRef,
			e.principalContactId,
			e.scope,
			e.observedAt,
			e.receivedAt,
			JSON.stringify(e.payload),
			e.status,
			e.dropReason,
		);
	return info.changes === 1;
}

/**
 * A mail's dedup key without its Message-ID (which names the sender's domain): what `/forget` leaves, and
 * admission still knows a second copy by. A key without one (`email:<uidvalidity>:<uid>`) stays as it is.
 */
export function hashedMailKey(dedupKey: string): string {
	return /^email:(?:\d+:\d+|sha256:[0-9a-f]{64})$/.test(dedupKey)
		? dedupKey
		: `email:sha256:${createHash("sha256").update(dedupKey).digest("hex")}`;
}

export function getEventByDedupKey(db: Db, dedupKey: string): EventRow | undefined {
	return db.prepare("SELECT * FROM events WHERE dedup_key = ?").get(dedupKey) as EventRow | undefined;
}

export function getEvent(db: Db, id: string): EventRow | undefined {
	return db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow | undefined;
}

/** What a message with an image says in place of it: the image itself reaches a model only through a tool. */
export const IMAGE_MARK = "[sent an image]";

/**
 * The text the sender wrote (web: `text`; Telegram: `message.text`, after `IMAGE_MARK` when an image came with
 * it; email: its subject and its own words, quoted earlier messages cut).
 */
export function messageText(event: EventRow): string {
	const payload = JSON.parse(event.payload_json) as {
		text?: unknown;
		subject?: unknown;
		message?: { text?: unknown; image?: unknown };
	};
	if (event.channel === "email") {
		const subject = typeof payload.subject === "string" ? payload.subject : "";
		const body = typeof payload.text === "string" ? payload.text : "";
		return subject ? `Subject: ${subject}\n\n${body}`.trim() : body;
	}
	const raw = event.channel === "web" ? payload.text : payload.message?.text;
	const text = typeof raw === "string" ? raw : "";
	if (event.channel === "telegram" && payload.message?.image)
		return text.trim() ? `${IMAGE_MARK} ${text}` : IMAGE_MARK;
	return text;
}
