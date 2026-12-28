// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import { inspect } from "node:util";

/** Angle brackets made harmless: quoted data can never open or close one of the host's own tags. */
export function neutral(s: string): string {
	return s.replace(/</g, "‹").replace(/>/g, "›");
}

/** What an error says, whatever was thrown or rejected with (`null` included). */
export function errorText(err: unknown): string {
	return err instanceof Error ? err.message : inspect(err);
}

/** What `/forget` leaves in place of a person's words. The outbox never sends it. */
export const FORGOTTEN = "[forgotten]";

/** A literal text inside a regular expression. */
export function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
