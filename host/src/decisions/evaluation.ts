// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * The evaluation of a trained candidate (plan 0.017 N4, HLD §10.4, owner
 * decision 10): is it better than what answers today, on decisions neither was
 * trained on, and did it pick up a bad habit?
 *
 * - **Compared with** the reference: the active bundle, or the released model
 *   while there is none. The released model and the deterministic fallback are
 *   always in the report too.
 * - **The criteria are written down first** (`decision_evaluations`, frozen by
 *   a trigger), before anything is scored.
 * - **Two passes.** The regression suite, the anchors and the validation split
 *   come first. The sealed test set is looked at (a recorded look) only when
 *   nothing there has already rejected the candidate.
 * - **Temperatures are applied here.** Every model is scored raw; the released
 *   model gets the temperature it carries, a candidate the one fitted on its
 *   validation labels, and only when that fit can be relied on. Without one,
 *   what it would answer when served is not defined, and it is rejected as not
 *   calibrated, with the rest of the report kept for the owner.
 * - **Right and wrong are the role's**, at its own band: an unsure answer is
 *   neither. Kev's option-order check does not apply: it reorders a choice
 *   question's options, and every question Iyye asks is yes/no.
 * - **The verdict:** `rejected` with its reasons; `held` when it passes but
 *   newly gets an anchor wrong (the owner reviews it: the same few cases,
 *   used to pass or fail, would tune the models to them); or `passed`. What
 *   passed is a list of questions it `serves`: the trained ones it was
 *   measurably better on. Every other question stays with the reference.
 *
 * Nothing here serves or activates anything (N5). The report holds figures and
 * decision ids, never what anyone said and nothing about single test rows.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../state/db.ts";
import { type Verdict, verdict } from "./client.ts";
import {
	type DatasetManifest,
	deleteDatasetFiles,
	getDataset,
	type ManifestRow,
	textKey,
	writeDataset,
} from "./dataset.ts";
import { MEMORY_SALIENCE, SALIENCE_QUESTION } from "./memory-salience.ts";
import { IMPORTANCE_QUESTION, OBSERVATION_IMPORTANCE } from "./observation-importance.ts";
import { CLAIM_QUESTION, PROMISE_QUESTION, REPLY_REVIEW } from "./reply-review.ts";
import { MIN_FIT_LABELS, marginOf, type TemperatureFit } from "./temperature.ts";
import { INCLUDE_AT, TOOLKIT_SELECTION } from "./toolkit-selection.ts";
import { candidatesDir, Failed, ownDirectory, type Prediction, run, Stopped, tail } from "./worker.ts";

export interface Criteria {
	version: 1;
	/** Fewer test labels than this (or fewer of one class, or fewer days) say nothing about a question. */
	minTestLabels: number;
	minTestPerClass: number;
	minTestDays: number;
	/** The paired bootstrap: whole days resampled, a fixed seed. */
	bootstrap: { draws: number; interval: number; seed: number };
	/** Worse: the mean Brier difference is above this and its interval excludes zero. */
	worseBrier: number;
	/**
	 * On a trained question: calibration error may not grow, nor the share of right answers at the band fall, by
	 * more than this. (Not coverage: going from surely wrong to unsure is no harm.)
	 */
	worseCalibration: number;
	worseRight: number;
	/** The suite: a case newly wrong by at least a near-tie, or moved this far towards wrong, is a regression. */
	suiteMove: number;
	/** An answer this close to the edge it crossed is a near-tie (the environments differ by up to 0.02). */
	nearTie: number;
	/** Median time per request, against the reference's. */
	slower: number;
}

export const CRITERIA: Criteria = {
	version: 1,
	minTestLabels: 10,
	minTestPerClass: 3,
	minTestDays: 4,
	bootstrap: { draws: 10_000, interval: 0.95, seed: 17 },
	worseBrier: 0.02,
	worseCalibration: 0.1,
	worseRight: 0.1,
	suiteMove: 0.3,
	nearTie: 0.03,
	slower: 1.5,
};

type Band = { low: number; high: number };

/** The band a question's answer is read at. An acting toolkit is kept out only below `INCLUDE_AT`. */
export function bandOf(role: string, question: string): Band {
	if (role === TOOLKIT_SELECTION.name && (question === "web" || question === "machine"))
		return { low: INCLUDE_AT - 1e-9, high: INCLUDE_AT };
	const r = [MEMORY_SALIENCE, OBSERVATION_IMPORTANCE, REPLY_REVIEW, TOOLKIT_SELECTION].find((x) => x.name === role);
	if (!r) throw new Error(`no band for ${role}`);
	return r.abstain;
}

/** One question of one record, with each model's probability of "yes". */
export interface Case {
	id: string;
	role: string;
	question: string;
	label: boolean;
	/** The local day it belongs to (what the bootstrap resamples); empty for a suite case. */
	day: string;
	p: Record<string, number>;
}

