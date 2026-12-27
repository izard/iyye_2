// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * Request-local trimming of earlier tool results (plan 0.004 follow-up, the
 * 2026-10-03 Telegram incident). Pi keeps every tool result in the
 * conversation, so a web page read once (up to 8,000 characters) was re-sent
 * with every later message: slower each turn, and the context filled up.
 *
 * In the request only (Pi restores the messages afterwards; the transcript
 * stays complete), a large tool result from an *earlier* turn becomes a
 * one-line stub that keeps its first line: the search query or page URL. The
 * current turn's results are never touched, including during a recovery step
 * (whose host note is not a turn boundary).
 *
 * A session with the `history` toolkit can read such a result again: its stub
 * carries a ref (`open_result`).
 *
 * Caching: the first request after a turn with large results changes its
 * tail once (the results become stubs), then stays stable.
 */

import { createHash } from "node:crypto";

/** Tool results longer than this, from earlier turns, are replaced by a stub. */
export const TRIM_ABOVE_CHARS = 1000;

/** The host's own recovery note: a user-role message that is not a new turn. */
export const HOST_NOTE_PREFIX = "[Note from Iyye's host, not from the person]";

interface Msg {
	role: string;
	content?: unknown;
	toolName?: string;
	toolCallId?: string;
}

/**
 * A result's name in this conversation, from the result itself (its call's id alone may repeat with some models),
 * so it stays the same when older messages are compacted.
 */
export function resultRef(m: { toolCallId?: string; toolName?: string; content?: unknown }): string {
	const of = JSON.stringify([m.toolCallId, m.toolName, text({ role: "toolResult", content: m.content })]);
	return `r${createHash("sha256").update(of).digest("hex").slice(0, 6)}`;
}

/** The host's line on how far a turn has come, added to a tool's result (`progressLine`). */
export const PROGRESS_PREFIX = "[Host: ";

function text(m: Msg): string {
	if (typeof m.content === "string") return m.content;
	if (!Array.isArray(m.content)) return "";
	return m.content.map((c: { type?: string; text?: string }) => (c.type === "text" ? (c.text ?? "") : "")).join("");
}

/** The index of the message that starts the current turn: the latest person-written user message. */
export function currentTurnStart(messages: readonly Msg[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "user" && !text(m).startsWith(HOST_NOTE_PREFIX) && !text(m).startsWith("<memory>")) return i;
	}
	return -1;
}

/**
 * A copy of `messages` with large tool results before the current turn replaced by stubs. `openable`: whether
 * this session can read that tool's result again with `open_result`.
 */
export function trimEarlierToolResults<T extends Msg>(
	messages: readonly T[],
	openable: (tool: string) => boolean = () => false,
): T[] {
	const start = currentTurnStart(messages);
	return messages.map((m, i) => {
		if (i >= start || m.role !== "toolResult") return m;
		const body = text(m);
		if (body.length <= TRIM_ABOVE_CHARS) return m;
		const again =
			m.toolName && openable(m.toolName)
				? `read it again with open_result, ref ${resultRef(m)}, if you need its content`
				: "call the tool again if you need its content";
		const first = body.split("\n", 1)[0]!.slice(0, 300);
		return {
			...m,
			content: [
				{
					type: "text",
					text: `[Earlier ${m.toolName ?? "tool"} result, ${body.length} characters, not repeated here. It began: ${first} — ${again}.]`,
				},
			],
		};
	});
}

/**
 * How far this turn has come, for the model to pace itself by (2026-12-27; after Freehand's meter,
 * arXiv 2612.02442): from its third call on, since most turns make one or two. It ends the tool's own result, so
 * it is part of the conversation from then on and nothing sent earlier ever changes; it is not in `tool_calls`,
 * whose figures can ground an answer.
 */
export function progressLine(
	p: { used: number; max: number },
	context?: { tokens: number | null; contextWindow: number },
): string | null {
	if (p.used < 3) return null;
	const left = Math.max(0, p.max - p.used);
	const k = (n: number) => `${Math.round(n / 1000)}k`;
	const room = context?.tokens
		? ` The conversation fills ${k(context.tokens)} of ${k(context.contextWindow)} tokens.`
		: "";
	const pace =
		left === 0
			? " No calls are left: answer now."
			: left <= 2
				? " Answer with what you have unless a call is essential."
				: "";
	return `${PROGRESS_PREFIX}tool call ${p.used} of at most ${p.max} for this reply.${room}${pace}]`;
}
