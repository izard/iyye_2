// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

export interface CompletionRequest {
	model: string;
	system: string;
	user: string;
	maxTokens: number;
	/** Left out: the model's own registry setting. */
	temperature?: number;
	/** Left out: the model's own registry setting. */
	repeatPenalty?: number;
	signal?: AbortSignal;
}

/**
 * One direct completion on a router, whole (not streamed), thinking off, with
 * an explicit `max_tokens` and a hang detector, never a latency budget. Only a
 * finished answer with text is returned; anything else throws, so no caller
 * can take half an answer for a whole one.
 */
export async function completeOnce(url: string, r: CompletionRequest): Promise<string> {
	const hang = AbortSignal.timeout(600_000);
	const res = await fetch(`${url}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: r.model,
			stream: false,
			max_tokens: r.maxTokens,
			...(r.temperature !== undefined ? { temperature: r.temperature } : {}),
			...(r.repeatPenalty !== undefined ? { repeat_penalty: r.repeatPenalty } : {}),
			chat_template_kwargs: { enable_thinking: false },
			messages: [
				{ role: "system", content: r.system },
				{ role: "user", content: r.user },
			],
		}),
		signal: r.signal ? AbortSignal.any([r.signal, hang]) : hang,
	});
	if (!res.ok) throw new Error(`the model answered HTTP ${res.status}`);
	const body = (await res.json()) as { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] };
	const choice = Array.isArray(body.choices) ? body.choices[0] : undefined;
	// Cut off at max_tokens: what arrived is not the answer (2026-10-10 review: a partial JSON line read as
	// a complete extraction). A failure, so the caller tries again or gives up, never uses half an answer.
	if (choice?.finish_reason === "length") throw new Error(`the answer was cut off at ${r.maxTokens} tokens`);
	// Only a finished answer with text counts: a body without one (`{}`) is no answer, never an empty one.
	if (!choice || typeof choice.message?.content !== "string")
		throw new Error("the model's response had no answer text");
	// Only "stop" says the answer is finished (2026-10-10 review): a missing marker is no proof of it.
	if (choice.finish_reason !== "stop")
		throw new Error(`the answer ended with ${JSON.stringify(choice.finish_reason ?? null)}, not "stop"`);
	return choice.message.content;
}