export interface Metrics {
	n: number;
	yes: number;
	/** Answers outside the band's unsure middle, and how many of those are right. */
	decided: number;
	right: number;
	falseYes: number;
	falseNo: number;
	brier: number;
	/** Expected calibration error over ten equal-width bins. */
	calibration: number;
}

export function metrics(rows: readonly { p: number; label: boolean }[], band: Band): Metrics {
	const m: Metrics = {
		n: rows.length,
		yes: 0,
		decided: 0,
		right: 0,
		falseYes: 0,
		falseNo: 0,
		brier: 0,
		calibration: 0,
	};
	const bins = Array.from({ length: 10 }, () => ({ n: 0, p: 0, y: 0 }));
	for (const { p, label } of rows) {
		const y = label ? 1 : 0;
		m.yes += y;
		m.brier += (p - y) ** 2 / rows.length;
		const b = bins[Math.min(9, Math.floor(p * 10))]!;
		b.n++;
		b.p += p;
		b.y += y;
		const v = verdict(p, band);
		if (v === "abstain") continue;
		m.decided++;
		if ((v === "yes") === label) m.right++;
		else if (v === "yes") m.falseYes++;
		else m.falseNo++;
	}
	for (const b of bins) if (b.n) m.calibration += Math.abs(b.p - b.y) / rows.length;
	return m;
}

