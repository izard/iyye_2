// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/** What the host's own pass-through servers share (`memory/passthrough.ts`, `models/remote.ts`). */

import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** An OpenAI-style error answer, closing the connection. */
export function replyError(res: ServerResponse, status: number, message: string, type = "invalid_request_error"): void {
	res.req.resume(); // discard an unread body, or the client sees a reset instead of this answer
	res.writeHead(status, { "content-type": "application/json", connection: "close" });
	res.end(JSON.stringify({ error: { code: status, message, type } }));
}

/** The request's JSON object; null after answering 413 or 400 when there is none to read. */
export async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY_BYTES) {
			replyError(res, 413, "request too large");
			return null;
		}
		chunks.push(chunk as Buffer);
	}
	let body: unknown = null;
	try {
		body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		// answered below
	}
	if (body !== null && typeof body === "object") return body as Record<string, unknown>;
	replyError(res, 400, "body must be JSON");
	return null;
}
