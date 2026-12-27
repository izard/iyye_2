// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a text names a person (`/forget`, plan 0.002 L6; owner decision
 * 2026-10-19). Without a record of which memory fed each reply, the only way
 * to find Iyye's stored words that may quote someone is their name: whole
 * words, any case, every name the person and their linked accounts carry.
 * It errs both ways, and the owner sees the count before confirming: a
 * namesake's text goes too, and a quote that never names them stays.
 */

import { accountsOf, type Contact } from "../state/contacts.ts";
import type { Db } from "../state/db.ts";
import { escapeRe } from "../text.ts";

/** Names shorter than this would match inside ordinary text ("Al", "Bo"): they are not looked for. */
export const MIN_NAME_CHARS = 3;

export function personNames(db: Db, person: Contact): string[] {
	const names = [person.display_name, ...accountsOf(db, person.id).map((a) => a.display_name)]
		.map((n) => n.trim().replace(/\s+/g, " "))
		.filter((n) => [...n].length >= MIN_NAME_CHARS);
	return [...new Set(names.map((n) => n.toLowerCase()))];
}

/**
 * One pattern for all the names: whole words only (no letter or digit beside them; `_Julia_` in Markdown is a
 * mention), any case, any script, across any white space.
 */
export function mentionPattern(names: readonly string[]): RegExp | null {
	const alts = names
		.map((n) => n.trim())
		.filter(Boolean)
		.map((n) => n.split(/\s+/).map(escapeRe).join("\\s+"));
	if (alts.length === 0) return null;
	return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts.join("|")})(?![\\p{L}\\p{N}])`, "iu");
}

export function mentionsAny(text: string, names: readonly string[]): boolean {
	const re = mentionPattern(names);
	return re !== null && re.test(text);
}

/** A name or word in a question, with no letter beside it (a digit may be), for recall: `/forget` uses `mentionsAny`. */
export function wordIn(word: string, text: string): boolean {
	const t = text.toLowerCase();
	const w = word.toLowerCase();
	for (let i = t.indexOf(w); i >= 0; i = t.indexOf(w, i + 1)) {
		const before = t[i - 1];
		const after = t[i + w.length];
		if ((!before || !/\p{L}/u.test(before)) && (!after || !/\p{L}/u.test(after))) return true;
	}
	return false;
}
