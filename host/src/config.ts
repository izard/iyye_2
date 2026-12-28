// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWindow, type RestWindow } from "./kernel/rhythm.ts";
import {
	parseRemoteModel,
	parseThinkingModel,
	RemoteConfigError,
	type RemoteModelConfig,
} from "./models/remote-config.ts";

/** iyye_2/ — the project root holding config/ and the host package. */
export const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export interface Config {
	stateDir: string;
	webPort: number;
	/** The web chat's listen address (IYYE2_WEB_LISTEN): 127.0.0.1, or "0.0.0.0" / one address for the LAN. */
	webListen: string;
	/** Router launch command; tests replace it with a fake router. */
	llamaServer: string;
	llamaServerArgsPrefix: string[];
	/** llama.cpp `--load-mode` for every model (IYYE2_LLAMA_LOAD_MODE); null: llama.cpp's own default. */
	llamaLoadMode: string | null;
	/**
	 * A model another of the owner's machines serves (plan 0.012, IYYE2_REMOTE_MODEL), reached through the
	 * pass-through on 127.0.0.1:`proxyPort`; its key and certificate are in `<state>/remote/<endpoint>/`.
	 */
	remote: {
		model: RemoteModelConfig | null;
		proxyPort: number;
		/** Questions the owner's turns may hand to it a day (`ask_thinking_model`, IYYE2_THINKING_DAILY_MAX; 0 turns it off). */
		thinkingDailyMax: number;
		/**
		 * The thinking tool's own model (IYYE2_THINKING_MODEL, 2026-10-14): any OpenAI-compatible server on another
		 * of the owner's machines, through its own pass-through on 127.0.0.1:`thinkingProxyPort`, with the key and
		 * certificate in `<state>/remote/<endpoint>/`. Unset: the thinking tool uses `model`.
		 */
		thinkingModel: RemoteModelConfig | null;
		thinkingProxyPort: number;
		/**
		 * `max_tokens` for one thinking question, reasoning included (IYYE2_THINKING_MAX_TOKENS). Null: 65536 for
		 * `thinkingModel`, the registry's output cap for `model`. There is no time limit; this bounds only length.
		 */
		thinkingMaxTokens: number | null;
		/**
		 * The thinking tool's local stand-in (IYYE2_THINKING_LOCAL, owner decision 2026-12-04): a registry model
		 * on this machine whose template knows `high` and `xhigh`, asked while the other machine's thinking model
		 * cannot be (or when there is none), only while it is loaded. Null: none.
		 */
		thinkingLocal: string | null;
		/** `max_tokens` for one question to the stand-in, reasoning included (IYYE2_THINKING_LOCAL_MAX_TOKENS). */
		thinkingLocalMaxTokens: number;
	};
	routerPort: number;
	modelsRegistry: string;
	/** Owner-written identity, the base of every system prompt (HLD §4.1). */
	identityFile: string;
	/** Most models the host keeps loaded at once (enforced by the host, not the router). */
	modelsMax: number;
	/** Background work (plan 0.007 S1): its model, loaded by day like the chat models. */
	backgroundModel: string;
	/**
	 * The voice in shadow (plan 0.009 CH3): the model selected for it at first start (owner decision 7;
	 * `/use <model> voice` changes it; it must be loaded, the host never loads it), whether the shadow runs, and
	 * (CH4) how long a reply waits for its rephrasing.
	 */
	voice: { model: string; shadow: boolean; deadlineS: number };
	/**
	 * The sandbox (owner decision 2026-10-12): `sandbox_run` in the owner's turns when provisioned on Linux
	 * (`IYYE2_SANDBOX=0` turns it off), and in Iyye's own work only with `IYYE2_SANDBOX_BACKGROUND=1`
	 * (a new M4 trial period). Each run's wall-clock limit and memory.
	 */
	sandbox: { on: boolean; background: boolean; timeoutS: number; memoryMb: number };
	/**
	 * The `monitor` toolkit (owner decision 2026-10-12): the owner's turns (`IYYE2_MONITOR=0` turns it off), and
	 * Iyye's own work only with `IYYE2_MONITOR_BACKGROUND=1` (a new M4 trial period).
	 */
	monitor: { on: boolean; background: boolean };
	/**
	 * How far a turn has come, at the end of its tool results from the third call on (2026-12-27). People's turns
	 * by default; Iyye's own work only with `IYYE2_TOOL_PROGRESS_BACKGROUND=1` (a new M4 trial period).
	 */
	toolProgress: { on: boolean; background: boolean };
	/** No background step starts this soon after chat activity, and steps are spaced this far apart. */
	backgroundQuietS: number;
	backgroundGapS: number;
	/** Adenosine (plan 0.007 S2): time drain per awake hour, the background reserve, the wind-down level, a tired nap's minimum. */
	adenosine: { perHour: number; reserve: number; windDown: number; minRestMin: number };
	/** Plan 0.007 S4: Iyye's own repository, an optional repository to observe, the daily cap on finding messages. */
	workspaceDir: string;
	projectRepo: string | null;
	findingsPerDay: number;
	/** Plan 0.007 S5: how often the opportunity sweep runs. */
	sweepS: number;
	/** Plan 0.006 C1: the commitment clock, lateness notes and limits. Times are in the system's timezone. */
	commitments: { tickMs: number; lateH: number; maxLateD: number; contactMax: number; contactPlansMax: number };
	/** Plan 0.010 M0/M0b: the extended self model and the motivations (shadow). */
	self: {
		geolocation: boolean;
		motivationSweepS: number;
		motivationThreshold: number;
		motivationSustain: number;
		/** Plan 0.010 M3: plans Iyye proposes a day, follow-ups it starts a day, and the hours it may start one. */
		proposalsDaily: number;
		socialDailyMax: number;
		socialHours: [number, number];
		/** Plan 0.010 M4: initiative's daily device-time budget in minutes (owner decision 7), split by §7's shares. */
		initiativeBudgetMin: number;
		/** Plan 0.018 W1: how often load, memory and its users are probed (asleep too). */
		vitalsS: number;
		/**
		 * Plan 0.018 W2 (owner decision 2): `off`, `passive` (the kernel's neighbour table) or `active` (also an
		 * echo request to each address of the local subnet, at most `lanSweepsDaily` times a day).
		 */
		lan: "off" | "passive" | "active";
		lanSweepsDaily: number;
		/**
		 * Plan 0.018 W3: whether the reasons from what is normal (forecasts, nights outside their window, a run
		 * that was killed, a pattern the owner called a problem) only go into the journal, or also count and act.
		 * The question about a regularity is asked either way.
		 */
		signals: "journal" | "act";
		/** Plan 0.018 W6: routines approved at a time. */
		routinesMax: number;
		/**
		 * Plan 0.018 W7: maintenance inside the state directory. `report` measures what each action would remove
		 * and removes nothing unless the owner runs it; `allowed` also lets Iyye run the actions the owner allowed
		 * (`/maintain allow`) at the end of a night; `off` measures nothing.
		 */
		maintain: "off" | "report" | "allowed";
		/** Iyye's own logs are leftovers after this many days; spike, sandbox and model-cache leftovers after `maintainLeftoverDays`. */
		maintainLogDays: number;
		maintainLeftoverDays: number;
	};
	/**
	 * The fact ledger (plan 0.011): extraction during the day, the nightly merge into beliefs (and structured
	 * facts in long-term memory), the largest log-odds change one night may make to a belief, and the belief
	 * below which a fact is not offered in turns.
	 */
	facts: { extract: boolean; merge: boolean; maxStep: number; minP: number; turns: "hindsight" | "ledger" };
	/** Messages Iyye sends to people per day (plan 0.008): in all, per trusted contact, on Iyye's own. */
	send: { dailyMax: number; contactDailyMax: number; iyyeDailyMax: number };
	/**
	 * Email (plan 0.014): `email_send` for the owner and trusted contacts while `<state>/email/` holds Iyye's own
	 * mailbox (`IYYE2_EMAIL=0` turns it off); mails per day in all and per trusted contact.
	 */
	email: {
		on: boolean;
		dailyMax: number;
		contactDailyMax: number;
		/**
		 * Receiving (plan 0.015; `IYYE2_EMAIL_INBOUND=0` turns it off): mails a day admitted from untrusted
		 * senders in all, from one untrusted sender, and from one trusted sender.
		 */
		inbound: boolean;
		untrustedDailyMax: number;
		senderDailyMax: number;
		trustedSenderDailyMax: number;
	};
	defaultModel: string;
	/** Seconds between router health checks. */
	healthIntervalS: number;
	telegramBotToken: string | null;
	/**
	 * Looking at images people send (2026-10-09): the model with a projector (IYYE2_VISION_MODEL, default
	 * gemma-4-26B; "0" turns it off) and looks per conversation a day (IYYE2_VISION_DAILY_MAX).
	 */
	vision: { model: string | null; dailyMax: number };
	/** PDFs in `web_fetch` (plan 0.004 §12): for people; in Iyye's own work only with `background`. Scanned pages read a day per conversation. */
	pdf: { on: boolean; background: boolean; scanDailyMax: number };
	telegramAllowedUserIds: Set<number>;
	memory: {
		enabled: boolean;
		/** `iyye_2/memory`: the Hindsight venv and the PostgreSQL install. */
		installDir: string;
		hindsightPort: number;
		dbPort: number;
		passthroughPort: number;
		/** The model Hindsight's extraction and consolidation run on until `/use <model> memory` changes it. */
		defaultModel: string;
		/** Local rest window, e.g. "02:00-06:00": the night moves STM into LTM (plan 0.002 §3.4). */
		sleepWindow: RestWindow;
		/** The memory model's reasoning during night extraction. */
		thinking: boolean;
		embeddingsModel: string;
		rerankerModel: string;
		textSearchLanguage: string;
	};
	/** The web toolkit (plan 0.004): read-only, for everyone, self-contained. */
	web: {
		enabled: boolean;
		/** Successful web calls per local day: the owner's scope, each contact's. */
		dailyCalls: { owner: number; contact: number; iyye: number };
		/** `iyye_2/web`: `searxng/` (the pinned source tree) and `.venv/`. */
		searxngDir: string;
		searxngPort: number;
		/** Engines that worked from this machine (plan 0.004 T0). */
		searxngEngines: string[];
		wikipediaLangs: string[];
	};
	/** Local typed decisions (plan 0.003): the Kev server. */
	decisions: {
		enabled: boolean;
		/** `iyye_2/kev`: the Kev checkout with its `.venv`. */
		installDir: string;
		/**
		 * The Python that runs `kev.serve` (IYYE2_DECISIONS_PYTHON); null: `<installDir>/.venv/bin/python`. On the
		 * Spark, the CUDA build in `iyye_2/kev-cuda/.venv` (2026-10-10): the clone's own lock pins CPU torch there.
		 */
		python: string | null;
		port: number;
		/** Hub id pinned to a revision (`repo@sha`); provisioned once by `scripts/provision-decisions.ts`. */
		model: string;
		/** Per call; past it the call is journaled as an error (shadow calls are never retried). */
		timeoutMs: number;
		/** Toolkit selection (plan 0.004 §3.4): `act` chooses toolkits before each turn; `shadow` only compares after it. */
		toolkitSelection: "act" | "shadow";
		/** Plan 0.017 N1: how many decision questions `/decisions queue` offers the owner a day (IYYE2_LABELS_DAILY). */
		labelsDaily: number;
		/** Plan 0.017 N2: how often a sealed test set may be looked at before it is retired (IYYE2_TEST_LOOKS). */
		testLooks: number;
		/** IYYE2_ANCHORS_PER_CLASS: decisions of each class a question keeps out of training for good (plan 0.017 N4); 0 adds none. */
		anchorsPerClass: number;
		/**
		 * Plan 0.017 N3: the offline training session (`scripts/decisions-train.ts`, run while the host is stopped).
		 * `policy` off (IYYE2_DECISION_TRAINING): the session does nothing.
		 */
		training: {
			policy: "off" | "on";
			/** Owner labels that must have arrived since the last candidate (IYYE2_TRAIN_MIN_NEW_LABELS). */
			minNewLabels: number;
			/** Labels of each class a question needs in training to be trained on (IYYE2_TRAIN_MIN_PER_CLASS). */
			minPerClass: number;
			/** The trainer's wall-time budget in minutes (IYYE2_TRAIN_MAX_MIN). */
			maxMinutes: number;
			/** Memory that must be available before training starts, in GB (IYYE2_TRAIN_MIN_FREE_GB): N0's 54 GB peak plus a margin. */
			minFreeGb: number;
			/** Passes over the mix of own and replay records (IYYE2_TRAIN_EPOCHS). */
			epochs: number;
			/** Records of Kev's own suite mixed in per own example (IYYE2_TRAIN_REPLAY; 0: no replay). */
			replayPerExample: number;
			/**
			 * The longest state trained on, in tokens (IYYE2_TRAIN_MAX_STATE; 0: Kev's own 384). Kev's trainer silently
			 * leaves out longer records; on 2026-11-15 the longest labelled state was 1,195 tokens (a reply review),
			 * and 26 of 169 labelled examples were over 384.
			 */
			maxState: number;
		};
	};
}