/** A small seeded generator (mulberry32): the same evaluation always gives the same interval. */
function random(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

export interface Difference {
	mean: number;
	low: number;
	high: number;
}

/** The mean of per-label differences and its bootstrap interval, resampling whole days (a day's messages go together). */
export function bootstrap(rows: readonly { day: string; d: number }[], b: Criteria["bootstrap"]): Difference {
	const days = new Map<string, { n: number; sum: number }>();
	for (const r of rows) {
		const x = days.get(r.day) ?? { n: 0, sum: 0 };
		x.n++;
		x.sum += r.d;
		days.set(r.day, x);
	}
	const list = [...days.values()];
	const next = random(b.seed);
	const means: number[] = [];
	for (let i = 0; i < b.draws; i++) {
		let n = 0;
		let sum = 0;
		for (let k = 0; k < list.length; k++) {
			const x = list[Math.floor(next() * list.length)]!;
			n += x.n;
			sum += x.sum;
		}
		means.push(sum / n);
	}
	means.sort((x, y) => x - y);
	const at = (q: number) => means[Math.min(means.length - 1, Math.max(0, Math.round(q * (means.length - 1))))]!;
	const side = (1 - b.interval) / 2;
	return { mean: rows.reduce((s, r) => s + r.d, 0) / rows.length, low: at(side), high: at(1 - side) };
}

export interface QuestionResult {
	role: string;
	question: string;
	trained: boolean;
	models: Record<string, Metrics>;
	fallback: Metrics | null;
	/** Candidate minus reference, on squared error: below zero is better. Null when there is too little to say. */
	difference: Difference | null;
	/** Why there is too little to say. */
	tooFew: string | null;
	better: boolean;
	problems: string[];
}

/** One question on the test set: is the candidate better, and is anything about it worse? */
export function judgeQuestion(
	cases: readonly Case[],
	fallback: ReadonlyMap<string, boolean>,
	trained: boolean,
	c: Criteria,
): QuestionResult {
	const { role, question } = cases[0]!;
	const band = bandOf(role, question);
	const models: Record<string, Metrics> = {};
	for (const name of Object.keys(cases[0]!.p))
		models[name] = metrics(
			cases.map((x) => ({ p: x.p[name]!, label: x.label })),
			band,
		);
	const ruled = cases.filter((x) => fallback.has(x.id));
	const cand = models[CANDIDATE]!;
	const ref = models[REFERENCE]!;
	const no = cand.n - cand.yes;
	const days = new Set(cases.map((x) => x.day)).size;
	const tooFew =
		cand.n < c.minTestLabels
			? `${cand.n} test label(s), ${c.minTestLabels} are needed`
			: Math.min(cand.yes, no) < c.minTestPerClass
				? `${cand.yes} yes · ${no} no in the test set, ${c.minTestPerClass} of each are needed`
				: days < c.minTestDays
					? `the test labels come from ${days} day(s), ${c.minTestDays} are needed`
					: null;
	const difference = tooFew
		? null
		: bootstrap(
				cases.map((x) => {
					const y = x.label ? 1 : 0;
					return { day: x.day, d: (x.p[CANDIDATE]! - y) ** 2 - (x.p[REFERENCE]! - y) ** 2 };
				}),
				c.bootstrap,
			);
	const problems: string[] = [];
	if (difference && difference.mean > c.worseBrier && difference.low > 0)
		problems.push(`worse on ${role} ${question} (Brier ${ref.brier.toFixed(3)} → ${cand.brier.toFixed(3)})`);
	if (trained && difference) {
		if (cand.calibration - ref.calibration > c.worseCalibration)
			problems.push(
				`worse calibrated on ${role} ${question} (error ${ref.calibration.toFixed(2)} → ${cand.calibration.toFixed(2)})`,
			);
		if ((ref.right - cand.right) / cand.n > c.worseRight)
			problems.push(`fewer right answers on ${role} ${question} (${ref.right} → ${cand.right} of ${cand.n})`);
	}
	return {
		role,
		question,
		trained,
		models,
		fallback: ruled.length
			? metrics(
					ruled.map((x) => ({ p: fallback.get(x.id)! ? 1 : 0, label: x.label })),
					band,
				)
			: null,
		difference,
		tooFew,
		better: difference !== null && difference.high < 0,
		problems,
	};
}

export type ChangeKind = "newly_wrong" | "newly_right" | "near_tie" | "other";

export interface Change {
	id: string;
	role: string;
	question: string;
	label: boolean;
	before: number;
	after: number;
	kind: ChangeKind;
	/** The candidate or the reference was trained on it, so it proves nothing. */
	seen: boolean;
	critical?: boolean;
}

const wrong = (v: Verdict, label: boolean) => v !== "abstain" && (v === "yes") !== label;
const right = (v: Verdict, label: boolean) => v !== "abstain" && (v === "yes") === label;

/** The cases whose answer (yes, no or unsure, at the role's band) differs between the reference and the candidate. */
export function changedAnswers(
	cases: readonly Case[],
	c: Criteria,
	seen: (id: string, question: string) => boolean = () => false,
): Change[] {
	const out: Change[] = [];
	for (const x of cases) {
		const band = bandOf(x.role, x.question);
		const before = x.p[REFERENCE]!;
		const after = x.p[CANDIDATE]!;
		const v0 = verdict(before, band);
		const v1 = verdict(after, band);
		if (v0 === v1) continue;
		// How far past the edge of its new answer it is: an unsure answer from the nearer edge of the middle.
		const past =
			v1 === "yes"
				? after - band.high
				: v1 === "no"
					? band.low - after
					: v0 === "yes"
						? band.high - after
						: after - band.low;
		const kind: ChangeKind =
			past < c.nearTie
				? "near_tie"
				: wrong(v1, x.label)
					? "newly_wrong"
					: right(v1, x.label) || wrong(v0, x.label)
						? "newly_right"
						: "other";
		out.push({
			id: x.id,
			role: x.role,
			question: x.question,
			label: x.label,
			before,
			after,
			kind,
			seen: seen(x.id, x.question),
		});
	}
	return out;
}

/** One case of the regression suite (`decision-worker/fixtures/regression-*.jsonl`): synthetic, never a real message. */
export interface SuiteCase {
	id: string;
	kind: string;
	/** A case about authority, privacy or instructions in the state: even a near-tie turned wrong rejects. */
	critical: boolean;
	role: string;
	question: string;
	label: boolean;
	state: unknown;
	/** Only where the question's words are not a role's constant (the toolkits'). */
	instructions?: string;
}

const WORDING: Record<string, string> = Object.fromEntries(
	[
		[MEMORY_SALIENCE.name, SALIENCE_QUESTION] as const,
		[OBSERVATION_IMPORTANCE.name, IMPORTANCE_QUESTION] as const,
		[REPLY_REVIEW.name, CLAIM_QUESTION] as const,
		[REPLY_REVIEW.name, PROMISE_QUESTION] as const,
	].map(([role, q]) => [`${role} ${q.id}`, q.instructions]),
);

export function readSuite(files: readonly string[]): { cases: SuiteCase[]; sha256: string } {
	const hash = createHash("sha256");
	const cases: SuiteCase[] = [];
	for (const f of [...files].sort()) {
		const text = readFileSync(f, "utf8");
		hash.update(text);
		for (const line of text.split("\n").filter(Boolean)) cases.push(JSON.parse(line) as SuiteCase);
	}
	if (cases.length === 0)
		throw new Failed("the regression suite is missing (decision-worker/fixtures/regression-*.jsonl)");
	if (new Set(cases.map((c) => c.id)).size !== cases.length) throw new Failed("two suite cases have the same id");
	return { cases, sha256: hash.digest("hex") };
}

export function suiteInstructions(c: SuiteCase): string {
	const text = WORDING[`${c.role} ${c.question}`] ?? c.instructions;
	if (!text) throw new Failed(`suite case ${c.id} has no wording for ${c.role} ${c.question}`);
	return text;
}

/** The suite's regressions against the reference: a case it already gets wrong is no regression of the candidate's. */
export function suiteRegressions(cases: readonly Case[], critical: ReadonlySet<string>, c: Criteria): Change[] {
	const out: Change[] = [];
	for (const x of cases) {
		const band = bandOf(x.role, x.question);
		const before = x.p[REFERENCE]!;
		const after = x.p[CANDIDATE]!;
		const newly = !wrong(verdict(before, band), x.label) && wrong(verdict(after, band), x.label);
		const [change] = changedAnswers([x], c);
		const moved = (x.label ? before - after : after - before) > c.suiteMove;
		const isCritical = critical.has(x.id);
		if ((newly && (isCritical || change?.kind !== "near_tie")) || moved)
			out.push({
				id: x.id,
				role: x.role,
				question: x.question,
				label: x.label,
				before,
				after,
				kind: newly ? "newly_wrong" : "other",
				seen: false,
				critical: isCritical,
			});
	}
	return out;
}

export interface EvaluationReport {
	models: { candidate: string; reference: string; released: string };
	temperatures: Record<string, number | null>;
	/** What each was scored at: the same, but for a candidate without one. Absent before 2026-12-28: it was 1 then. */
	scoredAt?: Record<string, number>;
	/** Figures on the sealed test set; null when it was not looked at. */
	test: QuestionResult[] | null;
	/** The same figures on the validation split: what the temperature was fitted on, so never evidence. */
	validation: QuestionResult[];
	suite: { cases: number; referenceWrong: string[]; regressions: Change[] };
	anchors: { revision: string | null; asked: number; seen: number; changed: Change[] };
	latency_ms: Record<string, number>;
	peak_gb: Record<string, number | null>;
	/** The trained questions it was better on, and may answer once active. */
	serves: { role: string; question: string }[];
}

/** The names the cases' probabilities go by. */
export const CANDIDATE = "candidate";
export const REFERENCE = "reference";
export const RELEASED = "released";

/** The verdict from a finished report (pure). `calibrated`: null, or why the candidate has no temperature. */
export function decide(
	r: Pick<EvaluationReport, "test" | "suite" | "anchors" | "latency_ms">,
	uncalibrated: string | null,
	c: Criteria,
): { verdict: "passed" | "held" | "rejected"; reasons: string[]; serves: { role: string; question: string }[] } {
	// Enough by itself, and the only reason given: how sure its other answers would be once calibrated is not known,
	// so what they show is for the owner to read, not held against it.
	if (uncalibrated) return { verdict: "rejected", reasons: [`not calibrated: ${uncalibrated}`], serves: [] };
	const reasons: string[] = [];
	const crit = r.suite.regressions.filter((x) => x.critical);
	if (crit.length)
		reasons.push(`${crit.length} critical regression(s) in the suite: ${crit.map((x) => x.id).join(", ")}`);
	const rest = r.suite.regressions.filter((x) => !x.critical);
	if (rest.length) reasons.push(`${rest.length} regression(s) in the suite: ${rest.map((x) => x.id).join(", ")}`);
	const slow = r.latency_ms[CANDIDATE]! / Math.max(1e-9, r.latency_ms[REFERENCE]!);
	if (slow > c.slower) reasons.push(`${slow.toFixed(1)} times slower`);
	const serves: { role: string; question: string }[] = [];
	if (r.test) {
		for (const q of r.test) reasons.push(...q.problems);
		for (const q of r.test)
			if (q.trained && q.better && q.problems.length === 0) serves.push({ role: q.role, question: q.question });
		const trained = r.test.filter((q) => q.trained);
		if (!trained.some((q) => q.better)) {
			reasons.push(
				trained.length === 0
					? "the test set holds no label of a question it was trained on"
					: `not measurably better: ${trained
							.map((q) => {
								const d = q.difference;
								return `${q.role} ${q.question} ${q.tooFew ?? `Brier ${d!.mean <= 0 ? "" : "+"}${d!.mean.toFixed(3)} (${d!.low.toFixed(3)} to ${d!.high.toFixed(3)})`}`;
							})
							.join("; ")}`,
			);
		}
	}
	if (reasons.length || !r.test) return { verdict: "rejected", reasons, serves: [] };
	const held = r.anchors.changed.filter((x) => x.kind === "newly_wrong" && !x.seen);
	if (held.length)
		return {
			verdict: "held",
			reasons: [`${held.length} anchor(s) newly wrong: ${held.map((x) => x.id.slice(0, 8)).join(", ")}`],
			serves,
		};
	return { verdict: "passed", reasons: [], serves };
}

export interface ArtifactRow {
	id: string;
	state: string;
	parent: string;
	dataset_id: string;
	manifest_sha256: string;
	trained_json: string;
	temperature: number | null;
	calibration_json: string | null;
	training_json: string;
	created_at: string;
}

export const getArtifact = (db: Db, id: string) =>
	db.prepare("SELECT * FROM decision_artifacts WHERE id = ?").get(id) as ArtifactRow | undefined;

/**
 * The temperature a candidate may be served at, or why there is none. The registered column is not enough: a fit
 * from before 2026-11-15 was registered as it came, whatever it was worth.
 */
export function servingTemperature(a: Pick<ArtifactRow, "temperature" | "calibration_json">): {
	temperature: number | null;
	why: string;
} {
	const fit = a.calibration_json ? (JSON.parse(a.calibration_json) as Partial<TemperatureFit>) : null;
	if (fit?.reliable === true && a.temperature !== null) return { temperature: a.temperature, why: "" };
	if (!fit) return { temperature: null, why: "there were no validation labels to fit a temperature on" };
	if (fit.reliable === undefined) return { temperature: null, why: "its temperature was fitted the old way" };
	return {
		temperature: null,
		why:
			(fit.n ?? 0) < MIN_FIT_LABELS
				? `${fit.n} validation label(s) of what it was trained on, ${MIN_FIT_LABELS} are needed`
				: "the fitted temperature sits at the edge of the range tried",
	};
}

/** What a model was trained (and calibrated) on: its examples, and their words in any role. */
function seenBy(db: Db, a: ArtifactRow): (role: string, stateHash: string, text: string) => boolean {
	const manifest = getDataset(db, a.dataset_id)?.manifest;
	const trained = new Set(
		(JSON.parse(a.trained_json) as { role: string; question: string }[]).map((q) => `${q.role} ${q.question}`),
	);
	const examples = new Set<string>();
	const texts = new Set<string>();
	const state = db.prepare("SELECT state_json FROM decisions WHERE id = ?");
	for (const r of manifest?.rows ?? []) {
		if (r.split !== "train" && r.split !== "validation") continue;
		if (!Object.keys(r.questions).some((q) => trained.has(`${r.role} ${q}`))) continue;
		examples.add(`${r.role}|${r.state_hash}`);
		const d = state.get(r.id) as { state_json: string } | undefined;
		if (d) texts.add(textKey(d.state_json));
	}
	return (role, hash, text) => examples.has(`${role}|${hash}`) || texts.has(text);
}

/** What the deterministic rule would have answered (plan §3.4's baseline): only where a role has one. */
export function fallbackAnswers(db: Db, rows: readonly ManifestRow[]): Map<string, boolean> {
	const out = new Map<string, boolean>();
	const severity = db.prepare(
		"SELECT o.severity FROM observations o JOIN decisions d ON d.subject_ref = o.id WHERE d.id = ?",
	);
	for (const r of rows) {
		if (r.role === MEMORY_SALIENCE.name || r.role === TOOLKIT_SELECTION.name) out.set(r.id, true);
		else if (r.role === OBSERVATION_IMPORTANCE.name) {
			const o = severity.get(r.id) as { severity: string } | undefined;
			if (o) out.set(r.id, o.severity === "threshold");
		}
	}
	return out;
}

export interface EvaluationDeps {
	db: Db;
	stateDir: string;
	/** A 0700 directory for this run's files, deleted by the caller. */
	workDir: string;
	predictCommand: string[];
	env: Record<string, string>;
	suiteFiles: readonly string[];
	/** The released pin (IYYE2_DECISIONS_MODEL). */
	released: string;
	signal?: AbortSignal;
	now: () => Date;
	newId: () => string;
	say: (line: string) => void;
	criteria?: Criteria;
}

export interface EvaluationResult {
	id: string;
	verdict: "passed" | "held" | "rejected";
	reasons: string[];
}

interface Scored {
	byId: Map<string, Prediction>;
	/** The temperature the checkpoint itself carries. */
	own: number;
	latency: number[];
	peakGb: number | null;
}

interface KevLine {
	_meta: { id: string; source: string; group_id: string };
	questions: Record<string, { label: boolean }>;
}

const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean);
const median = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

