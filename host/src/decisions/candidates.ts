// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * What the owner sees of the trained candidates (plan 0.017 §3.6, N4): one
 * candidate's evaluation, the answers that changed, the review of a held one,
 * and what two models were trained on, compared. Records only: nothing here
 * scores, serves or activates. The words of a changed anchor are read from the
 * journal when the report is shown, and are never in the report itself.
 */

import { localStamp } from "../local-time.ts";
import type { Db } from "../state/db.ts";
import { getDataset } from "./dataset.ts";
import {
	type ArtifactRow,
	CANDIDATE,
	type Change,
	compareTraining,
	type EvaluationReport,
	type Metrics,
	type QuestionResult,
	REFERENCE,
	RELEASED,
} from "./evaluation.ts";

export interface EvaluationRow {
	id: string;
	artifact_id: string;
	started_at: string;
	ended_at: string | null;
	verdict: "passed" | "held" | "rejected" | null;
	reasons_json: string | null;
	report_json: string | null;
	error: string | null;
	review: "accept" | "reject" | null;
	reviewed_by: string | null;
	reviewed_at: string | null;
}

/** The evaluation that counts for a candidate: its verdict, or its last attempt when none finished. */
export function evaluationOf(db: Db, artifactId: string): EvaluationRow | null {
	return (
		(db
			.prepare(
				"SELECT * FROM decision_evaluations WHERE artifact_id = ? ORDER BY verdict IS NULL, started_at DESC, rowid DESC LIMIT 1",
			)
			.get(artifactId) as EvaluationRow | undefined) ?? null
	);
}

const reasonsOf = (e: EvaluationRow) => JSON.parse(e.reasons_json ?? "[]") as string[];

/** One candidate's standing in a line. */
export function verdictText(e: EvaluationRow | null): string {
	if (!e) return "not evaluated";
	if (!e.verdict) return `not evaluated (${e.error ?? "an evaluation is running, or was killed"})`;
	const why = reasonsOf(e).join("; ");
	if (e.verdict === "held")
		return e.review
			? `held, then ${e.review === "accept" ? "accepted" : "rejected"} by you (${why})`
			: `held for your review: ${why}`;
	if (e.verdict === "rejected") return `rejected: ${why}`;
	const report = JSON.parse(e.report_json!) as EvaluationReport;
	return `passed; better on ${report.serves.map((s) => `${s.role} ${s.question}`).join(", ")}`;
}

/** The registered model a word names: its id, or enough of either end of it. */
function find(db: Db, ref: string | undefined): ArtifactRow | string {
	const rows = db
		.prepare("SELECT * FROM decision_artifacts ORDER BY created_at DESC, rowid DESC")
		.all() as ArtifactRow[];
	if (rows.length === 0) return "no candidate has been registered yet";
	if (!ref) return rows[0]!;
	const hits = rows.filter((r) => r.id === ref || (ref.length >= 4 && (r.id.startsWith(ref) || r.id.endsWith(ref))));
	if (hits.length === 1) return hits[0]!;
	return hits.length ? `${ref} matches ${hits.length} candidates; use more of the id` : `no candidate ${ref}`;
}

const num = (x: number) => x.toFixed(3);
const figures = (m: Metrics) =>
	`${m.right}/${m.decided} right, ${m.n - m.decided} unsure, ${m.falseYes} false yes, ${m.falseNo} false no, Brier ${num(m.brier)}, calibration error ${m.calibration.toFixed(2)}`;

function questionLines(q: QuestionResult): string[] {
	const first = q.models[CANDIDATE]!;
	const lines = [
		`  ${q.role} ${q.question}${q.trained ? " (trained)" : ""}: ${first.n} label(s), ${first.yes} yes · ${first.n - first.yes} no`,
	];
	for (const [name, title] of [
		[CANDIDATE, "candidate"],
		[REFERENCE, "now"],
		[RELEASED, "released"],
	] as const)
		if (q.models[name]) lines.push(`    ${title}: ${figures(q.models[name]!)}`);
	if (q.fallback) lines.push(`    the fixed rule: ${q.fallback.right}/${q.fallback.n} right`);
	lines.push(
		q.difference
			? `    Brier difference ${num(q.difference.mean)} (${num(q.difference.low)} to ${num(q.difference.high)}): ${q.better ? "better" : "not measurably better"}`
			: `    too little to judge: ${q.tooFew}`,
	);
	return lines;
}

const KINDS: Record<Change["kind"], string> = {
	newly_wrong: "newly wrong",
	newly_right: "newly right",
	near_tie: "a near-tie",
	other: "now unsure",
};

