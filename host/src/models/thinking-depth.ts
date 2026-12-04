// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * `/think`: the owner's reasoning depth per model selection (owner decision 2026-12-04). A model whose chat
 * template knows reasoning depths (registry `reasoning_effort`, e.g. Qwen4: off, low, high, xhigh) serves every
 * selection from one loaded copy, each at its own depth. The depth applies from the selection's next turn; a
 * change re-renders that conversation's system prompt, so its next turn reprocesses the whole conversation.
 * For a model without depths the registry default applies and the stored depth waits for one that has them.
 */

import type { Db } from "../state/db.ts";
import {
	clearThinkingDepth,
	DEPTH_KEYS,
	type DepthKey,
	getSelectedModel,
	getThinkingDepth,
	setThinkingDepth,
} from "../state/models.ts";
import { findModel, isThinkingDepth, type ModelSpec, type Registry, THINKING_DEPTHS } from "./registry.ts";

export const THINK_USAGE = "/think [off|low|medium|high|xhigh|default] [web|telegram|background]";

export interface ThinkDeps {
	db: Db;
	registry: Registry;
	now?: () => Date;
}

/** The depths a model accepts: "off" and those its template names; none for a model without depths. */
export function depthsOf(m: ModelSpec | undefined): string[] {
	if (!m?.reasoningEffort) return [];
	return THINKING_DEPTHS.filter((d) => d === "off" || m.reasoningEffort?.[d] !== undefined);
}

export function thinkCommand(args: string[], issuer: string, d: ThinkDeps): string {
	if (args.length === 0) return report(d);
	const [depth, target] = args;
	if (
		args.length > 2 ||
		!(depth === "default" || isThinkingDepth(depth)) ||
		(target !== undefined && !(DEPTH_KEYS as readonly string[]).includes(target))
	) {
		return `usage: ${THINK_USAGE}`;
	}
	const keys: DepthKey[] = target === undefined ? ["web", "telegram"] : [target as DepthKey];
	const at = (d.now?.() ?? new Date()).toISOString();
	const lines: string[] = [];
	for (const key of keys) {
		const modelName = getSelectedModel(d.db, key);
		const m = modelName ? findModel(d.registry, modelName) : undefined;
		if (depth === "default") {
			clearThinkingDepth(d.db, key);
			lines.push(`${key}: back to the model's default${m ? ` (${modelName}: ${m.thinking})` : ""}`);
			continue;
		}
		const accepted = depthsOf(m);
		if (accepted.length > 0 && !accepted.includes(depth)) {
			lines.push(`${key}: ${modelName} has no depth ${depth}; it accepts ${accepted.join(", ")}`);
			continue;
		}
		setThinkingDepth(d.db, key, depth as (typeof THINKING_DEPTHS)[number], issuer, at);
		lines.push(
			accepted.length > 0
				? `${key}: ${modelName} now thinks at ${depth} from the next turn`
				: `${key}: depth ${depth} kept; ${modelName ?? "no model"} has no reasoning depths, so it stays at its default (${m?.thinking ?? "off"}) until a model with depths is selected`,
		);
	}
	return lines.join("\n");
}

function report(d: ThinkDeps): string {
	const lines = ["Reasoning depth per selection:"];
	for (const key of DEPTH_KEYS) {
		const modelName = getSelectedModel(d.db, key);
		const m = modelName ? findModel(d.registry, modelName) : undefined;
		const chosen = getThinkingDepth(d.db, key);
		const accepted = depthsOf(m);
		const effective = chosen && accepted.includes(chosen) ? chosen : (m?.thinking ?? "off");
		const why = chosen
			? accepted.includes(chosen)
				? "your choice"
				: `your choice ${chosen} waits: this model has no such depth`
			: "the model's default";
		lines.push(
			`  ${key}: ${modelName ?? "no model"} at ${effective} (${why})` +
				(accepted.length > 0 ? `; accepts ${accepted.join(", ")}` : "; no reasoning depths"),
		);
	}
	lines.push(`Change with ${THINK_USAGE} (no selection: both chat channels).`);
	return lines.join("\n");
}