export class ConfigError extends Error {}

function oneOf<T extends string>(env: NodeJS.ProcessEnv, name: string, values: readonly T[], fallback: T): T {
	const v = env[name];
	if (v === undefined || v === "") return fallback;
	if (!(values as readonly string[]).includes(v)) throw new ConfigError(`${name} must be one of ${values.join(", ")}`);
	return v as T;
}

function list(spec: string, item: RegExp, name: string): string[] {
	const items = spec
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const bad = items.find((s) => !item.test(s));
	if (items.length === 0 || bad !== undefined)
		throw new ConfigError(`${name}: invalid item ${JSON.stringify(bad ?? spec)}`);
	return items;
}

function dailyCalls(spec: string): { owner: number; contact: number; iyye: number } {
	const m = /^\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*(\d+)\s*)?$/.exec(spec);
	if (!m)
		throw new ConfigError(
			`IYYE2_WEB_DAILY_CALLS must look like 200,50 or 200,50,20 (owner,contact[,Iyye's own work]), got ${JSON.stringify(spec)}`,
		);
	return { owner: Number(m[1]), contact: Number(m[2]), iyye: Number(m[3] ?? 20) };
}

function window(spec: string): RestWindow {
	try {
		return parseWindow(spec);
	} catch (err) {
		throw new ConfigError(`IYYE2_SLEEP_WINDOW: ${(err as Error).message}`);
	}
}

