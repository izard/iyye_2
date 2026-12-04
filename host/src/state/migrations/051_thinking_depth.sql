-- Copyright 2026 Alexander Komarov
-- SPDX-License-Identifier: Apache-2.0

-- The owner's reasoning depth per model selection (`/think`, owner decision 2026-12-04). It applies only to a
-- model whose chat template knows that depth (registry `reasoning_effort`); otherwise the model's registry
-- default does. No row: the registry default.
CREATE TABLE thinking_depth (
	selection TEXT PRIMARY KEY CHECK (selection IN ('web', 'telegram', 'background')),
	depth TEXT NOT NULL CHECK (depth IN ('off', 'low', 'medium', 'high', 'xhigh')),
	set_by TEXT NOT NULL,
	set_at TEXT NOT NULL
);
