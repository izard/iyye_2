// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * The places in a long text where something is said (2026-12-27; after JAZ,
 * arXiv 2609.26891: a small model that may search a text it has already met
 * does better than one that is handed a cut of it). No model and no index:
 * the exact phrase first, any case and any white space; when it is nowhere,
 * the stretches that hold most of its words, the rarer ones counting more.
 * A word is matched by its beginning, so an inflected one still finds its
 * other forms («Джулии» finds «Джулия»).
 */

import { escapeRe } from "../text.ts";

export interface Passage {
	start: number;
	end: number;
	text: string;
}

export interface Found {
	/** phrase: the words as asked, in that order; words: only (some of) the words, near each other. */
	how: "phrase" | "words" | "none";
	/** In the text's own order. */
	passages: Passage[];
	/** Places the phrase occurs (at most `MAX_HITS`), or stretches worth showing; more than are shown when room ran out. */
	matches: number;
	/** Words of the question that occur nowhere in the text. */
	missing: string[];
}

const MAX_HITS = 2000;
/** Scripts written without spaces: a word there may start right after another. */
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}]/u;

/** A pattern for text that begins with `s` at the start of a word. */
function starting(s: string): string {
	const body = s
		.split(/\s+/)
		.map((w) => escapeRe(w).replace(/[её]/giu, "[её]"))
		.join("\\s+");
	return UNSPACED.test(s[0] ?? "") || !/[\p{L}\p{N}]/u.test(s[0] ?? "") ? body : `(?<![\\p{L}\\p{N}])${body}`;
}

/** A word without its likely ending. */
function stem(w: string): string {
	const c = [...w];
	if (/\d/.test(w) || c.length < 5) return w;
	return c.slice(0, c.length === 5 ? -1 : -2).join("");
}

function hits(text: string, pattern: string): number[] {
	const out: number[] = [];
	for (const m of text.matchAll(new RegExp(pattern, "giu"))) {
		out.push(m.index);
		if (out.length >= MAX_HITS) break;
	}
	return out;
}

export function findPassages(
	text: string,
	query: string,
	o: { maxChars: number; before?: number; after?: number },
): Found {
	const before = o.before ?? 250;
	const after = o.after ?? 550;
	const asked = query
		.trim()
		.replace(/^["'“”«»]+|["'“”«»]+$/gu, "")
		.replace(/\s+/g, " ");
	if (!asked) return { how: "none", passages: [], matches: 0, missing: [] };

	const phrase = hits(text, starting(asked));
	if (phrase.length > 0) {
		return {
			how: "phrase",
			passages: cut(text, phrase, before, after, o.maxChars),
			matches: phrase.length,
			missing: [],
		};
	}

	const all = [...new Set(asked.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
	const long = all.filter((w) => [...w].length >= 3 || /\d/.test(w) || UNSPACED.test(w));
	const words = long.length > 0 ? long : all;
	const found = words.map((w) => ({ w, at: hits(text, starting(stem(w))) }));
	const missing = found.filter((f) => f.at.length === 0).map((f) => f.w);
	const places = found
		.flatMap((f, i) => f.at.map((at) => ({ at, i, weight: 1 / Math.log2(1 + f.at.length) })))
		.sort((a, b) => a.at - b.at);
	if (places.length === 0) return { how: "none", passages: [], matches: 0, missing };
	// Each place opens a stretch; its worth is the distinct words the stretch holds.
	const scored = places.map((p, k) => {
		const seen = new Map<number, number>();
		for (let j = k; j < places.length && places[j]!.at < p.at + after; j++) seen.set(places[j]!.i, places[j]!.weight);
		return { at: p.at, held: seen.size, score: [...seen.values()].reduce((a, b) => a + b, 0) };
	});
	const most = Math.max(...scored.map((s) => s.held));
	const starts: number[] = [];
	for (const s of scored.sort((a, b) => b.held - a.held || b.score - a.score || a.at - b.at)) {
		// A stretch with less than half of what the best one holds is an accident of common words.
		if (s.held * 2 < most) break;
		if (starts.every((x) => Math.abs(x - s.at) >= after)) starts.push(s.at);
		if (starts.length >= 50) break;
	}
	return { how: "words", passages: cut(text, starts, before, after, o.maxChars), matches: starts.length, missing };
}

/** Stretches around these places, taken in the given order while there is room, joined where they touch. */
function cut(text: string, at: readonly number[], before: number, after: number, maxChars: number): Passage[] {
	const taken: { start: number; end: number }[] = [];
	let room = maxChars;
	for (const a of at) {
		if (taken.some((t) => a >= t.start && a < t.end - 80)) continue;
		let start = edge(text, Math.max(0, a - before), a, 1);
		let end = edge(text, Math.min(text.length, a + after), a, -1);
		for (const t of taken) {
			if (start < t.end && end > t.end) start = Math.max(start, t.end);
			if (end > t.start && start < t.start) end = Math.min(end, t.start);
		}
		if (end - start > room) {
			if (taken.length > 0) break;
			end = start + room;
		}
		room -= end - start;
		taken.push({ start, end });
	}
	const joined: { start: number; end: number }[] = [];
	for (const t of taken.sort((a, b) => a.start - b.start)) {
		const last = joined.at(-1);
		if (last && t.start <= last.end) last.end = Math.max(last.end, t.end);
		else joined.push({ ...t });
	}
	return joined.map((t) => ({ ...t, text: text.slice(t.start, t.end).trim() })).filter((p) => p.text !== "");
}

/** Move a cut inwards to white space, so no word is split; a line's own edge when one is near. */
function edge(text: string, i: number, towards: number, step: 1 | -1): number {
	if (i <= 0 || i >= text.length) return i;
	let space = -1;
	for (let j = i, n = 0; n < 120 && (step === 1 ? j < towards : j > towards); j += step, n++) {
		const c = text[j]!;
		if (c === "\n") return step === 1 ? j + 1 : j;
		if (space < 0 && /\s/.test(c)) space = step === 1 ? j + 1 : j;
	}
	return space < 0 ? i : space;
}
