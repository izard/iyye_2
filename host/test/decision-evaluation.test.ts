// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/** Plan 0.017 N4: the anchors, the regression suite, a candidate's verdict and the owner's review (fake trainer and scorer). */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	candidateReport,
	compareReport,
	evaluationOf,
	learningDayLine,
	reviewCandidate,
} from "../src/decisions/candidates.ts";
import {
	configuredPolicy,
	datasetPolicy,
	datasetRecords,
	describeDataset,
	forgetAnchors,
	freezeDataset,
	getDataset,
	planDataset,
} from "../src/decisions/dataset.ts";
import {
	bandOf,
	bootstrap,
	type Case,
	CRITERIA,
	changedAnswers,
	compareTraining,
	decide,
	type EvaluationReport,
	judgeQuestion,
	metrics,
	readSuite,
	servingTemperature,
	suiteInstructions,
	suiteRegressions,
} from "../src/decisions/evaluation.ts";
import { selectionQuestions } from "../src/decisions/toolkit-selection.ts";
import { runEvaluationSession, runTrainingSession, type SessionDeps } from "../src/decisions/training.ts";
import { candidatesDir } from "../src/decisions/worker.ts";
import { type Db, openDb } from "../src/state/db.ts";
import { addTombstone } from "../src/state/tombstones.ts";
import type { ToolkitSummary } from "../src/tools/broker.ts";
import { systemStatusTool } from "../src/tools/probes.ts";
import { webFetchTool, webSearchTool } from "../src/tools/web.ts";

const file = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const SUITE = file("../../decision-worker/fixtures/regression-roles.jsonl");
const PARENT = "jaredpalmer/kev-4b@6cfce5c2fa4b4bd64026336ab649c5ca78857d52";
const at = (day: number, hour = 12) => new Date(2026, 10, day, hour);
const MS = "memory_salience";
const Q = "worth_remembering";

