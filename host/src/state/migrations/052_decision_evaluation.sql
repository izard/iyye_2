-- Copyright 2026 Alexander Komarov
-- SPDX-License-Identifier: Apache-2.0
--
-- The anchor set and the evaluation of candidates (plan 0.017 N4, owner decision 10).
--
-- An anchor is one owner-labelled example (a role and a state) that is never trained on again, so that every
-- later model can be asked the same decisions. Ids and hashes only. It goes with its decision (`/forget`
-- deletes decisions by scope, and anchors that name the person: decisions/dataset.ts `forgetAnchors`).
CREATE TABLE decision_anchors (
	role TEXT NOT NULL,
	state_hash TEXT NOT NULL,
	decision_id TEXT NOT NULL REFERENCES decisions (id) ON DELETE CASCADE,
	-- The dataset it was first kept out of.
	dataset_id TEXT REFERENCES decision_datasets (id) ON DELETE SET NULL,
	added_at TEXT NOT NULL,
	PRIMARY KEY (role, state_hash)
);
CREATE INDEX decision_anchors_decision ON decision_anchors (decision_id);

-- One evaluation of one candidate. The row and its criteria are written before anything is scored; the
-- verdict once, at the end. A row with `ended_at` and no verdict did not finish (`error` says why), and
-- decides nothing. The report holds figures and decision ids, never what anyone said.
CREATE TABLE decision_evaluations (
	id TEXT PRIMARY KEY,
	artifact_id TEXT NOT NULL REFERENCES decision_artifacts (id),
	dataset_id TEXT NOT NULL REFERENCES decision_datasets (id),
	-- What the candidate was compared with: the released pin, or the active bundle's id.
	reference TEXT NOT NULL,
	criteria_json TEXT NOT NULL,
	suite_sha256 TEXT NOT NULL,
	anchor_revision TEXT,
	started_at TEXT NOT NULL,
	ended_at TEXT,
	verdict TEXT CHECK (verdict IN ('passed', 'held', 'rejected')),
	reasons_json TEXT,
	report_json TEXT,
	error TEXT,
	-- The owner's answer to a held candidate.
	review TEXT CHECK (review IN ('accept', 'reject')),
	reviewed_by TEXT,
	reviewed_at TEXT,
	CHECK (verdict IS NULL OR ended_at IS NOT NULL),
	CHECK (review IS NULL OR verdict = 'held')
);
CREATE INDEX decision_evaluations_artifact ON decision_evaluations (artifact_id, started_at);
CREATE TRIGGER decision_evaluations_criteria_frozen
BEFORE UPDATE OF id, artifact_id, dataset_id, reference, criteria_json, suite_sha256, anchor_revision, started_at ON decision_evaluations
BEGIN
	SELECT RAISE(ABORT, 'what a candidate is judged by is fixed before it is scored');
END;
CREATE TRIGGER decision_evaluations_verdict_once
BEFORE UPDATE OF ended_at, verdict, reasons_json, report_json, error ON decision_evaluations WHEN OLD.ended_at IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'an evaluation has one verdict');
END;
CREATE TRIGGER decision_evaluations_review_once
BEFORE UPDATE OF review, reviewed_by, reviewed_at ON decision_evaluations WHEN OLD.review IS NOT NULL
BEGIN
	SELECT RAISE(ABORT, 'a held candidate is reviewed once');
END;
