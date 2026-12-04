// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * "Ask the thinking model" (owner decision 2026-10-09, widening plan 0.012):
 * the owner's turns, and since 2026-10-19 trusted contacts' (owner decision:
 * trust alone grants `act` toolkits), may hand one self-contained question to
 * the reasoning model on the owner's other machine (the MBP) and get its
 * answer back.
 *
 * - Effect `act`: the owner and contacts the owner trusts. Never untrusted
 *   contacts, never background work (whose model this already is). The daily
 *   limit is shared by everyone who may ask.
 * - The model sees only the question the session wrote: no conversation, no
 *   memory, no tools, no session kept anywhere. Its reasoning is not returned,
 *   only its answer.
 * - It takes the other machine's device slot as a person's job: background work
 *   there gives way, and nothing waits behind a chat on this machine.
 * - No time limit (owner directive: a slow answer beats a timed-out one); the
 *   answer is streamed, so a long think never looks like a hang. The turn's
 *   own cancellation stops it.
 * - Bounded by a daily number of answered questions.
 * - While the other machine is away, the turn is told so before it starts (`Toolkit.note`, 2026-11-14): the
 *   tool stays declared (a change in the declared tools reprocesses the conversation), a call is still refused.
 * - The session picks the reasoning effort per question (owner decision
 *   2026-10-20): `low`, `medium` or `xhigh`, the levels Qwen3.8's template
 *   knows, sent as `chat_template_kwargs.reasoning_effort`. Left out, it is
 *   `medium`; the template's own default is `xhigh`, which spent 30k+ reasoning
 *   tokens on every question.
 * - A local stand-in (owner decision 2026-12-04, `IYYE2_THINKING_LOCAL`): while the other machine cannot be
 *   asked as a call starts, or when there is none, the question goes to a model on this machine's router whose
 *   template knows reasoning depths (`qwen4-35b`), at `high` (the session's `low` or `medium`) or `xhigh`. Only
 *   while that model is already loaded: it is never loaded for this. It runs inside the asking turn, which
 *   already holds this machine's device slot (as `look_at_image` does). No note is given while the stand-in
 *   can answer; the answer says who gave it. A call that failed on the other machine is never asked again
 *   here (a second long wait).
 */

import { Type } from "typebox";
import type { Logger } from "../log.ts";
import type { ModelLease, OpResult } from "../models/manager.ts";
import type { Registry } from "../models/registry.ts";
import { type StreamedChat, streamChat } from "../models/stream.ts";
import type { Db } from "../state/db.ts";
import { type IyyeTool, shorten, type Toolkit } from "./broker.ts";

export const THINKING_TOOLKIT = "thinking";
export const ASK_THINKING_TOOL = "ask_thinking_model";
const ANSWERED = "The thinking model answered";
/** The local stand-in's answered results (owner decision 2026-12-04); counted with the thinking model's. */
const LOCAL_ANSWERED = "The local model answered";
const MAX_QUESTION_CHARS = 8000;
const MAX_ANSWER_CHARS = 8000;
/**
 * rapid-mlx, cut off by `max_tokens` while still reasoning, puts this notice and the tail of its reasoning in
 * the answer: scratch work, never an answer.
 */
const CUT_OFF_MID_THOUGHT = "[truncated — reasoning incomplete";

/**
 * One streamed completion with thinking on: the answer text (reasoning dropped), whether it was cut off, and
 * why it stopped early when it failed partway (`error`).
 */
export type ThinkComplete = (
	model: string,
	question: string,
	signal: AbortSignal,
	/** The template's own name for the reasoning effort. */
	effort: string,
) => Promise<StreamedChat>;

export type ThinkingEffort = "low" | "medium" | "xhigh";
export const DEFAULT_THINKING_EFFORT: ThinkingEffort = "medium";

/** The local stand-in (owner decision 2026-12-04). */
export interface LocalThinking {
	/** A registry model on this machine's router whose template knows `high` and `xhigh`. */
	model: string;
	/** `ModelManager.acquire`: a lease on the model only while it is loaded; it never loads it. */
	acquire(name: string): Promise<ModelLease | OpResult>;
	/** Whether the model is loaded as far as the host knows (for the turn's note; the lease decides). */
	ready(): boolean;
	/** The template's name for the depth an effort asks for: `high` for low and medium, `xhigh` for xhigh. */
	depth(effort: ThinkingEffort): string;
	complete: ThinkComplete;
}

export interface ThinkingDeps {
	db: Db;
	/**
	 * The other machine's model (`qwen38-27b-tak@mbp`), the machine's name (`mbp`), how to lease it, its device
	 * slot and the completion. All left out when there is only the local stand-in.
	 */
	model?: string;
	machine?: string;
	models?: { acquire(name: string): Promise<ModelLease | OpResult> };
	/** The other machine's device slot. */
	device?: { acquire(label: string): Promise<() => void> };
	complete?: ThinkComplete;
	/** The local stand-in, if any (`IYYE2_THINKING_LOCAL`). */
	local?: LocalThinking | null;
	dailyMax: number;
	/**
	 * Why the model cannot be asked right now, in a word or two ("unreachable"); null while it can. It must say
	 * so exactly when `models.acquire` would refuse: the turn is then told before it calls or promises anything.
	 */
	away?: () => string | null;
	energy?: { deviceTime(kind: "chat", ms: number, ref: string): void } | null;
	now?: () => Date;
}

const QUESTION = Type.Object(
	{
		question: Type.String({
			description:
				"The whole question, self-contained: every fact, number and condition the model needs, since it sees nothing else.",
		}),
		effort: Type.Optional(
			Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("xhigh")], {
				description:
					"How hard it should think. low: a quick check or a simple calculation (about a minute). medium (the default): an ordinary puzzle or analysis. xhigh: only a genuinely hard problem where correctness matters most; it can think for half an hour or more.",
			}),
		),
	},
	{ additionalProperties: false },
);