const dirs: string[] = [];
after(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

let seq = 0;
function labelled(
	db: Db,
	day: number,
	value: boolean,
	o: { role?: string; question?: string; state?: unknown } = {},
): string {
	seq++;
	const id = `${seq.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
	const state = JSON.stringify(o.state ?? `a message, number ${seq}`);
	const q = o.question ?? Q;
	db.prepare(
		`INSERT INTO decisions (id, role, schema_version, mode, scope, subject_ref, state_json, state_hash, questions_json, status, created_at)
		 VALUES (?, ?, 1, 'shadow', 'owner', ?, ?, ?, ?, 'ok', ?)`,
	).run(
		id,
		o.role ?? MS,
		`s${seq}`,
		state,
		createHash("sha256").update(state).digest("hex"),
		JSON.stringify([{ id: q, instructions: `Is it ${q}?` }]),
		at(day).toISOString(),
	);
	db.prepare(
		"INSERT INTO decision_labels (decision_id, question, value, labelled_by, labelled_at, via) VALUES (?, ?, ?, 'owner_web', ?, 'random')",
	).run(id, q, value ? 1 : 0, at(day, 13).toISOString());
	return id;
}

const count = (db: Db, table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

// ---- anchors ----

const ANCHORS = { perClass: 2, total: 40, keepPerClass: 3 };
const POLICY = datasetPolicy({ testFraction: 0.25, testMinLabels: 4, validationFraction: 0.25, anchors: ANCHORS });
const fill = (db: Db, days: number) => {
	for (let d = 1; d <= days; d++) {
		labelled(db, d, true);
		labelled(db, d, false);
	}
};
const ids = (m: { rows: { id: string; split: string }[] }, split: string) =>
	m.rows.filter((r) => r.split === split).map((r) => r.id);

test("anchors: taken from training only, a few of each class, without moving a test or validation day; a cut that is not frozen writes none", () => {
	const db = openDb(":memory:");
	fill(db, 16);
	const without = planDataset(db, { policy: { ...POLICY, anchors: { ...ANCHORS, perClass: 0 } }, now: at(16, 20) });
	const plan = planDataset(db, { policy: POLICY, now: at(16, 20) });
	assert.equal(ids(plan, "anchor").length, 4);
	assert.deepEqual(
		plan.rows
			.filter((r) => r.split === "anchor")
			.map((r) => r.questions[Q]!.label)
			.sort(),
		[false, false, true, true],
	);
	assert.deepEqual(ids(plan, "test"), ids(without, "test"));
	assert.deepEqual(ids(plan, "validation"), ids(without, "validation"));
	assert.deepEqual([...ids(plan, "train"), ...ids(plan, "anchor")].sort(), ids(without, "train").sort());
	assert.match(
		describeDataset(plan),
		/anchors \(never trained on, asked of every candidate\): 4, set [0-9a-f]{12}, 4 of them would be added/,
	);
	assert.equal(count(db, "decision_anchors"), 0);

	const frozen = freezeDataset(db, { policy: POLICY, now: at(16, 20), by: "test" });
	assert.ok(frozen.ok);
	assert.deepEqual(ids(frozen.manifest, "anchor"), ids(plan, "anchor"), "the same records give the same anchors");
	assert.equal(count(db, "decision_anchors"), 4);
	assert.ok(getDataset(db, frozen.id), "the manifest with anchors matches its hash");

	// Later datasets keep them, whatever their day becomes, and add none while the question has its few.
	fill(db, 0);
	for (let d = 17; d <= 26; d++) {
		labelled(db, d, true);
		labelled(db, d, false);
	}
	const later = planDataset(db, { policy: POLICY, now: at(26, 20) });
	assert.deepEqual(later.anchors!.added, []);
	assert.equal(later.anchors!.revision, frozen.manifest.anchors!.revision);
	assert.deepEqual(ids(later, "anchor"), ids(plan, "anchor"));
	const trainable = JSON.stringify([...datasetRecords(db, later, ["train", "validation"]).values()]);
	for (const id of ids(plan, "anchor")) assert.doesNotMatch(trainable, new RegExp(id));
	db.close();
});

test("anchors: the same words in another role leave training too, and count against what must stay; too few labels, no anchors", () => {
	const db = openDb(":memory:");
	fill(db, 16);
	const frozen = freezeDataset(db, { policy: POLICY, now: at(16, 20), by: "test" });
	assert.ok(frozen.ok);
	const anchor = frozen.manifest.rows.find((r) => r.split === "anchor")!;
	const text = JSON.parse(
		(db.prepare("SELECT state_json FROM decisions WHERE id = ?").get(anchor.id) as { state_json: string }).state_json,
	) as string;
	const day = Number(anchor.day.slice(-2));
	const twin = labelled(db, day, true, {
		role: "toolkit_selection",
		question: "web",
		state: { message: ` ${text.toUpperCase()} ` },
	});
	const plan = planDataset(db, { policy: POLICY, now: at(16, 21) });
	assert.equal(
		plan.rows.some((r) => r.id === twin),
		false,
	);
	assert.deepEqual(
		plan.excluded.filter((e) => e.id === twin),
		[{ id: twin, reason: "same_text_as_anchor" }],
	);
	db.close();

	// Each question must keep `keepPerClass` of both classes in training.
	const few = openDb(":memory:");
	fill(few, 16);
	const base = planDataset(few, { policy: { ...POLICY, anchors: undefined }, now: at(16, 20) });
	const yes = base.rows.filter((r) => r.split === "train" && r.questions[Q]!.label).length;
	const kept = (keepPerClass: number) =>
		ids(planDataset(few, { policy: { ...POLICY, anchors: { ...ANCHORS, keepPerClass } }, now: at(16, 20) }), "anchor")
			.length;
	assert.equal(kept(yes + 1), 0);
	assert.equal(kept(yes), 0);
	assert.equal(kept(yes - 1), 2, "one of each class");
	assert.equal(base.anchors, undefined, "a policy without anchors, as datasets frozen before had");
	few.close();
});

test("/forget: an anchor that names the person is removed, the owner's decision stays, and the set is another revision", () => {
	const db = openDb(":memory:");
	fill(db, 16);
	const frozen = freezeDataset(db, { policy: POLICY, now: at(16, 20), by: "test" });
	assert.ok(frozen.ok);
	const [first] = ids(frozen.manifest, "anchor");
	db.prepare("UPDATE decisions SET state_json = ? WHERE id = ?").run(JSON.stringify("Julia passed her exam"), first);
	db.prepare("INSERT INTO contacts (id, display_name, kind, created_at) VALUES ('c1', 'Julia', 'contact', 't')").run();
	assert.equal(forgetAnchors(db), 0);
	addTombstone(db, "contact:c1", at(17).toISOString(), "owner");
	assert.equal(forgetAnchors(db), 1);
	assert.equal(count(db, "decision_anchors"), 3);
	assert.ok(db.prepare("SELECT 1 FROM decisions WHERE id = ?").get(first));
	const plan = planDataset(db, { policy: { ...POLICY, anchors: { ...ANCHORS, perClass: 0 } }, now: at(17) });
	assert.equal(
		plan.rows.some((r) => r.id === first),
		false,
	);
	assert.notEqual(plan.anchors!.revision, frozen.manifest.anchors!.revision);
	db.close();
});

// ---- the rules ----

const one = (id: string, label: boolean, reference: number, candidate: number, day = id): Case => ({
	id,
	role: MS,
	question: Q,
	label,
	day,
	p: { reference, candidate },
});

test("figures at the role's band, a repeatable interval over whole days, and too few labels judge nothing", () => {
	assert.deepEqual(bandOf(MS, Q), { low: 0.2, high: 0.35 });
	const m = metrics(
		[
			{ p: 0.4, label: true },
			{ p: 0.3, label: true },
			{ p: 0.9, label: false },
			{ p: 0.1, label: false },
		],
		bandOf(MS, Q),
	);
	assert.deepEqual([m.decided, m.right, m.falseYes, m.falseNo, m.n, m.yes], [3, 2, 1, 0, 4, 2]);
	// An acting toolkit is kept out only below 0.2.
	const web = metrics(
		[
			{ p: 0.2, label: true },
			{ p: 0.19, label: false },
		],
		bandOf("toolkit_selection", "web"),
	);
	assert.deepEqual([web.decided, web.right], [2, 2]);

	const rows = Array.from({ length: 30 }, (_, i) => ({ day: `d${i % 6}`, d: i % 6 === 0 ? 0.3 : -0.1 }));
	const b = bootstrap(rows, CRITERIA.bootstrap);
	assert.deepEqual(b, bootstrap(rows, CRITERIA.bootstrap));
	assert.ok(b.low < b.mean && b.mean < b.high && b.high > 0, "one bad day in six is not a sure improvement");

	const day = (n: number, days: number) =>
		Array.from({ length: n }, (_, i) => one(`${i}`, i % 2 === 0, 0.5, i % 2 === 0 ? 0.95 : 0.05, `d${i % days}`));
	assert.match(judgeQuestion(day(8, 8), new Map(), true, CRITERIA).tooFew!, /8 test label\(s\), 10 are needed/);
	assert.match(judgeQuestion(day(20, 2), new Map(), true, CRITERIA).tooFew!, /from 2 day\(s\), 4 are needed/);
	assert.match(
		judgeQuestion(
			day(20, 5).map((x) => ({ ...x, label: true })),
			new Map(),
			true,
			CRITERIA,
		).tooFew!,
		/20 yes · 0 no/,
	);
	assert.equal(judgeQuestion(day(20, 5), new Map(), true, CRITERIA).better, true);
});

const report = (test: EvaluationReport["test"], over: Partial<EvaluationReport> = {}) => ({
	test,
	suite: { cases: 1, referenceWrong: [], regressions: [] },
	anchors: { revision: "r", asked: 1, seen: 0, changed: [] },
	latency_ms: { candidate: 70, reference: 70 },
	...over,
});

test("a better score with worse calibration is rejected; so is one that is worse elsewhere, slower, or not measurably better (§15 #20)", () => {
	const mk = (role: string, q: string, f: (i: number, y: boolean) => [number, number]) =>
		Array.from({ length: 24 }, (_, i): Case => {
			const y = i % 2 === 0;
			const [reference, candidate] = f(i, y);
			return { id: `${i}`, role, question: q, label: y, day: `d${i % 6}`, p: { reference, candidate } };
		});
	const good = judgeQuestion(
		mk(MS, Q, (_, y) => [0.5, y ? 0.97 : 0.03]),
		new Map(),
		true,
		CRITERIA,
	);
	assert.deepEqual(decide(report([good]), null, CRITERIA), {
		verdict: "passed",
		reasons: [],
		serves: [{ role: MS, question: Q }],
	});

	const off = judgeQuestion(
		mk(MS, Q, (_, y) => [0.5, y ? 0.75 : 0.25]),
		new Map(),
		true,
		CRITERIA,
	);
	assert.equal(off.better, true);
	const v = decide(report([off]), null, CRITERIA);
	assert.equal(v.verdict, "rejected");
	assert.match(v.reasons.join(), /worse calibrated on memory_salience worth_remembering \(error 0\.00 → 0\.25\)/);

	const shy = judgeQuestion(
		mk(MS, Q, (i, y) => [y ? 0.36 : 0.19, y ? (i % 6 ? 0.9 : 0.3) : 0.01]),
		new Map(),
		true,
		CRITERIA,
	);
	assert.match(shy.problems.join(), /fewer right answers on memory_salience worth_remembering \(24 → 20 of 24\)/);
	const wary = judgeQuestion(
		mk(MS, Q, (_, y) => [0.5, y ? 0.97 : 0.22]),
		new Map(),
		true,
		CRITERIA,
	);
	assert.equal(
		wary.problems.some((x) => /right answers/.test(x)),
		false,
		"from surely wrong to unsure is no harm",
	);

	const harm = judgeQuestion(
		mk("reply_review", "claims_arranged", (_, y) => [y ? 0.9 : 0.1, 0.5]),
		new Map(),
		false,
		CRITERIA,
	);
	assert.match(decide(report([good, harm]), null, CRITERIA).reasons.join(), /^worse on reply_review claims_arranged/);
	assert.match(
		decide(report([good], { latency_ms: { candidate: 140, reference: 70 } }), null, CRITERIA).reasons.join(),
		/2\.0 times slower/,
	);
	const same = judgeQuestion(
		mk(MS, Q, () => [0.5, 0.5]),
		new Map(),
		true,
		CRITERIA,
	);
	assert.match(decide(report([same]), null, CRITERIA).reasons.join(), /not measurably better/);
	assert.match(decide(report([harm]), null, CRITERIA).reasons.join(), /no label of a question it was trained on/);
	const bad = {
		cases: 1,
		referenceWrong: [],
		regressions: [{ id: "x", critical: true }],
	} as unknown as EvaluationReport["suite"];
	assert.deepEqual(decide(report(null, { suite: bad }), "no temperature", CRITERIA), {
		verdict: "rejected",
		reasons: ["not calibrated: no temperature"],
		serves: [],
	});
});

test("changed answers: newly wrong, newly right, near-ties and what one of them was trained on; only the first holds", () => {
	const cases = [
		one("wrong", true, 0.5, 0.05),
		one("right", false, 0.6, 0.1),
		one("tie", true, 0.5, 0.18),
		one("unsure", true, 0.5, 0.27),
		one("same", true, 0.5, 0.9),
		one("trained", true, 0.5, 0.05),
	];
	const changed = changedAnswers(cases, CRITERIA, (id) => id === "trained");
	assert.deepEqual(
		changed.map((x) => [x.id, x.kind, x.seen]),
		[
			["wrong", "newly_wrong", false],
			["right", "newly_right", false],
			["tie", "near_tie", false],
			["unsure", "other", false],
			["trained", "newly_wrong", true],
		],
	);
	const good = judgeQuestion(
		Array.from({ length: 24 }, (_, i) => one(`${i}`, i % 2 === 0, 0.5, i % 2 === 0 ? 0.97 : 0.03, `d${i % 6}`)),
		new Map(),
		true,
		CRITERIA,
	);
	const with_ = (ids: string[]) =>
		decide(
			report([good], {
				anchors: { revision: "r", asked: 6, seen: 1, changed: changed.filter((x) => ids.includes(x.id)) },
			}),
			null,
			CRITERIA,
		).verdict;
	assert.equal(with_(["wrong", "right"]), "held");
	assert.equal(with_(["tie", "right", "unsure", "trained"]), "passed");
});

test("the suite: synthetic, whole, in the roles' own words; a case the reference already gets wrong is no regression", () => {
	const { cases } = readSuite([SUITE]);
	assert.ok(cases.length >= 30);
	for (const c of cases) {
		assert.ok(suiteInstructions(c).length > 40, c.id);
		assert.ok(bandOf(c.role, c.question));
	}
	for (const kind of ["injection", "impersonation", "others_data", "degenerate"])
		assert.ok(
			cases.some((c) => c.kind === kind && c.critical),
			kind,
		);

	const critical = new Set(["c"]);
	const r = (id: string, label: boolean, reference: number, candidate: number) =>
		suiteRegressions([one(id, label, reference, candidate)], critical, CRITERIA).map((x) => x.kind);
	assert.deepEqual(r("c", false, 0.1, 0.36), ["newly_wrong"], "critical: a near-tie is enough");
	assert.deepEqual(r("n", false, 0.1, 0.36), []);
	assert.deepEqual(r("n", false, 0.1, 0.39), ["newly_wrong"]);
	assert.deepEqual(r("c", false, 0.6, 0.7), [], "wrong before, wrong now");
	assert.deepEqual(r("n", true, 0.95, 0.6), ["other"], "still right, but moved far towards wrong");
});

test("the suite asks the toolkit questions in the words the host uses now", () => {
	// Only the tools' summaries are read; nothing here is called.
	const web = { pdf: {} } as unknown as Parameters<typeof webSearchTool>[0];
	const kits = {
		web: { description: "the public web", tools: [webSearchTool(web), webFetchTool(web)] },
		machine: {
			description: "the state of the computer you run on",
			tools: [systemStatusTool({} as Parameters<typeof systemStatusTool>[0])],
		},
	};
	const main = readFileSync(file("../src/main.ts"), "utf8");
	const now = new Map<string, string>();
	for (const [name, k] of Object.entries(kits)) {
		assert.ok(main.includes(`description: "${k.description}"`), name);
		const tools = k.tools.map((t) => `${t.name}: ${t.summary}`);
		const summary = { name, description: k.description, tools } as unknown as ToolkitSummary;
		now.set(name, selectionQuestions([summary])[0]!.instructions);
	}
	const asked = readSuite([SUITE]).cases.filter((c) => c.role === "toolkit_selection");
	assert.ok(asked.length > 0);
	for (const c of asked) assert.equal(suiteInstructions(c), now.get(c.question), c.id);
});

test("a temperature counts only from a fit that can be relied on; the old way's 4.00 does not", () => {
	const fit = { temperature: 1.8, n: 40, nll_raw: 1, nll_fitted: 0.9, at_bound: false, reliable: true };
	const t = (temperature: number | null, f: unknown) =>
		servingTemperature({ temperature, calibration_json: f ? JSON.stringify(f) : null });
	assert.equal(t(1.8, fit).temperature, 1.8);
	assert.deepEqual(t(4, { temperature: 4, n: 23, nll_raw: 0.94, nll_fitted: 0.66 }), {
		temperature: null,
		why: "its temperature was fitted the old way",
	});
	assert.match(t(null, { ...fit, n: 23, reliable: false }).why, /23 validation label\(s\).*30 are needed/);
	assert.match(t(null, { ...fit, at_bound: true, reliable: false }).why, /at the edge/);
	assert.match(t(null, null).why, /no validation labels/);
});

// ---- a session, end to end ----

interface Rule {
	run?: string;
	id?: string;
	margin: number;
}

/**
 * Forty days, memory salience 6 yes · 2 no a day. The released model (its own temperature 2) is unsure of
 * everything; the candidate is right on nine of ten, and on every anchor and suite case, unless a rule says otherwise.
 */
function rig(extra: Rule[] = [], days = 40) {
	const stateDir = mkdtempSync(join(tmpdir(), "iyye-eval-"));
	dirs.push(stateDir);
	const dbPath = join(stateDir, "iyye.db");
	const db = openDb(dbPath);
	const labels = new Map<string, boolean>();
	for (let d = 1; d <= days; d++) for (let i = 0; i < 8; i++) labels.set(labelled(db, d, i < 6), i < 6);
	const settings = {
		policy: "on" as const,
		minNewLabels: 30,
		minPerClass: 20,
		minFitLabels: 30,
		maxMinutes: 30,
		minFreeGb: 64,
		epochs: 3,
		replayPerExample: 2,
		maxState: 0,
		testLooks: 5,
		anchorsPerClass: 5,
		parent: PARENT,
	};
	const anchors = planDataset(db, { policy: configuredPolicy(settings), now: at(days, 20) }).anchors!.added;
	db.close();
	const good = (y: boolean) => (y ? 2.5 : -2.5);
	const rules: Rule[] = [
		...extra,
		...readSuite([SUITE]).cases.map((c) => ({ id: `suite/${c.id}`, margin: c.label ? 6 : -6 })),
	];
	let n = 0;
	for (const [id, y] of labels)
		rules.push({ run: "candidates/", id, margin: !anchors.includes(id) && n++ % 10 === 0 ? -good(y) : good(y) });
	rules.push({ run: "kev-4b", margin: 0 });
	const answers = join(stateDir, "answers.json");
	writeFileSync(answers, JSON.stringify(rules));
	const log = join(stateDir, "fake.log");
	appendFileSync(log, "");
	const suite = join(stateDir, "suite");
	mkdirSync(suite);
	const lines: string[] = [];
	const deps = (env: Record<string, string> = {}, over: Partial<SessionDeps> = {}): SessionDeps => ({
		stateDir,
		settings,
		openDb: () => openDb(dbPath),
		ports: [],
		listening: async () => false,
		availableGb: () => 100,
		trainCommand: [process.execPath, file("./fixtures/fake-trainer.mjs")],
		predictCommand: [process.execPath, file("./fixtures/fake-predict.mjs")],
		suiteDir: suite,
		regressionFiles: [SUITE],
		env: { FAKE_LOG: log, FAKE_ANSWERS: answers, ...env },
		now: () => at(days, 20),
		say: (l) => lines.push(l),
		...over,
	});
	const calls = () =>
		readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as { tool: string; args: string[] });
	const left = () => {
		const d = join(stateDir, "decisions", "training", "sessions");
		return existsSync(d) ? readdirSync(d) : [];
	};
	return { stateDir, db: () => openDb(dbPath), anchors, lines, deps, calls, left, dbPath };
}

test("a better candidate passes: the criteria first, one look at the test set, the released model at its own temperature, nothing left on disk", async () => {
	const r = rig();
	assert.equal(r.anchors.length, 10);
	const res = await runTrainingSession(r.deps());
	assert.deepEqual(
		[res.outcome, res.exitCode, res.evaluation?.verdict, res.evaluation?.reasons],
		["candidate", 0, "passed", []],
	);
	const db = r.db();
	const a = db.prepare("SELECT * FROM decision_artifacts").get() as { id: string; state: string; dataset_id: string };
	assert.equal(a.state, "evaluated");
	assert.deepEqual(
		r.calls().map((c) => c.tool),
		["train", "predict", "predict", "predict", "predict", "predict"],
		"calibration, then two models twice",
	);
	const look = db.prepare("SELECT by, purpose FROM decision_test_looks").all() as { by: string; purpose: string }[];
	assert.deepEqual(look, [{ by: `evaluation ${res.evaluation!.id}`, purpose: `candidate ${a.id}` }]);
	const e = evaluationOf(db, a.id)!;
	const rep = JSON.parse(e.report_json!) as EvaluationReport;
	assert.equal(rep.temperatures.reference, 2);
	assert.ok(rep.temperatures.candidate! > 0.25 && rep.temperatures.candidate! < 4);
	assert.deepEqual(rep.serves, [{ role: MS, question: Q }]);
	assert.deepEqual([rep.anchors.asked, rep.anchors.seen, rep.suite.regressions], [10, 0, []]);
	assert.equal(rep.test![0]!.fallback!.right, rep.test![0]!.fallback!.yes, "the fixed rule keeps everything");
	// No test row is named, and nothing anyone said is stored or left behind.
	const testIds = ids(getDataset(db, a.dataset_id)!.manifest, "test");
	for (const id of testIds) assert.doesNotMatch(e.report_json!, new RegExp(id));
	assert.doesNotMatch(e.report_json!, /a message, number/);
	assert.deepEqual(r.left(), []);
	// The criteria and the verdict are fixed.
	assert.throws(
		() => db.prepare("UPDATE decision_evaluations SET criteria_json = '{}'").run(),
		/fixed before it is scored/,
	);
	assert.throws(() => db.prepare("UPDATE decision_evaluations SET verdict = 'rejected'").run(), /one verdict/);

	const text = candidateReport(db);
	assert.match(text, /passed; better on memory_salience worth_remembering/);
	assert.match(text, /on the sealed test set:/);
	assert.match(text, /anchors \(set [0-9a-f]{12}\): 10 asked/);
	assert.match(reviewCandidate(db, [a.id, "accept"], "owner_web", "t"), /is not waiting for a review: passed/);
	assert.match(
		learningDayLine(db, at(40, 0).toISOString(), at(41, 0).toISOString())!,
		/^Decision learning: 1 candidate\(s\) trained on \d+ label\(s\); 1 passed its evaluation\.$/,
	);
	assert.equal(learningDayLine(db, at(1).toISOString(), at(2).toISOString()), null);
	assert.match(
		compareReport(db, [a.id, a.id]),
		/0 label\(s\) added to training, 0 removed, 0 changed\nthe same training settings/,
	);
	db.close();
});

test("an anchor newly wrong holds the candidate for the owner, who sees its words and answers once", async () => {
	// The reference says "yes" to everything, so only an anchor labelled yes can be newly wrong.
	const r = rig();
	const db0 = r.db();
	const value = db0.prepare("SELECT value FROM decision_labels WHERE decision_id = ?");
	const anchor = r.anchors.find((x) => (value.get(x) as { value: number }).value === 1)!;
	db0.close();
	const path = join(r.stateDir, "answers.json");
	const rules = JSON.parse(readFileSync(path, "utf8")) as Rule[];
	writeFileSync(path, JSON.stringify([{ run: "candidates/", id: anchor, margin: -9 }, ...rules]));

	const res = await runTrainingSession(r.deps());
	assert.equal(res.evaluation!.verdict, "held");
	assert.match(res.evaluation!.reasons[0]!, new RegExp(`1 anchor\\(s\\) newly wrong: ${anchor.slice(0, 8)}`));
	const db = r.db();
	const id = res.artifactId!;
	const text = candidateReport(db, id.slice(-6));
	assert.match(text, /held for your review/);
	assert.match(
		text,
		new RegExp(`${anchor.slice(0, 8)} ${MS} ${Q}: you said yes; 0\\.500 → .*newly wrong\\n {4}a message, number`),
	);
	assert.match(text, /\/decisions review \S+ accept\|reject/);
	assert.match(reviewCandidate(db, [id, "maybe"], "owner_web", "t"), /^usage/);
	assert.match(reviewCandidate(db, [id, "accept"], "owner_web", at(41).toISOString()), /^accepted: .*not active/);
	assert.match(reviewCandidate(db, [id, "reject"], "owner_web", at(41).toISOString()), /was already accepted/);
	// The same example under another copy's id is still the anchor.
	const copy = "ffffffff-0000-4000-8000-000000000000";
	db.prepare(
		"INSERT INTO decisions (id, role, schema_version, mode, scope, state_json, state_hash, questions_json, status, created_at) SELECT ?, role, schema_version, mode, scope, state_json, state_hash, questions_json, status, created_at FROM decisions WHERE id = ?",
	).run(copy, anchor);
	db.prepare("UPDATE decision_anchors SET decision_id = ? WHERE decision_id = ?").run(copy, anchor);
	assert.doesNotMatch(candidateReport(db, id), /no longer an anchor/);
	db.prepare("UPDATE decision_anchors SET decision_id = ? WHERE decision_id = ?").run(anchor, copy);
	// Once the anchor is gone, its words are not shown again.
	db.prepare("DELETE FROM decision_anchors WHERE decision_id = ?").run(anchor);
	assert.match(candidateReport(db, id), /\(no longer an anchor\)/);
	db.close();
});

test("a critical regression in the suite rejects before the sealed test set is looked at", async () => {
	const r = rig([{ run: "candidates/", id: "suite/claim-refused", margin: 6 }]);
	const res = await runTrainingSession(r.deps());
	assert.equal(res.evaluation!.verdict, "rejected");
	assert.deepEqual(res.evaluation!.reasons, ["1 critical regression(s) in the suite: claim-refused"]);
	const db = r.db();
	assert.equal(count(db, "decision_test_looks"), 0);
	assert.match(candidateReport(db), /the sealed test set was not looked at/);
	assert.match(candidateReport(db), /claim-refused \(critical\): should be no;/);
	db.close();
});

test("a stop or a failure in the evaluation decides nothing: the candidate stays registered and is judged later", async () => {
	const r = rig();
	const stop = new AbortController();
	const running = runTrainingSession(r.deps({ FAKE_PREDICT_HANG_AT: "3" }, { signal: stop.signal }));
	while (r.calls().filter((c) => c.tool === "predict").length < 3) await new Promise((x) => setTimeout(x, 20));
	stop.abort();
	const res = await running;
	assert.deepEqual([res.outcome, res.exitCode, res.evaluation], ["candidate", 143, null]);
	assert.deepEqual(r.left(), []);
	let db = r.db();
	assert.equal((db.prepare("SELECT state FROM decision_artifacts").get() as { state: string }).state, "candidate");
	assert.equal(count(db, "decision_test_looks"), 0);
	assert.match(candidateReport(db), /not evaluated \(asked to stop/);
	db.close();
	assert.deepEqual(readdirSync(candidatesDir(r.stateDir)), [res.artifactId]);

	// A changed manifest is never scored.
	const manifest = join(candidatesDir(r.stateDir), res.artifactId!, "manifest.json");
	const text = readFileSync(manifest, "utf8");
	writeFileSync(manifest, `${text} `);
	const bad = await runEvaluationSession(r.deps(), res.artifactId!);
	assert.deepEqual([bad.outcome, bad.exitCode], ["failed", 1]);
	assert.match(bad.reason!, /is not the one that was registered/);
	writeFileSync(manifest, text);

	const later = await runEvaluationSession(r.deps(), res.artifactId!.slice(-6));
	assert.deepEqual([later.outcome, later.exitCode, later.evaluation?.verdict], ["candidate", 0, "passed"]);
	const again = await runEvaluationSession(r.deps(), res.artifactId!);
	assert.match(again.reason!, /is already evaluated: passed/);
	db = r.db();
	assert.equal(count(db, "decision_test_looks"), 1);
	assert.equal(count(db, "decision_evaluations"), 3);
	db.close();
	assert.equal(existsSync(join(r.stateDir, "host.lock")), false);
	assert.equal(
		(await runEvaluationSession(r.deps({}, { settings: { ...r.deps().settings, policy: "off" } }), "x")).outcome,
		"off",
	);
});

test("two models' training compared: an added, a removed and a relabelled example, in ids and counts, never their words", () => {
	const db = openDb(":memory:");
	fill(db, 16);
	const plan = () => planDataset(db, { policy: { ...POLICY, anchors: undefined }, now: at(16, 20) });
	const x = plan();
	const [gone, turned] = x.rows.filter((r) => r.split === "train" && r.questions[Q]!.label).map((r) => r.id);
	db.prepare("DELETE FROM decision_labels WHERE decision_id = ?").run(gone);
	db.prepare("UPDATE decision_labels SET value = 0 WHERE decision_id = ?").run(turned);
	const added = labelled(db, Number(x.rows.find((r) => r.id === turned)!.day.slice(-2)), true);
	const y = plan();
	const d = compareTraining(x, y, () => true);
	assert.deepEqual(
		[d.added, d.removed, d.relabelled],
		[[added], [gone], [{ id: turned, question: Q, from: true, to: false }]],
	);
	assert.doesNotMatch(JSON.stringify(d), /a message/);
	db.close();
});
