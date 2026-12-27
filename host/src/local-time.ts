// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * Times as people here read them: in the machine's own time zone. Records keep
 * UTC (ISO strings); everything shown to a person goes through these, so one
 * report never mixes two zones. `motivation/{actor,budget}.ts` keep their own
 * copies: they are part of the trial's fingerprint.
 */

const two = (n: number) => String(n).padStart(2, "0");

/** The local day: "2026-12-27". */
export function localDay(d: Date): string {
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The last local midnight, as records store times. */
export function startOfDay(d: Date): string {
	const s = new Date(d);
	s.setHours(0, 0, 0, 0);
	return s.toISOString();
}

/** The local time of day: "09:05". */
export function clockTime(at: Date | string): string {
	return new Date(at).toTimeString().slice(0, 5);
}

/** A recorded time as local "2026-12-27 09:05"; anything that is not a time comes back unchanged. */
export function localStamp(iso: string): string {
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? iso : `${localDay(d)} ${clockTime(d)}`;
}