export function expandHome(p: string): string {
	return p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p;
}

function absPath(p: string, base: string): string {
	const e = expandHome(p);
	return isAbsolute(e) ? e : resolve(base, e);
}

/** A number in [0, 1]. */
function fraction(env: NodeJS.ProcessEnv, name: string, dflt: number): number {
	const raw = env[name];
	if (raw === undefined || raw === "") return dflt;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 0 || n > 1) {
		throw new ConfigError(`${name} must be a number in [0, 1], got ${JSON.stringify(raw)}`);
	}
	return n;
}

/** Plan 0.011 F5: `ledger` retires Hindsight's own turn extraction; it needs the ledger's extraction and merge. */
function factsTurns(env: NodeJS.ProcessEnv): "hindsight" | "ledger" {
	const v = oneOf(env, "IYYE2_FACTS_TURNS", ["hindsight", "ledger"], "hindsight");
	if (v === "ledger" && (env.IYYE2_FACTS_EXTRACT === "0" || env.IYYE2_FACTS_MERGE === "0"))
		throw new ConfigError("IYYE2_FACTS_TURNS=ledger needs IYYE2_FACTS_EXTRACT and IYYE2_FACTS_MERGE on");
	return v;
}

/** A positive finite number. */
function positive(env: NodeJS.ProcessEnv, name: string, dflt: number): number {
	const raw = env[name];
	if (raw === undefined || raw === "") return dflt;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0)
		throw new ConfigError(`${name} must be a positive number, got ${JSON.stringify(raw)}`);
	return n;
}

