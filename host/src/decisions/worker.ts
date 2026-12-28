// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/** What a decision-training session and an evaluation share: the candidate directories, and running the Python workers. */

import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const candidatesDir = (stateDir: string) => join(stateDir, "decisions", "training", "candidates");
export const sessionsDir = (stateDir: string) => join(stateDir, "decisions", "training", "sessions");
export const CANDIDATE_ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;

/** A real directory directly inside `parent`: never a link, never a path that leaves it. */
export function ownDirectory(parent: string, name: string): string | null {
	const path = join(parent, name);
	if (dirname(resolve(path)) !== resolve(parent)) return null;
	try {
		return lstatSync(path).isDirectory() ? path : null;
	} catch {
		return null;
	}
}

export interface Ran {
	code: number | null;
	stdout: string;
	stderr: string;
	stopped: boolean;
}

/** Run a command to its end; a stop request sends it SIGTERM (the trainer then stops its own child at once). */
export function run(
	cmd: readonly string[],
	args: readonly string[],
	env: Record<string, string>,
	signal?: AbortSignal,
): Promise<Ran> {
	return new Promise((done, fail) => {
		const child = spawn(cmd[0]!, [...cmd.slice(1), ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let stopped = false;
		const stop = () => {
			stopped = true;
			child.kill("SIGTERM");
		};
		child.stdout.on("data", (d: Buffer) => {
			stdout = (stdout + d.toString("utf8")).slice(-65_536);
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr = (stderr + d.toString("utf8")).slice(-4000);
		});
		child.once("error", (err) => {
			signal?.removeEventListener("abort", stop);
			fail(err);
		});
		child.once("close", (code) => {
			signal?.removeEventListener("abort", stop);
			done({ code, stdout, stderr, stopped });
		});
		if (signal?.aborted) stop();
		else signal?.addEventListener("abort", stop, { once: true });
	});
}

export const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? "";
export const tail = (text: string) => text.trim().split("\n").slice(-3).join(" | ").slice(-400);

export class Stopped extends Error {}
export class Failed extends Error {}

/** One record's answers from `decision-worker/predict.py`. */
export interface Prediction {
	id: string;
	probabilities: Record<string, Record<string, number>>;
	logits?: Record<string, Record<string, number>> | null;
}