interface Remote {
	model: string;
	machine: string;
	models: { acquire(name: string): Promise<ModelLease | OpResult> };
	device: { acquire(label: string): Promise<() => void> };
	complete: ThinkComplete;
	away?: () => string | null;
}

/** Who answers, in the words of the tool's results. */
interface Answerer {
	/** "The thinking model on mbp" / "The local model qwen4-35b". */
	who: string;
	/** The opening of an answered result, before " after N s"; the daily count looks for it. */
	answered: string;
	/** Said after the time when it answered ("at reasoning xhigh, standing in while …"). */
	detail: string;
	/** The other machine, when a lost lease means a lost connection. */
	machine: string | null;
}

export function thinkingToolkit(d: ThinkingDeps): Toolkit {
	const now = d.now ?? (() => new Date());
	const remote: Remote | null =
		d.model && d.machine && d.models && d.device && d.complete
			? {
					model: d.model,
					machine: d.machine,
					models: d.models,
					device: d.device,
					complete: d.complete,
					...(d.away ? { away: d.away } : {}),
				}
			: null;
	const local = d.local ?? null;
	if (!remote && !local) throw new Error("the thinking toolkit needs the other machine's model or a local one");

	/** One question to one model, its outcome in the tool's words. The caller holds the lease and any device. */
	async function ask(
		a: Answerer,
		model: string,
		complete: ThinkComplete,
		question: { text: string; note: string },
		effort: string,
		lease: ModelLease,
		signal: AbortSignal,
		t0: number,
	): Promise<string> {
		const r = await complete(model, question.text, signal, effort);
		const secs = Math.round((now().getTime() - t0) / 1000);
		const text = r.text.trim();
		// The pass-through lost the other machine mid-answer: say so in its words.
		if (r.error && a.machine && !lease.valid()) r.error = `the connection to ${a.machine} was lost`;
		if (r.error && (!text || text.startsWith(CUT_OFF_MID_THOUGHT)))
			return `${a.who} failed (after ${secs} s) before it answered: ${r.error}. Answer yourself, and say so.`;
		if (r.error) {
			const part = text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)} […]` : text;
			return `${question.note}${a.who} failed partway through its answer (after ${secs} s: ${r.error}). What it wrote before failing is below; it stops mid-way and its conclusion is missing. Use it only as far as it goes, and say that the answer was cut off:\n${part}`;
		}
		if (!text) return `${a.who} gave no answer (after ${secs} s). Answer yourself, and say so.`;
		if (r.truncated && text.startsWith(CUT_OFF_MID_THOUGHT))
			return `${a.who} ran out of room while still reasoning (after ${secs} s) and reached no answer. Answer yourself, and say so.`;
		const clipped = text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)} […]` : text;
		return `${question.note}${a.answered} after ${secs} s${a.detail}${r.truncated ? " (it ran out of room; the answer may be incomplete)" : ""}:\n${clipped}`;
	}

	/** The local stand-in; `why`: why the other machine cannot be asked (null: there is none). */
	async function askLocal(
		lt: LocalThinking,
		question: { text: string; note: string },
		effort: ThinkingEffort,
		why: string | null,
		signal: AbortSignal | undefined,
	): Promise<string> {
		const lease = await lt.acquire(lt.model);
		if (!("release" in lease))
			return remote
				? `Neither the thinking model on ${remote.machine} (${why}) nor the local model ${lt.model} (${lease.message}) is available now. Answer yourself, and say so.`
				: `The local model ${lt.model} is not available now (${lease.message}). Answer yourself, and say so.`;
		const depth = lt.depth(effort);
		const a: Answerer = {
			who: `The local model ${lt.model}`,
			answered: LOCAL_ANSWERED,
			detail: ` (${lt.model} at reasoning ${depth}${remote ? `, standing in because the thinking model on ${remote.machine} is not available: ${why}` : ""})`,
			machine: null,
		};
		const abort = new AbortController();
		const onAbort = () => abort.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		const t0 = now().getTime();
		try {
			if (abort.signal.aborted) return "Stopped.";
			// No device slot: the asking turn already holds this machine's.
			return await ask(a, lt.model, lt.complete, question, depth, lease, abort.signal, t0);
		} catch (err) {
			if (abort.signal.aborted) return "Stopped.";
			return `${a.who} failed: ${(err as Error).message}. Answer yourself, and say so.`;
		} finally {
			signal?.removeEventListener("abort", onAbort);
			lease.release();
		}
	}

	const description = remote
		? `Ask the stronger, slower reasoning model on the owner's other computer (${remote.machine}) one question that needs careful step-by-step thinking: puzzles, riddles, math, logic, tricky analysis. It sees only the question you write, not this conversation, memory or tools, so include everything it needs. It can take several minutes. Returns its final answer; check it before you pass it on.${local ? ` While ${remote.machine} cannot be asked, the local model ${local.model} answers instead, reasoning deeper than in chat (high, or xhigh for effort xhigh); the result says which one answered.` : ""}`
		: `Ask the local model ${local!.model} one question that needs careful step-by-step thinking (puzzles, riddles, math, logic, tricky analysis), in a separate pass that reasons deeper than in chat (high, or xhigh for effort xhigh). It sees only the question you write, not this conversation, memory or tools, so include everything it needs. It can take several minutes. Returns its final answer; check it before you pass it on.`;

	const tool: IyyeTool<typeof QUESTION> = {
		name: ASK_THINKING_TOOL,
		label: "Ask the thinking model",
		description,
		summary: remote
			? `a careful answer from the reasoning model on ${remote.machine}${local ? ` (or ${local.model} here while it is away)` : ""}`
			: `a careful answer from a deeper reasoning pass of ${local!.model}`,
		parameters: QUESTION,
		run: async (p, ctx, signal) => {
			const q = shorten(p.question, MAX_QUESTION_CHARS);
			if (!q.text) return "The question is empty. Write the whole question.";
			const used = answeredToday(d.db, now());
			if (used >= d.dailyMax)
				return `The thinking model's daily limit is used up (${d.dailyMax} questions). Answer yourself, and say so.`;
			const effort = p.effort ?? DEFAULT_THINKING_EFFORT;
			if (!remote) return askLocal(local!, q, effort, null, signal);
			const lease = await remote.models.acquire(remote.model);
			if (!("release" in lease)) {
				if (local) return askLocal(local, q, effort, lease.message, signal);
				return `The thinking model on ${remote.machine} is not available now (${lease.message}). Answer yourself, and say so.`;
			}
			const a: Answerer = {
				who: `The thinking model on ${remote.machine}`,
				answered: ANSWERED,
				detail: "",
				machine: remote.machine,
			};
			const abort = new AbortController();
			const onAbort = () => abort.abort();
			signal?.addEventListener("abort", onAbort, { once: true });
			let release: (() => void) | null = null;
			const t0 = now().getTime();
			try {
				release = await remote.device.acquire(`thinking:${ctx.scope}`);
				if (abort.signal.aborted) return "Stopped.";
				return await ask(a, remote.model, remote.complete, q, effort, lease, abort.signal, t0);
			} catch (err) {
				if (abort.signal.aborted) return "Stopped.";
				if (!lease.valid())
					return `The connection to ${remote.machine} was lost before the thinking model answered. Answer yourself, and say so.`;
				return `The thinking model on ${remote.machine} failed: ${(err as Error).message}. Answer yourself, and say so.`;
			} finally {
				signal?.removeEventListener("abort", onAbort);
				release?.();
				lease.release();
				if (release) d.energy?.deviceTime("chat", now().getTime() - t0, `thinking:${ctx.scope}:${t0}`);
			}
		},
	};
	return {
		name: THINKING_TOOLKIT,
		description: remote
			? `a stronger reasoning model on ${remote.machine} for hard questions${local ? ` (${local.model} here while it is away)` : ""}`
			: `a deeper reasoning pass of ${local!.model} for hard questions`,
		effect: "act",
		tools: [tool],
		note: () => {
			const why = remote ? (remote.away?.() ?? null) : "not configured";
			if (!why) return null;
			// The stand-in answers: nothing to warn about; the answer says who gave it.
			if (local?.ready()) return null;
			return remote ? thinkingAwayNote(remote.machine, why) : localAwayNote(local!.model);
		},
	};
}

