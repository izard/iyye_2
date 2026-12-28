// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import type { Logger } from "../log.ts";
import { errorText } from "../text.ts";

export type ShutdownStep = readonly [name: string, stop: () => unknown];

/**
 * Stop everything, in order, whatever fails: each step runs even when an earlier one threw (else one error
 * would leave the model router, Hindsight or Kev running). Returns the names of the steps that failed.
 */
export async function runShutdown(steps: readonly ShutdownStep[], log: Logger): Promise<string[]> {
	const failed: string[] = [];
	for (const [name, stop] of steps) {
		try {
			await stop();
		} catch (err) {
			failed.push(name);
			log.error("shutdown: a step failed; going on", { step: name, error: errorText(err) });
		}
	}
	return failed;
}
