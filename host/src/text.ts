// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/** Angle brackets made harmless: quoted data can never open or close one of the host's own tags. */
export function neutral(s: string): string {
	return s.replace(/</g, "‹").replace(/>/g, "›");
}

/** A literal text inside a regular expression. */
export function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