/** What a turn is told while the local stand-in, the only thinking model, is not loaded. */
export function localAwayNote(model: string): string {
	return [
		"<thinking_model>",
		`The thinking model cannot be asked right now (${model} is not loaded): a call to ${ASK_THINKING_TOOL} would be refused. Do not call it, and do not say you asked it or that its answer will follow. Answer yourself. If the person asked for the thinking model, tell them it is not available at the moment.`,
		"</thinking_model>",
	].join("\n");
}

/**
 * What a turn is told while the thinking model cannot be asked (2026-11-14: 8 of 35 calls in five weeks found
 * the other machine away only by calling, some after the reply had been built around its answer).
 */
export function thinkingAwayNote(machine: string, why: string): string {
	return [
		"<thinking_model>",
		`The thinking model on ${machine} cannot be asked right now (${machine} is ${why}): a call to ${ASK_THINKING_TOOL} would be refused. Do not call it, and do not say you asked it or that its answer will follow. Answer yourself. If the person asked for the thinking model, tell them it is not available at the moment.`,
		"</thinking_model>",
	].join("\n");
}

/** Questions the thinking model answered since local midnight. */
function answeredToday(db: Db, now: Date): number {
	const midnight = new Date(now);
	midnight.setHours(0, 0, 0, 0);
	return (
		db
			.prepare(
				"SELECT count(*) AS n FROM tool_calls WHERE tool = ? AND outcome = 'ok' AND (result LIKE ? OR result LIKE ?) AND started_at >= ?",
			)
			.get(ASK_THINKING_TOOL, `%${ANSWERED} after%`, `%${LOCAL_ANSWERED} after%`, midnight.toISOString()) as {
			n: number;
		}
	).n;
}

