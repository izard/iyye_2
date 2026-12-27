// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";

/**
 * Git in one repository: no shell, a fixed PATH, HOME inside the repository (the owner's own git configuration
 * is never read) and a timeout. The caller chooses the arguments; none may come from a model unchecked.
 */
export function gitIn(repo: string, opts: { env?: Record<string, string>; maxBuffer?: number } = {}) {
	return (...args: string[]): string =>
		execFileSync("git", ["-C", repo, ...args], {
			encoding: "utf8",
			timeout: 10_000,
			...(opts.maxBuffer ? { maxBuffer: opts.maxBuffer } : {}),
			env: { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", HOME: repo, ...opts.env },
		});
}
