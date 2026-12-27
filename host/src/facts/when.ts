// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * The dates a recalled fact carries, in words (2026-12-27): when its value
 * began, when that was said, and that it was about a time now past.
 *
 * - **A start date is shown only when it is not the day the fact was said:**
 *   the extractor puts that day in when the text names none, so on its own it
 *   is nobody's statement. Nor is a lasting fact's date a day earlier shown: on
 *   the live ledger (2026-12-27) most of those were the extracting model's slip.
 * - **Nothing is left out for its time frame,** only marked: "how was I on
 *   Monday?" needs Monday's facts, and the extracting model's time frames are
 *   rough. For the same reason `session` is not marked at all: it was given
 *   to lasting facts too (someone's profession).
 */

/** `recent` means days or weeks; past this it is marked. */
const RECENT_DAYS = 30;

/** Whole local calendar days from `iso` to `now`. */
export function daysSince(iso: string, now: Date): number {
	const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
	return Math.round((day(now) - day(new Date(iso))) / 86_400_000);
}

export function ago(iso: string, now: Date): string {
	const days = daysSince(iso, now);
	return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
}

/** True when `validFrom` is worth telling: not the day the fact was said (the default, a UTC day), nor a slip off it. */
export function statedStart(timeFrame: string, validFrom: string, saidAt: string): boolean {
	const early = (Date.parse(saidAt.slice(0, 10)) - Date.parse(validFrom.slice(0, 10))) / 86_400_000;
	return early !== 0 && !(early === 1 && timeFrame !== "dated");
}

/** " (since 2024-03-01)", for a start date someone stated. */
export function startNote(timeFrame: string, validFrom: string, now: Date): string {
	const day = validFrom.slice(0, 10);
	if (day > now.toISOString().slice(0, 10)) return ` (from ${day}, not yet)`;
	// A dated fact is an event (an appointment, a release): it did not start holding then.
	return timeFrame === "dated" ? ` (dated ${day})` : ` (since ${day})`;
}

/** What to say of a fact last said at `saidAt` whose time frame has passed; null while it has not. */
export function lapsed(timeFrame: string, saidAt: string, now: Date): string | null {
	const days = daysSince(saidAt, now);
	if ((timeFrame === "ephemeral" || timeFrame === "today") && days >= 1) return "about that day only";
	if (timeFrame === "recent" && days > RECENT_DAYS) return "may have changed since";
	return null;
}