/**
 * A turn's questions to the thinking model, from the records: how many the session asked (any outcome: asking
 * is the session's own judgement that it was needed) and how many were answered.
 */
export function thinkingCalls(db: Db, scope: string, from: string, to: string): { calls: number; answered: number } {
	const r = db
		.prepare(
			`SELECT count(*) AS calls, coalesce(sum(outcome = 'ok' AND (result LIKE ? OR result LIKE ?)), 0) AS answered
			 FROM tool_calls WHERE scope = ? AND tool = ? AND started_at >= ? AND started_at <= ?`,
		)
		.get(`%${ANSWERED} after%`, `%${LOCAL_ANSWERED} after%`, scope, ASK_THINKING_TOOL, from, to) as {
		calls: number;
		answered: number;
	};
	return { calls: r.calls, answered: r.answered };
}

/** The completion: streamed (`streamChat`), thinking on at the chosen effort, the server's own sampling. */
export function thinkComplete(url: (model: string) => string, maxTokens: number): ThinkComplete {
	return (model, question, signal, effort) =>
		streamChat(
			url(model),
			{
				model,
				max_tokens: maxTokens,
				chat_template_kwargs: { enable_thinking: true, reasoning_effort: effort },
				messages: [
					{
						role: "system",
						content:
							"Think the question through carefully, then give a clear final answer with a short justification.",
					},
					{ role: "user", content: question },
				],
			},
			signal,
		);
}

/**
 * The local stand-in from its registry name (`IYYE2_THINKING_LOCAL`): only a model on this machine's router
 * whose template knows both `high` and `xhigh`; anything else is refused with a warning and there is none.
 */
export function localThinking(
	name: string | null,
	registry: Registry,
	models: { acquire(name: string): Promise<ModelLease | OpResult>; loadedNow(): string[] },
	routerUrl: string,
	maxTokens: number,
	log: Logger,
): LocalThinking | null {
	if (!name) return null;
	const spec = registry.models.find((m) => m.name === name);
	const high = spec?.reasoningEffort?.high;
	const xhigh = spec?.reasoningEffort?.xhigh;
	if (!spec || spec.remote || !high || !xhigh) {
		log.warn("thinking: IYYE2_THINKING_LOCAL names no local model with the reasoning depths high and xhigh", {
			model: name,
		});
		return null;
	}
	return {
		model: name,
		acquire: (n) => models.acquire(n),
		ready: () => models.loadedNow().includes(name),
		depth: (effort) => (effort === "xhigh" ? xhigh : high),
		complete: thinkComplete(() => routerUrl, maxTokens),
	};
}