/** The words of a decision, for the owner's own screen. A row that was removed since says so. */
function words(db: Db, id: string): string {
	const d = db.prepare("SELECT state_json FROM decisions WHERE id = ?").get(id) as { state_json: string } | undefined;
	// An anchor a `/forget` removed is not shown again, even when the decision itself is still there.
	// By its example (role and state), not its id: a later label on an earlier copy changes which id stands for it.
	const anchor = db
		.prepare(
			"SELECT 1 FROM decision_anchors a JOIN decisions d ON d.role = a.role AND d.state_hash = a.state_hash WHERE d.id = ?",
		)
		.get(id);
	if (!d || !anchor) return "(no longer an anchor)";
	const s = JSON.parse(d.state_json) as unknown;
	const text = typeof s === "string" ? s : JSON.stringify(s);
	return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function changeLine(db: Db, x: Change): string {
	return `  ${x.id.slice(0, 8)} ${x.role} ${x.question}: you said ${x.label ? "yes" : "no"}; ${num(x.before)} → ${num(x.after)}, ${KINDS[x.kind]}${x.seen ? " (one of them was trained on it: no evidence)" : ""}\n    ${words(db, x.id)}`;
}

/** `/decisions candidate [id]`: one candidate's evaluation, with the anchors whose answers changed. */
export function candidateReport(db: Db, ref?: string): string {
	const a = find(db, ref);
	if (typeof a === "string") return a;
	const trained = JSON.parse(a.trained_json) as { role: string; question: string; yes: number; no: number }[];
	const e = evaluationOf(db, a.id);
	const lines = [
		`candidate ${a.id} (${localStamp(a.created_at)}), trained on ${trained.map((q) => `${q.role} ${q.question} (${q.yes} yes · ${q.no} no)`).join(", ")}`,
		verdictText(e),
	];
	if (!e?.report_json) return lines.join("\n");
	const r = JSON.parse(e.report_json) as EvaluationReport;
	const t = (k: string) => (r.temperatures[k] == null ? "none" : r.temperatures[k]!.toFixed(2));
	lines.push(
		`compared with ${r.models.reference === r.models.released ? "the released model" : r.models.reference}; temperature ${t(CANDIDATE)} against ${t(REFERENCE)}; ${Math.round(r.latency_ms[CANDIDATE] ?? 0)} ms a request against ${Math.round(r.latency_ms[REFERENCE] ?? 0)}`,
	);
	if (r.temperatures[CANDIDATE] == null)
		lines.push(
			r.scoredAt
				? "it has no temperature of its own, so the figures below are at the temperature of the model it is compared with: for you to read, none of them counted against it"
				: "it has no temperature, so the figures below are its raw answers, more sure of themselves than they should be: a regression here may be only that",
		);
	if (r.test) lines.push("on the sealed test set:", ...r.test.flatMap(questionLines));
	else
		lines.push(
			"the sealed test set was not looked at: something else had already rejected it. On the validation labels (which its temperature may come from, so no evidence):",
			...r.validation.flatMap(questionLines),
		);
	lines.push(
		`regression suite: ${r.suite.cases} cases, ${r.suite.regressions.length} regression(s)${r.suite.referenceWrong.length ? `; the model it was compared with gets ${r.suite.referenceWrong.length} wrong itself` : ""}`,
		...r.suite.regressions.map(
			(x) =>
				`  ${x.id}${x.critical ? " (critical)" : ""}: should be ${x.label ? "yes" : "no"}; ${num(x.before)} → ${num(x.after)}`,
		),
	);
	if (r.anchors.asked === 0) lines.push("anchors: its dataset had none yet");
	else {
		const n = (k: Change["kind"]) => r.anchors.changed.filter((x) => x.kind === k).length;
		lines.push(
			`anchors (set ${r.anchors.revision}): ${r.anchors.asked} asked, ${r.anchors.changed.length} answer(s) changed: ${n("newly_wrong")} newly wrong, ${n("newly_right")} newly right, ${n("near_tie")} near-ties, ${n("other")} now unsure${r.anchors.seen ? `; ${r.anchors.seen} were trained on` : ""}. So few cases show only large changes.`,
			...r.anchors.changed.map((x) => changeLine(db, x)),
		);
	}
	if (e.verdict === "held" && !e.review)
		lines.push(
			`your answer: /decisions review ${a.id} accept|reject (a label that is wrong is corrected with /decisions label <id> …, and the next session trains without it)`,
		);
	return lines.join("\n");
}

/** `/decisions review <id> accept|reject`: the owner's answer to a held candidate, once. */
export function reviewCandidate(db: Db, args: readonly string[], issuer: string, at: string): string {
	const [ref, answer] = args;
	if (!ref || (answer !== "accept" && answer !== "reject") || args.length !== 2)
		return "usage: /decisions review <candidate> accept|reject";
	const a = find(db, ref);
	if (typeof a === "string") return a;
	const e = evaluationOf(db, a.id);
	if (e?.verdict !== "held") return `${a.id} is not waiting for a review: ${verdictText(e)}`;
	if (e.review)
		return `${a.id} was already ${e.review === "accept" ? "accepted" : "rejected"} on ${localStamp(e.reviewed_at!)}`;
	db.prepare(
		"UPDATE decision_evaluations SET review = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ? AND review IS NULL",
	).run(answer, issuer, at, e.id);
	return answer === "accept"
		? `accepted: ${a.id} counts as passed. It is not active: activation is not built yet (plan 0.017 N5).`
		: `rejected: ${a.id} will not be used.`;
}

/** `/decisions compare <a> <b>`: what the second was trained on that the first was not, in counts and ids. */
export function compareReport(db: Db, refs: readonly string[]): string {
	if (refs.length !== 2) return "usage: /decisions compare <candidate> <candidate>";
	const [a, b] = refs.map((r) => find(db, r));
	if (typeof a === "string") return a;
	if (typeof b === "string") return b;
	const x = getDataset(db, a!.dataset_id);
	const y = getDataset(db, b!.dataset_id);
	if (!x || !y) return "one of their datasets is gone";
	const trained = (r: ArtifactRow) =>
		new Set(
			(JSON.parse(r.trained_json) as { role: string; question: string }[]).map((q) => `${q.role} ${q.question}`),
		);
	const sets = { x: trained(a!), y: trained(b!) };
	const d = compareTraining(x.manifest, y.manifest, (role, q, which) => sets[which].has(`${role} ${q}`));
	const ids = (list: readonly string[]) =>
		`${list
			.slice(0, 20)
			.map((i) => i.slice(0, 8))
			.join(", ")}${list.length > 20 ? ` and ${list.length - 20} more` : ""}`;
	const lines = [
		`${b!.id} against ${a!.id}: ${d.added.length} label(s) added to training, ${d.removed.length} removed, ${d.relabelled.length} changed`,
		...d.groups.map((g) => `  ${g.what}: ${g.n} × ${g.key}`),
	];
	if (d.added.length) lines.push(`added: ${ids(d.added)}`);
	if (d.removed.length) lines.push(`removed: ${ids(d.removed)}`);
	for (const r of d.relabelled)
		lines.push(`changed: ${r.id.slice(0, 8)} ${r.question} ${r.from ? "yes" : "no"} → ${r.to ? "yes" : "no"}`);
	if (d.days.length) lines.push(`by day: ${d.days.map((k) => `${k.day} +${k.added} −${k.removed}`).join(", ")}`);
	// The settings that shape what is learned; how long it took is not one of them.
	const s1 = JSON.parse(a!.training_json) as Record<string, unknown>;
	const s2 = JSON.parse(b!.training_json) as Record<string, unknown>;
	const settings = ["epochs", "steps", "replay_records", "max_state", "dropped_records"]
		.filter((k) => JSON.stringify(s1[k] ?? null) !== JSON.stringify(s2[k] ?? null))
		.map((k) => `${k} ${s1[k] ?? "none"} → ${s2[k] ?? "none"}`);
	if (a!.parent !== b!.parent) settings.unshift(`trained from ${a!.parent} → ${b!.parent}`);
	lines.push(settings.length ? `settings: ${settings.join(", ")}` : "the same training settings");
	return lines.join("\n");
}

/** The day summary's line: the candidates trained and judged that day, in counts. Null when there were none. */
export function learningDayLine(db: Db, from: string, to: string): string | null {
	const trained = db
		.prepare("SELECT trained_json FROM decision_artifacts WHERE created_at >= ? AND created_at < ?")
		.all(from, to) as { trained_json: string }[];
	const judged = db
		.prepare(
			"SELECT verdict, count(*) AS n FROM decision_evaluations WHERE verdict IS NOT NULL AND ended_at >= ? AND ended_at < ? GROUP BY verdict ORDER BY verdict",
		)
		.all(from, to) as { verdict: "passed" | "held" | "rejected"; n: number }[];
	if (trained.length === 0 && judged.length === 0) return null;
	const labels = trained.reduce(
		(n, t) => n + (JSON.parse(t.trained_json) as { yes: number; no: number }[]).reduce((k, q) => k + q.yes + q.no, 0),
		0,
	);
	const said = { passed: "passed its evaluation", held: "waits for the owner's review", rejected: "was rejected" };
	return `Decision learning: ${[
		trained.length ? `${trained.length} candidate(s) trained on ${labels} label(s)` : "",
		...judged.map((j) => `${j.n} ${said[j.verdict]}`),
	]
		.filter(Boolean)
		.join("; ")}.`;
}
