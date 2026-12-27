// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * A PDF as `web_fetch` shows it (plan 0.004 §12): whole pages from `page` on,
 * or with `find` the parts of the whole file about some words, each with its
 * page number. Scanned pages are read by the vision model only when the call
 * needs them, a few at a time, for those who may use that model; the others
 * are told which pages are pictures.
 */

import { neutral } from "../text.ts";
import { foundLine } from "./history.ts";
import { type Found, findPassages } from "./passages.ts";
import type { PageReader, PdfDoc, PdfTools } from "./pdf.ts";

/** Scanned pages read in one call. */
export const SCANS_PER_CALL = 3;

/**
 * Stands in the result's first line, before the address, whenever the text shown holds a model's reading of a
 * picture: `facts/store.ts` then never takes the result for an observation, and the pages read are counted by it.
 */
const READ_NOTE = (now: number) => `; partly a vision model's reading of scanned pages, ${now} of them read now`;
const READ_MARK = /^Web content \([^)]*a vision model's reading of scanned pages, (\d+) of them read now\)/;

/** Scanned pages this result had read, or null when it holds no model's reading. */
export function scansReadIn(result: string): number | null {
	const m = READ_MARK.exec(result);
	return m ? Number(m[1]) : null;
}

export interface ScanAccess {
	/** Null: scanned pages cannot be read in this conversation, for this reason. */
	read: PageReader | null;
	why: string;
	/** Pages that may still be read today. */
	left: number;
}

export interface PdfView {
	/** For the result's first line. */
	note: string;
	body: string;
}

export async function viewPdf(
	doc: PdfDoc,
	/** Null when no page is left to draw. */
	bytes: Buffer | null,
	pdf: PdfTools,
	scans: ScanAccess,
	ask: { page: number; find: string; maxChars: number },
	signal: AbortSignal | undefined,
): Promise<PdfView> {
	const last = doc.pages.length;
	const from = Math.max(1, Math.min(last, ask.page));
	let readNow = 0;
	let trouble: string | null = null;

	const read = async (wanted: number[]): Promise<void> => {
		if (wanted.length === 0 || !scans.read || !bytes) return;
		if (scans.left <= 0) {
			trouble = "the daily limit for reading scanned pages in this conversation is used up";
			return;
		}
		const numbers = wanted.slice(0, Math.min(SCANS_PER_CALL, scans.left));
		try {
			const pictures = await pdf.render(bytes, numbers, signal);
			const r = await scans.read(pictures, signal);
			for (const [n, text] of r.texts) doc.pages[n - 1] = { text, kind: "read" };
			readNow = r.texts.size;
			trouble = r.problem ?? (pictures.size < numbers.length ? "some pages could not be drawn" : null);
		} catch (err) {
			trouble = (err as Error).message;
		}
	};

	const shown = new Set<number>();
	const lines: string[] = [];
	if (ask.find) {
		let whole = joined(doc);
		let found = findPassages(whole.text, ask.find, { maxChars: ask.maxChars / 2 });
		// Only the exact words settle it: scattered ones elsewhere must not hide a scan that has them all.
		if (found.how !== "phrase") {
			const unread = unreadPages(doc);
			await read([...unread.filter((n) => n >= from), ...unread.filter((n) => n < from)]);
			if (readNow > 0) {
				whole = joined(doc);
				found = findPassages(whole.text, ask.find, { maxChars: ask.maxChars / 2 });
			}
		}
		if (found.how === "none")
			lines.push(
				`Nothing in the ${unreadPages(doc).length ? "pages read so far" : "PDF"} has ${JSON.stringify(neutral(ask.find))}. Give other words, or page to read from a page on.`,
			);
		else lines.push(foundLine(found, ask.find), "", neutral(byPage(found, whole, shown)));
	} else {
		// The scans among the pages this call will show.
		const wanted: number[] = [];
		for (let n = from, room = ask.maxChars; n <= last && room > 0; n++) {
			const p = doc.pages[n - 1]!;
			if (p.kind === "scan" && scans.read) {
				if (wanted.length === SCANS_PER_CALL) break;
				wanted.push(n);
				room -= 2000;
			} else room -= p.text.length;
		}
		await read(wanted);
		let room = ask.maxChars;
		let cut = false;
		let next = from;
		for (; next <= last; next++) {
			const p = doc.pages[next - 1]!;
			const text = neutral(p.text);
			// Stop before a scan the next call can read, rather than pass over it.
			if (p.kind === "scan" && scans.read && scans.left > readNow && !trouble && shown.size > 0) break;
			if (text.length > room && shown.size > 0) break;
			// A picture nobody read, with nothing to show: the list below names it.
			if (p.kind === "scan" && text === "") continue;
			const label = p.kind === "scan" ? " (a picture, not read)" : p.kind === "read" ? " (scanned)" : "";
			lines.push(`[page ${next}]${label}`, text.slice(0, room), "");
			shown.add(next);
			cut = text.length > room;
			room -= text.length + 20;
			if (cut) {
				next++;
				break;
			}
		}
		const rest = [
			...(cut ? [`page ${next - 1} is cut: find gives its other parts`] : []),
			...(next <= last ? [`to read on, call web_fetch again with page ${next}`] : []),
			...(cut || next <= last ? ["with find set to a few words, get the parts of the whole PDF about them"] : []),
		];
		lines.push(
			`[Shown: ${shown.size ? pagesText([...shown]) : "no page"} of ${doc.total}${rest.length ? `; ${rest.join("; ")}` : ""}]`,
		);
	}

	const unread = unreadPages(doc);
	if (trouble) lines.push("", `[Not all scanned pages could be read: ${trouble}. Say so if it matters]`);
	if (unread.length)
		lines.push(
			"",
			`[Pictures without text (scans), not read: ${pagesText(unread)}. ${scans.read ? `Up to ${SCANS_PER_CALL} are read in a call: give page` : `They cannot be read here: ${scans.why}`}]`,
		);
	if (doc.total > last) lines.push("", `[Only the first ${last} of its ${doc.total} pages were read]`);
	const byModel = readNow > 0 || [...shown].some((n) => doc.pages[n - 1]!.kind === "read");
	return { note: byModel ? READ_NOTE(readNow) : "", body: lines.join("\n") };
}