/** "9-21": local hours [from, to) in which Iyye may start a conversation. */
function hours(v: string): [number, number] {
	const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(v);
	const from = Number(m?.[1]);
	const to = Number(m?.[2]);
	if (!m || from >= to || to > 24)
		throw new Error(`IYYE2_SOCIAL_HOURS must look like "9-21", got ${JSON.stringify(v)}`);
	return [from, to];
}

function int(env: NodeJS.ProcessEnv, name: string, dflt: number, min: number, max: number): number {
	const raw = env[name];
	if (raw === undefined || raw === "") return dflt;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < min || n > max) {
		throw new ConfigError(`${name} must be an integer in [${min}, ${max}], got ${JSON.stringify(raw)}`);
	}
	return n;
}

/** Read configuration from the environment (plan §6). Throws ConfigError on invalid values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const cwd = process.cwd();
	// The existing bot: 1.x is retired, so 2.0 is its only poller (HLD §16).
	const telegramBotToken = env.TELEGRAM_BOT_TOKEN || null;
	const allowed = new Set<number>();
	// The 1.x allowlist (chat ids, equal to user ids in private chats) is honoured when the 2.0 one is unset.
	for (const part of (env.IYYE2_TELEGRAM_ALLOWED_USER_IDS || env.TELEGRAM_ALLOWED_CHAT_IDS || "").split(",")) {
		const s = part.trim();
		if (!s) continue;
		const n = Number(s);
		if (!Number.isSafeInteger(n)) throw new ConfigError(`invalid Telegram user id ${JSON.stringify(s)}`);
		allowed.add(n);
	}
	const webPort = int(env, "IYYE2_WEB_PORT", 5100, 1, 65535);
	const routerPort = int(env, "IYYE2_ROUTER_PORT", 8180, 1, 65535);
	if (webPort === routerPort) throw new ConfigError("IYYE2_WEB_PORT and IYYE2_ROUTER_PORT must differ");
	// Owner decision 2026-10-09: the web chat may listen on the LAN. Plain HTTP: the session cookie crosses the LAN.
	const webListen = env.IYYE2_WEB_LISTEN?.trim() || "127.0.0.1";
	if (!isIP(webListen))
		throw new ConfigError(`IYYE2_WEB_LISTEN must be an IP address (e.g. 0.0.0.0), got ${JSON.stringify(webListen)}`);
	return {
		stateDir: absPath(env.IYYE2_STATE_DIR || "~/.iyye2", cwd),
		webPort,
		webListen,
		llamaServer: absPath(env.IYYE2_LLAMA_SERVER || "~/Downloads/llama.cpp/build_27/bin/llama-server", cwd),
		llamaServerArgsPrefix: [],
		llamaLoadMode: loadMode(env.IYYE2_LLAMA_LOAD_MODE),
		remote: {
			model: remoteModel(() => parseRemoteModel(env.IYYE2_REMOTE_MODEL)),
			proxyPort: int(env, "IYYE2_REMOTE_PROXY_PORT", 8183, 1, 65535),
			thinkingDailyMax: int(env, "IYYE2_THINKING_DAILY_MAX", 20, 0, 1000),
			thinkingModel: remoteModel(() => parseThinkingModel(env.IYYE2_THINKING_MODEL)),
			thinkingProxyPort: int(env, "IYYE2_THINKING_PROXY_PORT", 8189, 1, 65535),
			thinkingMaxTokens: env.IYYE2_THINKING_MAX_TOKENS
				? int(env, "IYYE2_THINKING_MAX_TOKENS", 0, 1024, 1_000_000)
				: null,
			thinkingLocal: env.IYYE2_THINKING_LOCAL && env.IYYE2_THINKING_LOCAL !== "0" ? env.IYYE2_THINKING_LOCAL : null,
			thinkingLocalMaxTokens: int(env, "IYYE2_THINKING_LOCAL_MAX_TOKENS", 32_768, 1024, 1_000_000),
		},
		routerPort,
		modelsRegistry: absPath(env.IYYE2_MODELS_REGISTRY || resolve(PROJECT_ROOT, "config/models.json"), cwd),
		identityFile: absPath(env.IYYE2_IDENTITY || resolve(PROJECT_ROOT, "config/identity.md"), cwd),
		modelsMax: int(env, "IYYE2_MODELS_MAX", 2, 1, 16),
		backgroundModel: env.IYYE2_BACKGROUND_MODEL || "gemma-4-E4B",
		monitor: { on: env.IYYE2_MONITOR !== "0", background: env.IYYE2_MONITOR_BACKGROUND === "1" },
		toolProgress: {
			on: env.IYYE2_TOOL_PROGRESS !== "0",
			background: env.IYYE2_TOOL_PROGRESS_BACKGROUND === "1",
		},
		sandbox: {
			on: env.IYYE2_SANDBOX !== "0",
			background: env.IYYE2_SANDBOX_BACKGROUND === "1",
			timeoutS: int(env, "IYYE2_SANDBOX_TIMEOUT_S", 60, 1, 3600),
			memoryMb: int(env, "IYYE2_SANDBOX_MEMORY_MB", 1024, 64, 65_536),
		},
		voice: {
			model: env.IYYE2_VOICE_MODEL || "qwen35-4b-tak",
			shadow: env.IYYE2_VOICE_SHADOW !== "0",
			// CH4: how long a reply waits for its rephrasing before the original goes out (the answer is never lost).
			deadlineS: int(env, "IYYE2_VOICE_DEADLINE_S", 15, 1, 600),
		},
		backgroundQuietS: int(env, "IYYE2_BACKGROUND_QUIET_S", 180, 0, 86_400),
		backgroundGapS: int(env, "IYYE2_BACKGROUND_GAP_S", 30, 0, 86_400),
		workspaceDir: absPath(
			env.IYYE2_WORKSPACE || resolve(absPath(env.IYYE2_STATE_DIR || "~/.iyye2", cwd), "workspace"),
			cwd,
		),
		// Iyye's own source, by default the iyye_2 repository it runs from (2026-10-08: the owner's turns read it).
		projectRepo:
			env.IYYE2_PROJECT_REPO === "0" ? null : absPath(env.IYYE2_PROJECT_REPO || resolve(PROJECT_ROOT), cwd),
		findingsPerDay: int(env, "IYYE2_FINDINGS_PER_DAY", 5, 0, 100),
		sweepS: int(env, "IYYE2_SWEEP_S", 1800, 10, 86_400),
		commitments: {
			tickMs: int(env, "IYYE2_COMMITMENT_TICK_MS", 15_000, 1000, 3_600_000),
			lateH: int(env, "IYYE2_REMINDER_LATE_H", 6, 1, 168),
			maxLateD: int(env, "IYYE2_REMINDER_MAX_LATE_D", 7, 1, 365),
			contactMax: int(env, "IYYE2_CONTACT_REMINDERS_MAX", 20, 0, 1000),
			contactPlansMax: int(env, "IYYE2_CONTACT_PLANS_MAX", 5, 0, 100),
		},
		self: {
			geolocation: env.IYYE2_GEOLOCATION !== "0",
			motivationSweepS: int(env, "IYYE2_MOTIVATION_SWEEP_S", 600, 10, 86_400),
			motivationThreshold: Number(env.IYYE2_MOTIVATION_THRESHOLD ?? 0.55),
			motivationSustain: int(env, "IYYE2_MOTIVATION_SUSTAIN", 3, 1, 1000),
			proposalsDaily: int(env, "IYYE2_PROPOSALS_DAILY", 2, 0, 20),
			socialDailyMax: int(env, "IYYE2_SOCIAL_DAILY_MAX", 3, 0, 50),
			socialHours: hours(env.IYYE2_SOCIAL_HOURS ?? "9-21"),
			initiativeBudgetMin: int(env, "IYYE2_INITIATIVE_BUDGET_MIN", 120, 0, 1440),
			vitalsS: int(env, "IYYE2_SELF_VITALS_S", 600, 30, 86_400),
			lan: oneOf(env, "IYYE2_SELF_LAN", ["off", "passive", "active"] as const, "active"),
			lanSweepsDaily: int(env, "IYYE2_SELF_LAN_SWEEPS_DAILY", 3, 0, 24),
			signals: oneOf(env, "IYYE2_SELF_SIGNALS", ["journal", "act"] as const, "journal"),
			routinesMax: int(env, "IYYE2_ROUTINES_MAX", 3, 0, 20),
			maintain: oneOf(env, "IYYE2_MAINTAIN", ["off", "report", "allowed"] as const, "report"),
			maintainLogDays: int(env, "IYYE2_MAINTAIN_LOG_DAYS", 14, 1, 3650),
			maintainLeftoverDays: int(env, "IYYE2_MAINTAIN_LEFTOVER_DAYS", 30, 1, 3650),
		},
		facts: {
			extract: env.IYYE2_FACTS_EXTRACT !== "0",
			merge: env.IYYE2_FACTS_MERGE !== "0",
			maxStep: positive(env, "IYYE2_FACTS_MAX_STEP", 2),
			minP: fraction(env, "IYYE2_FACTS_MIN_P", 0.3),
			turns: factsTurns(env),
		},
		send: {
			dailyMax: int(env, "IYYE2_SEND_DAILY_MAX", 20, 0, 1000),
			contactDailyMax: int(env, "IYYE2_SEND_CONTACT_DAILY_MAX", 10, 0, 1000),
			iyyeDailyMax: int(env, "IYYE2_SEND_IYYE_DAILY_MAX", 5, 0, 1000),
		},
		email: {
			on: env.IYYE2_EMAIL !== "0",
			dailyMax: int(env, "IYYE2_EMAIL_DAILY_MAX", 20, 0, 1000),
			contactDailyMax: int(env, "IYYE2_EMAIL_CONTACT_DAILY_MAX", 5, 0, 1000),
			inbound: env.IYYE2_EMAIL !== "0" && env.IYYE2_EMAIL_INBOUND !== "0",
			untrustedDailyMax: int(env, "IYYE2_EMAIL_UNTRUSTED_DAILY_MAX", 20, 0, 10_000),
			senderDailyMax: int(env, "IYYE2_EMAIL_SENDER_DAILY_MAX", 5, 0, 10_000),
			trustedSenderDailyMax: int(env, "IYYE2_EMAIL_TRUSTED_SENDER_DAILY_MAX", 50, 0, 10_000),
		},
		adenosine: {
			perHour: fraction(env, "IYYE2_ADENOSINE_PER_HOUR", 0.02),
			reserve: fraction(env, "IYYE2_ADENOSINE_RESERVE", 0.35),
			windDown: fraction(env, "IYYE2_ADENOSINE_WIND_DOWN", 0.15),
			minRestMin: int(env, "IYYE2_TIRED_MIN_REST_MIN", 60, 0, 1440),
		},
		defaultModel: env.IYYE2_DEFAULT_MODEL || "gemma-4-26B",
		healthIntervalS: int(env, "IYYE2_HEALTH_INTERVAL_S", 30, 1, 3600),
		telegramBotToken,
		vision: {
			model: env.IYYE2_VISION_MODEL === "0" ? null : env.IYYE2_VISION_MODEL || "gemma-4-26B",
			dailyMax: int(env, "IYYE2_VISION_DAILY_MAX", 30, 0, 1000),
		},
		pdf: {
			on: env.IYYE2_PDF !== "0",
			background: env.IYYE2_PDF_BACKGROUND === "1",
			scanDailyMax: int(env, "IYYE2_PDF_SCAN_DAILY_MAX", 30, 0, 1000),
		},
		telegramAllowedUserIds: allowed,
		memory: {
			enabled: env.IYYE2_MEMORY_ENABLED !== "0",
			installDir: absPath(env.IYYE2_MEMORY_DIR || resolve(PROJECT_ROOT, "memory"), cwd),
			hindsightPort: int(env, "IYYE2_MEMORY_PORT", 8186, 1, 65535),
			dbPort: int(env, "IYYE2_MEMORY_DB_PORT", 8185, 1, 65535),
			passthroughPort: int(env, "IYYE2_MEMORY_PASSTHROUGH_PORT", 8187, 1, 65535),
			defaultModel: env.IYYE2_MEMORY_MODEL || "gemma-4-E4B",
			sleepWindow: window(env.IYYE2_SLEEP_WINDOW || "02:00-06:00"),
			thinking: env.IYYE2_MEMORY_THINKING !== "0",
			embeddingsModel: env.IYYE2_MEMORY_EMBEDDINGS_MODEL || "BAAI/bge-small-en-v1.5",
			rerankerModel: env.IYYE2_MEMORY_RERANKER_MODEL || "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1",
			textSearchLanguage: env.IYYE2_MEMORY_TEXT_LANGUAGE || "english",
		},
		web: {
			enabled: env.IYYE2_WEB_ENABLED !== "0",
			dailyCalls: dailyCalls(env.IYYE2_WEB_DAILY_CALLS || "200,50"),
			searxngDir: absPath(env.IYYE2_SEARXNG_DIR || resolve(PROJECT_ROOT, "web"), cwd),
			searxngPort: int(env, "IYYE2_SEARXNG_PORT", 8184, 1, 65535),
			searxngEngines: list(
				env.IYYE2_SEARXNG_ENGINES || "yandex,yahoo,yep,fireball,bing",
				/^[a-z0-9 _.-]+$/i,
				"IYYE2_SEARXNG_ENGINES",
			),
			wikipediaLangs: list(env.IYYE2_WIKIPEDIA_LANGS || "en,ru", /^[a-z]{2,3}(-[a-z]+)?$/, "IYYE2_WIKIPEDIA_LANGS"),
		},
		decisions: {
			enabled: env.IYYE2_DECISIONS_ENABLED !== "0",
			installDir: absPath(env.IYYE2_DECISIONS_DIR || resolve(PROJECT_ROOT, "kev"), cwd),
			python: env.IYYE2_DECISIONS_PYTHON ? absPath(env.IYYE2_DECISIONS_PYTHON, cwd) : null,
			port: int(env, "IYYE2_DECISIONS_PORT", 8188, 1, 65535),
			model: env.IYYE2_DECISIONS_MODEL || "jaredpalmer/kev-4b@6cfce5c2fa4b4bd64026336ab649c5ca78857d52",
			timeoutMs: int(env, "IYYE2_DECISIONS_TIMEOUT_MS", 5000, 100, 600_000),
			toolkitSelection: oneOf(env, "IYYE2_TOOLKIT_SELECTION", ["act", "shadow"], "act"),
			labelsDaily: int(env, "IYYE2_LABELS_DAILY", 15, 0, 200),
			testLooks: int(env, "IYYE2_TEST_LOOKS", 5, 1, 100),
			anchorsPerClass: int(env, "IYYE2_ANCHORS_PER_CLASS", 5, 0, 20),
			training: {
				policy: oneOf(env, "IYYE2_DECISION_TRAINING", ["off", "on"] as const, "off"),
				minNewLabels: int(env, "IYYE2_TRAIN_MIN_NEW_LABELS", 30, 0, 100_000),
				minPerClass: int(env, "IYYE2_TRAIN_MIN_PER_CLASS", 20, 1, 100_000),
				maxMinutes: int(env, "IYYE2_TRAIN_MAX_MIN", 30, 1, 600),
				minFreeGb: int(env, "IYYE2_TRAIN_MIN_FREE_GB", 64, 1, 4096),
				epochs: int(env, "IYYE2_TRAIN_EPOCHS", 3, 1, 100),
				replayPerExample: int(env, "IYYE2_TRAIN_REPLAY", 2, 0, 100),
				maxState: int(env, "IYYE2_TRAIN_MAX_STATE", 2048, 0, 8192),
			},
		},
	};
}

/**
 * llama.cpp's model loading mode. On Linux (the DGX Spark, owner 2026-10-09) "none": CPU and GPU share one
 * memory, and the default mmap would hold a second copy of the weights. On macOS, llama.cpp's own default.
 */
function loadMode(v: string | undefined): string | null {
	const m = v?.trim() || (process.platform === "linux" ? "none" : "");
	if (!m) return null;
	if (!["auto", "none", "mmap", "mlock"].includes(m))
		throw new ConfigError(`IYYE2_LLAMA_LOAD_MODE must be auto, none, mmap or mlock, got ${JSON.stringify(m)}`);
	return m;
}

function remoteModel(parse: () => RemoteModelConfig | null): RemoteModelConfig | null {
	try {
		return parse();
	} catch (err) {
		if (err instanceof RemoteConfigError) throw new ConfigError(err.message);
		throw err;
	}
}
