// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import { viaOf } from "../outbox/outbox.ts";
import { accountsOf, getContact, OWNER_CONTACT_ID } from "../state/contacts.ts";
import type { Db } from "../state/db.ts";
import type { ToolContext } from "./broker.ts";

/** The person whose turn asks for something to be sent to someone else. */
export interface PersonAsking {
	kind: "owner" | "contact";
	contactId: string;
	/** As labels and the owner's notices name them. */
	name: string;
	scope: string;
	via: string;
	eventId: string | null;
}

/**
 * Who may have something sent in their name (`telegram_send`, `email_send`): the owner, or a contact the owner
 * trusts **right now**. From the kernel's context only, never from the model; trust is read again here, since it
 * may have been revoked mid-turn. Iyye's own work is nobody asking: a tool that allows it decides that first.
 */
export function personAsking(
	db: Db,
	ctx: ToolContext,
	refusal: { noTurn: string; notTrusted: string },
): PersonAsking | string {
	if (ctx.principal === "iyye" || !ctx.turn) return refusal.noTurn;
	const from = { scope: ctx.scope, via: viaOf(ctx.turn.route), eventId: ctx.turn.eventId };
	if (ctx.principal === "owner") return { kind: "owner", contactId: OWNER_CONTACT_ID, name: ownerName(db), ...from };
	const c = getContact(db, ctx.turn.contactId);
	if (!c || c.trusted !== 1) return refusal.notTrusted;
	return { kind: "contact", contactId: c.id, name: c.display_name, ...from };
}

/** The owner's name from their linked Telegram account, if any. */
export function ownerName(db: Db): string {
	const owner = getContact(db, OWNER_CONTACT_ID);
	const linked = accountsOf(db, OWNER_CONTACT_ID)[0]?.display_name;
	return linked ?? (owner && owner.display_name !== "Owner" ? owner.display_name : "the owner");
}
