// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

// A stand-in for decision-worker/predict.py: every yes/no question gets the raw logits {true: 2, false: 0}
// (so "yes" at 0.88, whatever the label). FAKE_PREDICT: ok (default) · fail (exit 4) · hang (waits for SIGTERM).
// FAKE_ANSWERS names a JSON file of rules, tried in order, the first match answering with its margin (true − false):
//   [{ "run": "<part of --run, optional>", "id": "<part of the record id, optional>", "question": "<optional>", "margin": 1.5 }]
// FAKE_PREDICT_HANG_AT=<n>: the n-th call (counted in FAKE_LOG) hangs. checkpoint_temperature is always 2.
// Every call's arguments are appended to FAKE_LOG. It never reads a label.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const arg = (name) => {
	const i = args.indexOf(name);
	return i < 0 ? null : args[i + 1];
};
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ tool: "predict", args })}\n`);
const nth = process.env.FAKE_LOG
	? readFileSync(process.env.FAKE_LOG, "utf8").trim().split("\n").filter((l) => JSON.parse(l).tool === "predict").length
	: 0;
const mode = nth === Number(process.env.FAKE_PREDICT_HANG_AT) ? "hang" : process.env.FAKE_PREDICT || "ok";
const rules = process.env.FAKE_ANSWERS ? JSON.parse(readFileSync(process.env.FAKE_ANSWERS, "utf8")) : [];
const margin = (id, q) =>
	rules.find(
		(r) => (!r.run || arg("--run").includes(r.run)) && (!r.id || id.includes(r.id)) && (!r.question || r.question === q),
	)?.margin ?? 2;
if (mode === "hang") {
	process.on("SIGTERM", () => process.exit(143));
	setInterval(() => {}, 1000);
} else if (mode === "fail") {
	console.error("predict: the candidate does not match its manifest");
	process.exit(4);
} else {
	const sig = (z) => 1 / (1 + Math.exp(-z));
	const predictions = readFileSync(arg("--records"), "utf8")
		.trim()
		.split("\n")
		.map((line) => {
			const r = JSON.parse(line);
			const qs = Object.keys(r.questions);
			return {
				id: r._meta.id,
				probabilities: Object.fromEntries(qs.map((q) => [q, { false: 1 - sig(margin(r._meta.id, q)), true: sig(margin(r._meta.id, q)) }])),
				logits: Object.fromEntries(qs.map((q) => [q, { false: 0, true: margin(r._meta.id, q) }])),
				latency_ms: 70,
			};
		});
	writeFileSync(arg("--out"), JSON.stringify({ temperature: 1, checkpoint_temperature: 2, peak_cuda_bytes: 9_400_000_000, predictions }));
}