export function unreadPages(doc: PdfDoc): number[] {
	return doc.pages.flatMap((p, i) => (p.kind === "scan" ? [i + 1] : []));
}

/** All pages as one text, and where each begins in it. */
function joined(doc: PdfDoc): { text: string; starts: number[] } {
	const starts: number[] = [];
	let text = "";
	for (const p of doc.pages) {
		starts.push(text.length);
		text += `${p.text}\n\n`;
	}
	return { text, starts };
}

/** The passages, cut where a page ends, each part under its page's number. */
function byPage(found: Found, whole: { text: string; starts: number[] }, shown: Set<number>): string {
	return found.passages
		.map((p) =>
			whole.starts
				.flatMap((start, i) => {
					const end = whole.starts[i + 1] ?? whole.text.length;
					const part = whole.text.slice(Math.max(start, p.start), Math.max(start, Math.min(end, p.end))).trim();
					if (!part) return [];
					shown.add(i + 1);
					return [`[page ${i + 1}]\n${part}`];
				})
				.join("\n\n"),
		)
		.join("\n…\n");
}

/** "page 3", "pages 1–4, 7". */
export function pagesText(pages: number[]): string {
	const runs: [number, number][] = [];
	for (const n of [...pages].sort((a, b) => a - b)) {
		const r = runs.at(-1);
		if (r && n === r[1] + 1) r[1] = n;
		else runs.push([n, n]);
	}
	const shown = runs.slice(0, 12).map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`));
	return `${pages.length === 1 ? "page" : "pages"} ${shown.join(", ")}${runs.length > 12 ? ", …" : ""}`;
}
