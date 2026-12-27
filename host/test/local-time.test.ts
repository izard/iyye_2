// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { clockTime, localDay, localStamp, startOfDay } from "../src/local-time.ts";

test("times are shown in the machine's own zone, whatever it is", () => {
	const at = new Date(2026, 0, 2, 23, 5);
	assert.equal(localDay(at), "2026-01-02");
	assert.equal(clockTime(at), "23:05");
	assert.equal(clockTime(at.toISOString()), "23:05");
	assert.equal(localStamp(at.toISOString()), "2026-01-02 23:05");
	assert.equal(startOfDay(at), new Date(2026, 0, 2).toISOString());
	assert.equal(localStamp("[forgotten]"), "[forgotten]", "not a time: shown as it is");
});