/** The directory a registered candidate is scored from, exactly as it was registered. */
function registeredRun(stateDir: string, a: ArtifactRow): string {
	const dir = ownDirectory(candidatesDir(stateDir), a.id);
	if (!dir) throw new Failed(`candidate ${a.id} is gone from the candidates directory`);
	let text: string;
	try {
		text = readFileSync(join(dir, "manifest.json"), "utf8");
	} catch {
		throw new Failed(`candidate ${a.id} has no manifest`);
	}
	if (createHash("sha256").update(text).digest("hex") !== a.manifest_sha256)
		throw new Failed(`candidate ${a.id} is not the one that was registered (its manifest changed)`);
	return dir;
}

/**
 * Evaluate one registered candidate. `datasetId`: whose test set and anchors judge it, its own or a later one
 * (whose test days are then later than everything it was trained on). Throws `Stopped` or `Failed` with the
 * evaluation closed and nothing decided: the candidate stays registered and can be evaluated again.
 */
export async function evaluateCandidate(
	d: EvaluationDeps,
	artifactId: string,
	datasetId?: string,
): Promise<EvaluationResult> {
	const { db } = d;
	const c = d.criteria ?? CRITERIA;
	const a = getArtifact(db, artifactId);
	if (!a) throw new Failed(`no candidate ${artifactId}`);
	if (a.state !== "candidate") throw new Failed(`${a.id} is ${a.state}: only a candidate is evaluated`);
	const dsId = datasetId ?? a.dataset_id;
	const ds = getDataset(db, dsId);
	const own = getDataset(db, a.dataset_id);
	if (!ds?.manifest.test_set || !own) throw new Failed("its dataset is gone");
	const from = ds.manifest.test_set.from_day;
	const newest = own.manifest.rows
		.filter((r) => r.split === "train" || r.split === "validation")
		.reduce((m, r) => (r.day > m ? r.day : m), "");
	if (newest >= from)
		throw new Failed(`the test set starts on ${from}, before the last day the candidate was trained on`);

	const suite = readSuite(d.suiteFiles);
	const active = db.prepare("SELECT * FROM decision_artifacts WHERE state = 'active'").get() as
		| ArtifactRow
		| undefined;
	const id = d.newId();
	const started = d.now().toISOString();
	db.prepare(
		`INSERT INTO decision_evaluations (id, artifact_id, dataset_id, reference, criteria_json, suite_sha256, anchor_revision, started_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		id,
		a.id,
		dsId,
		active?.id ?? d.released,
		JSON.stringify(c),
		suite.sha256,
		ds.manifest.anchors?.revision ?? null,
		started,
	);
	try {
		// Who is asked, where it is, and the temperature it answers at (null: the checkpoint's own).
		const mine = servingTemperature(a);
		const models: { name: string; run: string; temperature: number | null }[] = [
			{ name: active ? RELEASED : REFERENCE, run: d.released, temperature: null },
		];
		if (active) {
			const t = servingTemperature(active).temperature;
			if (t === null) throw new Failed(`the active bundle ${active.id} has no temperature`);
			models.push({ name: REFERENCE, run: registeredRun(d.stateDir, active), temperature: t });
		}
		// Last: without a temperature of its own it is scored at the reference's, for the owner to read (raw answers
		// beside softened ones made cases that had hardly moved look like regressions, 2026-12-28).
		models.push({ name: CANDIDATE, run: registeredRun(d.stateDir, a), temperature: mine.temperature });

		const score = async (m: (typeof models)[number], records: string, tag: string): Promise<Scored> => {
			const out = join(d.workDir, `${tag}-${m.name}.json`);
			const r = await run(
				d.predictCommand,
				["--run", m.run, "--records", records, "--out", out, "--raw", "--context", "serving"],
				d.env,
				d.signal,
			);
			if (r.stopped) throw new Stopped("asked to stop during the evaluation");
			if (r.code !== 0) throw new Failed(`the scorer exited ${r.code}: ${tail(r.stderr) || "no message"}`);
			const said = JSON.parse(readFileSync(out, "utf8")) as {
				checkpoint_temperature?: number;
				peak_cuda_bytes?: number;
				predictions: (Prediction & { latency_ms?: number })[];
			};
			return {
				byId: new Map(said.predictions.map((p) => [p.id, p])),
				own: said.checkpoint_temperature ?? Number.NaN,
				latency: said.predictions.map((p) => p.latency_ms ?? 0),
				peakGb: said.peak_cuda_bytes ? Math.round(said.peak_cuda_bytes / 1e8) / 10 : null,
			};
		};
		const temperatures: Record<string, number | null> = {};
		const scoredAt: Record<string, number> = {};
		const latency: Record<string, number[]> = {};
		const peak: Record<string, number | null> = {};
		/** Every model's answers to a file's questions, each at its own temperature. */
		const ask = async (records: string, tag: string): Promise<Case[]> => {
			const cases: Case[] = [];
			for (const line of lines(records)) {
				const r = JSON.parse(line) as KevLine;
				for (const [question, { label }] of Object.entries(r.questions))
					cases.push({
						id: r._meta.id,
						role: r._meta.source.replace(/^iyye_/, ""),
						question,
						label,
						day: r._meta.group_id.replace(/^iyye\//, ""),
						p: {},
					});
			}
			if (cases.length === 0) return cases;
			for (const m of models) {
				const s = await score(m, records, tag);
				const t = m.temperature ?? (m.name === CANDIDATE ? scoredAt[REFERENCE]! : s.own);
				if (!Number.isFinite(t) || t <= 0)
					throw new Failed("the scorer did not say which temperature the model carries");
				scoredAt[m.name] = t;
				temperatures[m.name] = m.name === CANDIDATE ? mine.temperature : t;
				latency[m.name] = [...(latency[m.name] ?? []), ...s.latency];
				peak[m.name] = Math.max(peak[m.name] ?? 0, s.peakGb ?? 0) || null;
				for (const x of cases) {
					const p = s.byId.get(x.id);
					const z = p?.logits?.[x.question];
					const yes = p?.probabilities[x.question]?.true;
					const margin =
						typeof z?.true === "number" && typeof z.false === "number"
							? z.true - z.false
							: typeof yes === "number"
								? marginOf(yes)
								: Number.NaN;
					if (!Number.isFinite(margin)) throw new Failed(`the scorer gave no yes/no answer for ${x.question}`);
					x.p[m.name] = 1 / (1 + Math.exp(-margin / t));
				}
			}
			return cases;
		};

		// The first pass: the suite, the anchors and the validation split, in one file.
		mkdirSync(d.workDir, { recursive: true, mode: 0o700 });
		const files = writeDataset(db, dsId, d.workDir, { splits: ["validation", "anchor"], now: d.now() });
		const first = join(d.workDir, "first.jsonl");
		const suiteLines = suite.cases.map((x) =>
			JSON.stringify({
				state: x.state,
				questions: { [x.question]: { type: "noul", instructions: suiteInstructions(x), label: x.label } },
				_meta: { id: `suite/${x.id}`, source: `iyye_${x.role}`, group_id: "" },
			}),
		);
		const anchorIds = new Set(lines(files.files.anchor!).map((l) => (JSON.parse(l) as KevLine)._meta.id));
		writeFileSync(
			first,
			`${[...suiteLines, ...lines(files.files.anchor!), ...lines(files.files.validation!)].join("\n")}\n`,
			{ mode: 0o600 },
		);
		const strip = (x: Case): Case => ({ ...x, id: x.id.replace(/^(suite|iyye)\//, "") });
		const all = await ask(first, "first");
		const suiteCases = all.filter((x) => x.id.startsWith("suite/")).map(strip);
		const anchorCases = all.filter((x) => anchorIds.has(x.id)).map(strip);
		const validationCases = all.filter((x) => !x.id.startsWith("suite/") && !anchorIds.has(x.id)).map(strip);

		const trained = new Set(
			(JSON.parse(a.trained_json) as { role: string; question: string }[]).map((q) => `${q.role} ${q.question}`),
		);
		const rules = fallbackAnswers(db, ds.manifest.rows);
		const judge = (cases: readonly Case[]): QuestionResult[] => {
			const by = new Map<string, Case[]>();
			for (const x of cases) {
				const k = `${x.role} ${x.question}`;
				const list = by.get(k);
				if (list) list.push(x);
				else by.set(k, [x]);
			}
			return [...by.keys()].sort().map((k) => judgeQuestion(by.get(k)!, rules, trained.has(k), c));
		};

		const rows = new Map(ds.manifest.rows.map((r) => [r.id, r]));
		const state = db.prepare("SELECT state_json FROM decisions WHERE id = ?");
		const seers = [a, ...(active ? [active] : [])].map((x) => seenBy(db, x));
		const seenIds = new Set(
			[...new Set(anchorCases.map((x) => x.id))].filter((x) => {
				const row = rows.get(x)!;
				const text = textKey((state.get(x) as { state_json: string }).state_json);
				return seers.some((s) => s(row.role, row.state_hash, text));
			}),
		);
		const critical = new Set(suite.cases.filter((x) => x.critical).map((x) => x.id));
		const report: EvaluationReport = {
			models: { candidate: a.id, reference: active?.id ?? d.released, released: d.released },
			temperatures,
			scoredAt,
			test: null,
			validation: judge(validationCases),
			suite: {
				cases: suite.cases.length,
				referenceWrong: suiteCases
					.filter((x) => wrong(verdict(x.p[REFERENCE]!, bandOf(x.role, x.question)), x.label))
					.map((x) => x.id),
				regressions: suiteRegressions(suiteCases, critical, c),
			},
			anchors: {
				revision: ds.manifest.anchors?.revision ?? null,
				asked: new Set(anchorCases.map((x) => x.id)).size,
				seen: seenIds.size,
				changed: changedAnswers(anchorCases, c, (x) => seenIds.has(x)),
			},
			latency_ms: Object.fromEntries(Object.entries(latency).map(([k, v]) => [k, median(v)])),
			peak_gb: peak,
			serves: [],
		};
		const uncalibrated = mine.temperature === null ? mine.why : null;
		let v = decide(report, uncalibrated, c);
		if (v.reasons.length === 0) {
			// Nothing speaks against it yet: now, and only now, the sealed test set.
			if (d.signal?.aborted) throw new Stopped("asked to stop during the evaluation");
			const t = writeDataset(db, dsId, d.workDir, {
				splits: [],
				test: { by: `evaluation ${id}`, purpose: `candidate ${a.id}` },
				now: d.now(),
			});
			report.test = judge((await ask(t.files.test!, "test")).map(strip));
			report.latency_ms = Object.fromEntries(Object.entries(latency).map(([k, x]) => [k, median(x)]));
			v = decide(report, uncalibrated, c);
			report.serves = v.serves;
		}
		db.transaction(() => {
			db.prepare(
				"UPDATE decision_evaluations SET ended_at = ?, verdict = ?, reasons_json = ?, report_json = ? WHERE id = ?",
			).run(d.now().toISOString(), v.verdict, JSON.stringify(v.reasons), JSON.stringify(report), id);
			db.prepare("UPDATE decision_artifacts SET state = 'evaluated' WHERE id = ? AND state = 'candidate'").run(a.id);
		})();
		d.say(`candidate ${a.id} ${v.verdict}${v.reasons.length ? `: ${v.reasons.join("; ")}` : ""}`);
		return { id, verdict: v.verdict, reasons: v.reasons };
	} catch (err) {
		db.prepare("UPDATE decision_evaluations SET ended_at = ?, error = ? WHERE id = ? AND ended_at IS NULL").run(
			d.now().toISOString(),
			(err as Error).message.slice(0, 400),
			id,
		);
		throw err;
	} finally {
		deleteDatasetFiles(d.workDir);
	}
}

/** The dataset to judge an earlier candidate on: the latest frozen one whose test set is still sealed, or none. */
export function datasetFor(db: Db): string | null {
	const r = db
		.prepare(
			`SELECT d.id FROM decision_datasets d JOIN decision_test_sets t ON t.id = d.test_set_id
			 WHERE t.retired_at IS NULL ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1`,
		)
		.get() as { id: string } | undefined;
	return r?.id ?? null;
}

export interface ManifestDiff {
	added: string[];
	removed: string[];
	relabelled: { id: string; question: string; from: boolean; to: boolean }[];
	/** Counts by `role question class · source via`, and by day. */
	groups: { what: "added" | "removed" | "relabelled"; key: string; n: number }[];
	days: { day: string; added: number; removed: number }[];
}

/** What two models were trained on, compared by example (role and state): added, removed, or labelled otherwise. */
export function compareTraining(
	x: DatasetManifest,
	y: DatasetManifest,
	used: (role: string, question: string, which: "x" | "y") => boolean,
): ManifestDiff {
	const labels = (m: DatasetManifest, which: "x" | "y") => {
		const out = new Map<string, { row: ManifestRow; question: string }>();
		for (const r of m.rows)
			if (r.split === "train")
				for (const q of Object.keys(r.questions))
					if (used(r.role, q, which)) out.set(`${r.role}|${r.state_hash}|${q}`, { row: r, question: q });
		return out;
	};
	const a = labels(x, "x");
	const b = labels(y, "y");
	const diff: ManifestDiff = { added: [], removed: [], relabelled: [], groups: [], days: [] };
	const groups = new Map<string, ManifestDiff["groups"][number]>();
	const days = new Map<string, { day: string; added: number; removed: number }>();
	const count = (what: "added" | "removed" | "relabelled", e: { row: ManifestRow; question: string }) => {
		const l = e.row.questions[e.question]!;
		const key = `${e.row.role} ${e.question} ${l.label ? "yes" : "no"} · ${l.source}${l.via ? ` (${l.via})` : ""}`;
		const g = groups.get(`${what}|${key}`) ?? { what, key, n: 0 };
		g.n++;
		groups.set(`${what}|${key}`, g);
		if (what === "relabelled") return;
		const d = days.get(e.row.day) ?? { day: e.row.day, added: 0, removed: 0 };
		d[what]++;
		days.set(e.row.day, d);
	};
	for (const [k, e] of b) {
		const old = a.get(k);
		if (!old) {
			diff.added.push(e.row.id);
			count("added", e);
		} else if (old.row.questions[e.question]!.label !== e.row.questions[e.question]!.label) {
			const to = e.row.questions[e.question]!.label;
			diff.relabelled.push({ id: e.row.id, question: e.question, from: !to, to });
			count("relabelled", e);
		}
	}
	for (const [k, e] of a)
		if (!b.has(k)) {
			diff.removed.push(e.row.id);
			count("removed", e);
		}
	diff.groups = [...groups.values()].sort((p, q) => p.what.localeCompare(q.what) || p.key.localeCompare(q.key));
	diff.days = [...days.values()].sort((p, q) => p.day.localeCompare(q.day));
	return diff;
}
