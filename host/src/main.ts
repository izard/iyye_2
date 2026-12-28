// Copyright 2026 Alexander Komarov
// SPDX-License-Identifier: Apache-2.0

/**
 * Iyye 2.0 resident host entry point.
 *
 *   node src/main.ts
 *
 * 0.001 so far: configuration, control-state database, local model router
 * and model manager, the locked-down Pi integration with read-only tools
 * (current time; system status for the owner), the owner's authenticated
 * web chat with the scheduler and outbox that answer it, and a development
 * console on the host's terminal.
 */

import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { EmailPoller } from "./channels/email/poller.ts";
import { EMAIL_REPLY_MAX_TOKENS, EmailResponder } from "./channels/email/responder.ts";
import { EmailSender } from "./channels/email/sender.ts";
import { emailDir, emailSettingsProblem, loadEmailSettings, loadInboundSettings } from "./channels/email/settings.ts";
import { TelegramFiles } from "./channels/telegram/files.ts";
import { MAX_IMAGE_BYTES, TelegramPoller } from "./channels/telegram/poller.ts";
import { TelegramSender } from "./channels/telegram/sender.ts";
import { WebChatAdapter } from "./channels/web/adapter.ts";
import { ensureOwnerToken, WebSessions } from "./channels/web/auth.ts";
import { WebServer } from "./channels/web/server.ts";
import { Character, controlsOf, definitionsOf, type Revision } from "./character/character.ts";
import { moodAt, moodReport, recordMood } from "./character/mood.ts";
import { controlsDigest } from "./character/policy.ts";
import { bindTurnProfile, liveControlsDigest } from "./character/profile.ts";
import { ConfigError, loadConfig, PROJECT_ROOT } from "./config.ts";
import { candidateReport, compareReport, reviewCandidate } from "./decisions/candidates.ts";
import { DecisionClient } from "./decisions/client.ts";
import { configuredPolicy, describeDataset, planDataset } from "./decisions/dataset.ts";
import { FactRelation } from "./decisions/fact-relation.ts";
import { InitiativeShadow } from "./decisions/initiative.ts";
import { forgottenNames, labelDecision, QUEUE_ROLES, queueReport } from "./decisions/labels.ts";
import { MemorySalience } from "./decisions/memory-salience.ts";
import { ObservationImportance } from "./decisions/observation-importance.ts";
import { ReplyDepthShadow } from "./decisions/reply-depth.ts";
import { ReplyReviewShadow } from "./decisions/reply-review.ts";
import { decisionsReport, roleReport } from "./decisions/report.ts";
import { DecisionService } from "./decisions/service.ts";
import { MIN_FIT_LABELS } from "./decisions/temperature.ts";
import { ThinkingNeedShadow } from "./decisions/thinking-need.ts";
import { ToolkitSelectionShadow, ToolkitSelector } from "./decisions/toolkit-selection.ts";
import { learningReport } from "./decisions/training.ts";
import { auditUntracedCitations, ensureBeliefTimelines } from "./facts/beliefs.ts";
import { FactsCommand } from "./facts/commands.ts";
import { extractionComplete, FactExtractor, routerComplete } from "./facts/extractor.ts";
import { FactNight } from "./facts/night.ts";
import { createLocalModelRuntime, outputCap, thinkingLevelFor } from "./integration/pi/runtime.ts";
import { PiConversations } from "./integration/pi/sessions.ts";
import { Adenosine } from "./kernel/adenosine.ts";
import { admitEmail } from "./kernel/admission.ts";
import { BackgroundWorker } from "./kernel/background.ts";
import { type CommandExtras, handleOwnerCommand, isCommand } from "./kernel/commands.ts";
import { CommitmentClock } from "./kernel/commitments.ts";
import { composeDaySummary } from "./kernel/day-summary.ts";
import { DeviceSlot } from "./kernel/device.ts";
import { focusReport } from "./kernel/focus.ts";
import { openPlansNote, PlanRunner } from "./kernel/plans.ts";
import { recover } from "./kernel/recovery.ts";
import { ReminderCommands } from "./kernel/reminder-commands.ts";
import { Rhythm, windowStartFor } from "./kernel/rhythm.ts";
import { RoutineRunner, routineNote } from "./kernel/routines.ts";
import { Scheduler } from "./kernel/scheduler.ts";
import { wakeMessage, wakeProblems } from "./kernel/wake-check.ts";
import { consoleLogger, type Logger } from "./log.ts";
import { MemoryControl } from "./memory/control.ts";
import { MemoryGate } from "./memory/gate.ts";
import { MemoryGateway, ownerOwnRecall } from "./memory/gateway.ts";
import { HindsightClient } from "./memory/hindsight.ts";
import { NightWork } from "./memory/night.ts";
import { MemoryPassthrough } from "./memory/passthrough.ts";
import { SPEAKER_PERSON } from "./memory/provenance.ts";
import { memoryReport } from "./memory/report.ts";
import { MemoryService } from "./memory/service.ts";
import { RouterClient } from "./models/client.ts";
import { completeOnce } from "./models/complete.ts";
import { ModelManager } from "./models/manager.ts";
import { systemMemoryProbe } from "./models/memory.ts";
import { loadRegistry, RegistryError } from "./models/registry.ts";
import { addRemoteModel, RemoteConfigError, RemoteModels, secretFile } from "./models/remote.ts";
import { RouterProcess } from "./models/router.ts";
import { thinkCommand } from "./models/thinking-depth.ts";
import { MotivationActor, motivationNamed } from "./motivation/actor.ts";
import { InitiativeLedger, SHARES } from "./motivation/budget.ts";
import { makeComposer } from "./motivation/compose.ts";
import { recurringRequests } from "./motivation/detectors.ts";
import {
	behaviourFingerprint,
	ensureTrial,
	markUseful,
	motivationReport,
	traceOpportunity,
} from "./motivation/report.ts";
import { recordServices } from "./motivation/services.ts";
import { MotivationTracker } from "./motivation/tracker.ts";
import { gitDomain, machineDomain } from "./observe/domains.ts";
import { Investigations } from "./observe/investigations.ts";
import { Observer } from "./observe/observer.ts";
import { ensureWorkspace } from "./observe/workspace.ts";
import { type ChannelAdapter, Outbox } from "./outbox/outbox.ts";
import { inUsualHours, usualHoursFor } from "./people/card.ts";
import { newContactKey, newContactNoticeToday, People, personNoteFor } from "./people/people.ts";
import { guardClientRequests } from "./process/client-requests.ts";
import { acquireHostLock, HOST, releaseHostLock } from "./process/host-lock.ts";
import { runShutdown } from "./process/shutdown.ts";
import { missingPackages } from "./sandbox/provision.ts";
import { Sandbox } from "./sandbox/sandbox.ts";
import { SelfExpectations } from "./self/expectations.ts";
import { Maintenance } from "./self/maintain.ts";
import { SelfModel, selfNoteFor, WINDOWS_MS } from "./self/model.ts";
import { type Need, privateAddressOf, SelfSurroundings } from "./self/surroundings.ts";
import { SelfUpkeep } from "./self/upkeep.ts";
import { recentReminderNote, remindersChip, remindersToday } from "./state/commitments.ts";
import { getContact } from "./state/contacts.ts";
import { type Db, openDb } from "./state/db.ts";
import { emailInboxReport, spoofNoticesToday } from "./state/email-inbox.ts";
import type { EventRow } from "./state/events.ts";
import { getJob } from "./state/jobs.ts";
import { getKv } from "./state/kv.ts";
import { getThinkingDepth, seedSelectedModel } from "./state/models.ts";
import { recentSentNote, sentReport } from "./state/sent.ts";
import { recordIyyeEntry } from "./state/stm.ts";
import { appendFeed } from "./state/web.ts";
import { errorText } from "./text.ts";
import { PLAN_STEP_SCOPE, ToolBroker, type Toolkit } from "./tools/broker.ts";
import { emailToolkit } from "./tools/email.ts";
import { historyToolkit } from "./tools/history.ts";
import { GuardedHttp } from "./tools/http.ts";
import { memorySearchTool } from "./tools/memory-search.ts";
import { iyyeMessenger, messagingToolkit } from "./tools/messaging.ts";
import { monitorToolkit } from "./tools/monitor.ts";
import { PdfReader, pageReader } from "./tools/pdf.ts";
import { plansToolkit } from "./tools/plans.ts";
import { currentTimeTool, systemStatusTool } from "./tools/probes.ts";
import { projectToolkit } from "./tools/project.ts";
import { remindersToolkit } from "./tools/reminders.ts";
import { toolsReport } from "./tools/report.ts";
import { sandboxToolkit } from "./tools/sandbox.ts";
import { selfToolkit } from "./tools/self.ts";
import { localThinking, thinkComplete, thinkingToolkit } from "./tools/thinking.ts";
import { visionToolkit } from "./tools/vision.ts";
import { WEB_TOOLKIT, type WebDeps, webFetchTool, webSearchTool } from "./tools/web.ts";
import { actingOn, VoiceActor } from "./voice/act.ts";
import { VoiceCommands } from "./voice/commands.ts";
import { routerVoice } from "./voice/prompt.ts";
import { VoiceShadow } from "./voice/shadow.ts";
import { SearxngService } from "./web/searxng.ts";

async function main(): Promise<number> {
	const log = consoleLogger();
	guardClientRequests(log);
	let config: ReturnType<typeof loadConfig>;
	let registry: ReturnType<typeof loadRegistry>;
	let identity: string;
	try {
		config = loadConfig();
		registry = loadRegistry(config.modelsRegistry);
		// Plan 0.012: a model another of the owner's machines serves, reached through the host's pass-through.
		if (config.remote.model)
			addRemoteModel(registry, config.remote.model, `http://127.0.0.1:${config.remote.proxyPort}`);
		identity = readFileSync(config.identityFile, "utf8");
	} catch (err) {
		if (err instanceof ConfigError || err instanceof RegistryError || err instanceof RemoteConfigError) {
			log.error(err.message);
			return 2;
		}
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			log.error(`cannot read ${(err as NodeJS.ErrnoException).path}`);
			return 2;
		}
		throw err;
	}
	mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
	const lock = acquireHostLock(config.stateDir);
	if (!lock.ok) {
		// A training session holds it too (plan 0.017 N3): never beside a host.
		log.error(
			lock.who === HOST
				? `another Iyye host (pid ${lock.pid}) is using ${config.stateDir}`
				: `${lock.who} (pid ${lock.pid}) holds ${config.stateDir}: wait for it to finish, or stop it (SIGTERM; its candidate is discarded), then start Iyye again`,
		);
		return 3;
	}

	const db = openDb(join(config.stateDir, "iyye.db"));
	// Plan 0.013 E1: belief date ranges, rebuilt once from the evidence (migration 033 dated it).
	const timelines = ensureBeliefTimelines(db, new Date().toISOString());
	if (timelines > 0) log.info("facts: belief date ranges built", { keys: timelines });
	// Plan 0.013 E3: citations stored before they were traced to a tool result count as uncited.
	const untraced = auditUntracedCitations(db, new Date().toISOString());
	if (untraced > 0) log.info("facts: untraced citations marked uncited", { facts: untraced });
	const remoteDir = config.remote.model ? join(config.stateDir, "remote", config.remote.model.endpoint) : null;
	const remote =
		config.remote.model && remoteDir
			? new RemoteModels({
					config: config.remote.model,
					registry,
					port: config.remote.proxyPort,
					cert: secretFile(join(remoteDir, "cert.pem")),
					key: secretFile(join(remoteDir, "api_key")),
					log,
				})
			: null;
	// The thinking tool's own model (2026-10-14): an OpenAI-compatible server, its own pass-through.
	const thinkingConfig = config.remote.thinkingModel;
	const thinkingRemote = thinkingConfig
		? new RemoteModels({
				config: thinkingConfig,
				registry,
				port: config.remote.thinkingProxyPort,
				cert: secretFile(join(config.stateDir, "remote", thinkingConfig.endpoint, "cert.pem")),
				key: secretFile(join(config.stateDir, "remote", thinkingConfig.endpoint, "api_key")),
				log,
			})
		: null;
	const router = new RouterProcess({
		command: config.llamaServer,
		argsPrefix: config.llamaServerArgsPrefix,
		port: config.routerPort,
		presetPath: join(config.stateDir, "models.ini"),
		stateDir: config.stateDir,
		startTimeoutMs: 30_000,
		stopGraceMs: 30_000,
		log,
	});
	const models = new ModelManager({
		db,
		registry,
		router,
		client: new RouterClient(router.url),
		memory: systemMemoryProbe,
		stateDir: config.stateDir,
		modelsMax: config.modelsMax,
		defaultModel: config.defaultModel,
		defaultMemoryModel: config.memory.defaultModel,
		defaultBackgroundModel: config.backgroundModel,
		loadMode: config.llamaLoadMode,
		remote,
		voiceByDay: () => actingOn(db),
		healthIntervalMs: config.healthIntervalS * 1000,
		log,
	});

	const memory = new MemoryService({
		installDir: config.memory.installDir,
		stateDir: join(config.stateDir, "memory"),
		hindsightPort: config.memory.hindsightPort,
		dbPort: config.memory.dbPort,
		passthroughPort: config.memory.passthroughPort,
		models: {
			embeddings: config.memory.embeddingsModel,
			reranker: config.memory.rerankerModel,
			textSearchLanguage: config.memory.textSearchLanguage,
			storedLanguage: "English",
		},
		enabled: config.memory.enabled,
		log,
	});
	// Day recall (plan 0.002 L3): STM in SQLite, LTM in Hindsight; neither uses the generative model.
	const ltm = config.memory.enabled
		? new HindsightClient({ baseUrl: memory.baseUrl, apiKey: () => memory.apiKey() })
		: null;
	const gateway = new MemoryGateway({
		db,
		ltm,
		ltmReady: () => memory.status.state === "up",
		log,
		minP: config.facts.minP,
	});

	// Iyye's own SearXNG (plan 0.004 T3): self-hosted search, no account, no key.
	const searxng = new SearxngService({
		installDir: config.web.searxngDir,
		stateDir: join(config.stateDir, "web"),
		port: config.web.searxngPort,
		engines: config.web.searxngEngines,
		enabled: config.web.enabled,
		log,
	});
	const webHttp = new GuardedHttp();
	// Toolkits in declaration order: the order the model sees, always (plan 0.004 §3.4).
	// Read-only toolkits are for everyone, owner and contacts (owner decision, plan 0.004 §8).
	// Plan 0.018 W4: Iyye's own records about its body. The self model's keepers are created below; they are
	// read only when a tool runs.
	const selfKit = selfToolkit({
		facet: async (facet) => {
			switch (facet) {
				case "memory":
					await upkeep.current();
					return upkeep.memoryReport({ compare: true });
				case "disk":
					return upkeep.diskReport();
				case "compute":
					await upkeep.current();
					return upkeep.computeReport();
				case "network":
					return surroundings.linkReport();
				case "runs":
					return upkeep.runsReport();
				case "normal":
					return expectations.report();
				case "models":
					return upkeep.modelsReport();
			}
		},
		diskUsage: () => upkeep.diskUsage(),
	});
	const machineToolkit: Toolkit = {
		name: "machine",
		description: "the state of the computer you run on",
		effect: "read",
		tools: [
			systemStatusTool({
				// The self model's own probes, fresh (plan 0.018 W1); `upkeep` is created below and read when the tool runs.
				vitals: () => upkeep.current(),
				memory: systemMemoryProbe,
				loadedModels: async () =>
					(await models.status()).models.filter((m) => m.status === "loaded").map((m) => m.name),
			}),
		],
	};
	// Plan 0.008: one instance, in the people's broker and the background one. `outbox` is created below;
	// it is read only when the tool runs.
	const messaging = messagingToolkit({
		db,
		outbox: { sendOwn: (req) => outbox.sendOwn(req), notifyOwner: (req) => outbox.notifyOwner(req) },
		maxPerDay: config.send.dailyMax,
		contactMaxPerDay: config.send.contactDailyMax,
		iyyeMaxPerDay: config.send.iyyeDailyMax,
	});
	// Iyye's own repositories (plan 0.007 S5): the workspace and its own source. One instance, in the owner's
	// turns and in background work; never a contact's (effect `private`).
	const projectKit = projectToolkit({
		workspace: config.workspaceDir,
		...(config.projectRepo ? { project: config.projectRepo } : {}),
	});
	const visionSpec = config.vision.model ? registry.models.find((m) => m.name === config.vision.model) : undefined;
	// PDFs in `web_fetch` (plan 0.004 §12): Poppler in the sandbox's root, with containers and folders of its own
	// (`IYYE2_SANDBOX=0` turns off the tool, not this). Missing: web_fetch refuses PDFs, as it always did.
	let pdf: WebDeps["pdf"] = null;
	if (config.web.enabled && config.pdf.on) {
		const lacks = missingPackages(config.stateDir).filter((p) => p.startsWith("poppler"));
		const box = new Sandbox({ stateDir: config.stateDir, log, name: "pdf", limits: { memoryMb: 1024 } });
		const why =
			process.platform === "linux" && lacks.length
				? `${lacks.join(" and ")} not in the sandbox (node scripts/provision-sandbox.ts)`
				: box.init();
		if (why) log.info("pdf: not available", { why });
		else {
			box.wipeAll();
			pdf = {
				tools: new PdfReader(box),
				scans:
					visionSpec && !visionSpec.remote
						? pageReader({
								model: visionSpec.name,
								hasProjector: () => visionSpec.mmproj?.available === true,
								models,
								url: router.url,
							})
						: null,
				scanDailyMax: config.pdf.scanDailyMax,
			};
		}
	}
	// For the people's broker and the background one (plan 0.010 M2): budgets by principal.
	const webToolkitWith = (pdfs: WebDeps["pdf"]): Toolkit | null =>
		config.web.enabled
			? {
					name: WEB_TOOLKIT,
					description: "the public web",
					effect: "read",
					tools: [
						webSearchTool({
							db,
							http: webHttp,
							budget: config.web.dailyCalls,
							searxng,
							wikipediaLangs: config.web.wikipediaLangs,
						}),
						webFetchTool({ db, http: webHttp, budget: config.web.dailyCalls, pdf: pdfs }),
					],
				}
			: null;
	const webToolkit = webToolkitWith(pdf);
	// Iyye's own work reads PDFs only when switched on (a new M4 trial period); its web_fetch is otherwise as before.
	const ownWebToolkit = webToolkitWith(config.pdf.background ? pdf : null);
	// Owner decision 2026-10-09: the owner's turns may ask the other machine's reasoning model one question
	// (effect `act`, owner-only). `remoteDevice` and `adenosine` are created below and read only when it runs.
	// IYYE2_THINKING_MODEL, when set, is the thinking tool's model instead; on the background model's machine it
	// shares that machine's device slot, elsewhere it has its own.
	// 2026-10-14: a hard question took 16384 tokens of reasoning (874 s) without reaching an answer.
	const THINKING_MODEL_MAX_TOKENS = 65_536;
	const remoteSpec = remote ? registry.models.find((m) => m.name === remote.name) : undefined;
	const thinkingEnergy = {
		deviceTime: (kind: "chat", ms: number, ref: string) => adenosine.deviceTime(kind, ms, ref),
	};
	// The thinking tool's local stand-in (owner decision 2026-12-04): a loaded model here with deep reasoning depths.
	const thinkingLocal = localThinking(
		config.remote.thinkingLocal,
		registry,
		models,
		router.url,
		config.remote.thinkingLocalMaxTokens,
		log,
	);
	const thinkingKit =
		config.remote.thinkingDailyMax <= 0
			? null
			: thinkingRemote
				? thinkingToolkit({
						local: thinkingLocal,
						db,
						model: thinkingRemote.name,
						machine: thinkingRemote.endpoint,
						models: { acquire: async (name) => thinkingRemote.acquire(name) },
						device: {
							acquire: (label) =>
								(remote?.endpoint === thinkingRemote.endpoint ? remoteDevice : thinkingDevice).acquire(label),
						},
						complete: thinkComplete(
							() => thinkingRemote.proxyUrl,
							config.remote.thinkingMaxTokens ?? THINKING_MODEL_MAX_TOKENS,
						),
						dailyMax: config.remote.thinkingDailyMax,
						away: () => thinkingRemote.away,
						energy: thinkingEnergy,
					})
				: remote && remoteSpec
					? thinkingToolkit({
							local: thinkingLocal,
							db,
							model: remote.name,
							machine: remote.endpoint,
							models,
							device: { acquire: (label) => remoteDevice.acquire(label) },
							complete: thinkComplete(
								() => remote.proxyUrl,
								config.remote.thinkingMaxTokens ?? outputCap(registry.defaults, remoteSpec),
							),
							dailyMax: config.remote.thinkingDailyMax,
							away: () => remote.away,
							energy: thinkingEnergy,
						})
					: thinkingLocal
						? thinkingToolkit({ db, local: thinkingLocal, dailyMax: config.remote.thinkingDailyMax })
						: null;
	// Images people send on Telegram (owner decision 2026-10-09): the owner and trusted contacts (effect `trusted`).
	const visionKit =
		visionSpec && !visionSpec.remote && config.vision.dailyMax > 0
			? visionToolkit({
					db,
					mediaDir: join(config.stateDir, "media"),
					model: visionSpec.name,
					hasProjector: () => visionSpec.mmproj?.available === true,
					models,
					url: router.url,
					telegram: config.telegramBotToken ? new TelegramFiles({ token: config.telegramBotToken }) : null,
					maxBytes: MAX_IMAGE_BYTES,
					dailyMax: config.vision.dailyMax,
				})
			: null;
	// The sandbox (owner decision 2026-10-12): rootless runc, no network, the owner's turns (and Iyye's own work
	// with IYYE2_SANDBOX_BACKGROUND=1). Unavailable, and said so, unless provisioned on Linux.
	const sandbox = config.sandbox.on
		? new Sandbox({
				stateDir: config.stateDir,
				log,
				limits: { timeoutS: config.sandbox.timeoutS, memoryMb: config.sandbox.memoryMb },
			})
		: null;
	const sandboxProblem = sandbox ? sandbox.init() : "off (IYYE2_SANDBOX=0)";
	if (sandboxProblem) log.info("sandbox: not available", { why: sandboxProblem });
	const sandboxKit = sandbox && !sandboxProblem ? sandboxToolkit(sandbox) : null;
	const monitorKit = config.monitor.on ? monitorToolkit() : null;
	// Email (plan 0.014): only while Iyye's own mailbox is configured (read again at each send).
	const mailDir = emailDir(config.stateDir);
	const emailProblem = config.email.on ? emailSettingsProblem(mailDir) : "off (IYYE2_EMAIL=0)";
	if (emailProblem) log.info("email: not available", { why: emailProblem });
	const emailKit = emailProblem
		? null
		: emailToolkit({
				db,
				outbox: { sendOwn: (req) => outbox.sendOwn(req), notifyOwner: (req) => outbox.notifyOwner(req) },
				maxPerDay: config.email.dailyMax,
				contactMaxPerDay: config.email.contactDailyMax,
			});
	const tools = new ToolBroker({
		db,
		log,
		toolkits: [
			{
				name: "core",
				description: "the time and your memory of earlier conversations",
				effect: "read",
				tools: [currentTimeTool(), memorySearchTool(gateway)],
			},
			machineToolkit,
			...(webToolkit ? [webToolkit] : []),
			// Last, so adding it left the earlier declarations (and the prompt cache) unchanged (plan 0.006 C1).
			remindersToolkit({
				db,
				contactMax: config.commitments.contactMax,
				restWindow: config.memory.sleepWindow,
			}),
			// After reminders, for the same reason (plan 0.006 C4). `plans` is created below; it is read only during a turn.
			plansToolkit({
				propose: (p) => plans.propose(p),
				markTaskDone: (ref, step, by, scope) => plans.markTaskDone(ref, step, by, scope),
			}),
			// Last again (plan 0.008): messages to people Iyye knows (owner, trusted contacts, Iyye itself).
			messaging,
			// Last (2026-10-08): Iyye's own repositories, read-only, in the owner's turns only (effect `private`).
			projectKit,
			// Last (2026-10-12): the sandbox, effect `compute` (the owner and Iyye's own work, never contacts).
			...(sandboxKit ? [sandboxKit] : []),
			// Last (2026-10-12): detailed host readings, effect `private` (the owner and Iyye's own work).
			...(monitorKit ? [monitorKit] : []),
			// Last (2026-10-09): the reasoning model on the owner's other machine, owner-only.
			...(thinkingKit ? [thinkingKit] : []),
			// Last (2026-10-09): images sent in the conversation, the owner and trusted contacts.
			...(visionKit ? [visionKit] : []),
			// Last (plan 0.014): email from Iyye's own mailbox, the owner and trusted contacts.
			...(emailKit ? [emailKit] : []),
			// Last (plan 0.018 W4): Iyye's own records about its body, effect `private`.
			selfKit,
			// Last (2026-12-27): earlier results and past chats, word for word; everyone, their own only.
			historyToolkit(db),
		],
	});
	const runtime = await createLocalModelRuntime({ routerUrl: router.url, registry });
	const selectionActs = config.decisions.toolkitSelection === "act";
	const conversations = new PiConversations({
		clockNote: true,
		progressNote: config.toolProgress.on,
		db,
		runtime,
		thinkingLevel: (m, depth) => thinkingLevelFor(registry, m, depth ? getThinkingDepth(db, depth) : null),
		stateDir: config.stateDir,
		identity,
		log,
		tools,
		memory: gateway,
		// Reminders just sent in a chat, so the next turn knows what an answer to one means (plan 0.006).
		// …and messages Iyye sent them for the owner (plan 0.008).
		// …and, in the owner's turns only, what Iyye knows about itself (plan 0.010 §3.1; owner-only facets).
		turnNotes: (scope) =>
			[
				recentReminderNote(db, scope, new Date()),
				recentSentNote(db, scope, new Date()),
				// What a routine sent here on its own today (plan 0.018 W6), so a reply to it makes sense.
				routineNote(db, scope, new Date()),
				// What this conversation planned and what is still open (2026-10-13): records, not memory.
				openPlansNote(db, scope),
				// The owner's notes shared with this person (plan 0.005 Stage 2); owner-only notes never.
				personNoteFor(db, scope),
				selfNoteFor(scope, selfModel, db),
				// The self-model question Iyye asked, so the owner's reply makes sense (plan 0.010 M1).
				actor.noteFor(scope),
			]
				.filter(Boolean)
				.join("\n\n") || null,
		// Plan 0.004 §3.4: acting toolkit selection before each turn (only adds; `selector` is created below and
		// read only during a turn), or the T4 shadow after it. Never both.
		toolkitSelection: selectionActs
			? { alwaysOn: (name) => selector.alwaysOn(name), choose: (req) => selector.choose(req) }
			: null,
		afterTurn: (turn) => {
			if (selectionActs) selector.observe(turn);
			else selectionShadow.observe(turn);
			// Shadow (2026-11-14): would Kev have asked the thinking model? Asked later, when the device is free.
			thinkingNeed.observe(turn);
			// Shadow (2026-12-25): did the message deserve more thought than the fixed depth? Asked later too.
			replyDepth.observe(turn);
		},
	});

	// Without a token the Telegram route has no adapter: such actions fail at once (no fallback to web).
	const adapters: ChannelAdapter[] = [new WebChatAdapter({ db, log })];
	if (config.telegramBotToken) adapters.push(new TelegramSender({ token: config.telegramBotToken, log }));
	// Email (plan 0.014): the adapter is always there, so a mail queued earlier still settles if email is now off.
	adapters.push(
		new EmailSender({ load: () => (config.email.on ? loadEmailSettings(mailDir) : "off (IYYE2_EMAIL=0)"), log }),
	);
	// Asleep, retries wait until waking (HLD §15 #11). `rhythm` is created below; this runs later.
	const outbox = new Outbox({ db, log, adapters, held: () => rhythm.mode() === "asleep" });
	// One device-consuming task at a time (HLD §5.1): chat jobs, console turns and memory work share it.
	const device = new DeviceSlot();
	// Plan 0.012: the other machine's own device. Work there never holds this one's, nor waits for it.
	const remoteDevice = new DeviceSlot();
	// The thinking model's machine, when it is not the background model's.
	const thinkingDevice = new DeviceSlot();
	const deviceFor = (model: string) => (models.isRemote(model) ? remoteDevice : device);
	const modelUrl = (model: string) => (remote?.has(model) ? remote.proxyUrl : router.url);
	// Adenosine (plan 0.007 S2): one writer of energy charges; `rhythm` is created below and read later.
	const adenosine = new Adenosine({
		db,
		log,
		mode: () => rhythm.mode(),
		charges: { awakePerHour: config.adenosine.perHour },
		reserve: config.adenosine.reserve,
		windDown: config.adenosine.windDown,
	});
	let voiceActor: VoiceActor | null = null;
	let character: Character | null = null;
	// Mail (plan 0.015): one direct completion per mail, no tools, the same scoped recall as chats.
	const emailResponder = new EmailResponder({
		db,
		log,
		identity,
		complete: routerComplete(modelUrl, EMAIL_REPLY_MAX_TOKENS),
		recall: (reader, query) => gateway.contextBlock(reader, query),
	});
	const scheduler = new Scheduler({
		db,
		device,
		models,
		conversations,
		outbox,
		log,
		email: emailResponder,
		onDeviceTime: (jobId, ms) => adenosine.deviceTime("chat", ms, `${jobId}:${getJob(db, jobId)?.attempt ?? 0}`),
		// Plan 0.009 CH4: the voice, off until the owner turns a surface on (built below, with the character).
		rephrase: (event, text, signal, profile) =>
			voiceActor
				? voiceActor.rephrase(event, text, signal, (profile?.revision as Revision | undefined) ?? null)
				: Promise.resolve({ content: text, record: () => {} }),
		// Owner decision 13: the character bound once per turn (reasoning in the owner's prompt; the voice's preset).
		bindProfile: (jobId, event) => (character ? bindTurnProfile(db, character, jobId, event, new Date()) : null),
		rhythm: {
			mode: () => rhythm.mode(),
			wakeForOwner: (why) => rhythm.wakeForOwner(why),
			restoring: () => rhythm.restoring(),
		},
	});
	// Background work (plan 0.007 S1): its own conversations and read-only toolkits, on the background model.
	const backgroundConversations = new PiConversations({
		clockNote: true,
		progressNote: config.toolProgress.background,
		db,
		runtime,
		thinkingLevel: (m, depth) => thinkingLevelFor(registry, m, depth ? getThinkingDepth(db, depth) : null),
		stateDir: join(config.stateDir, "background"),
		identity,
		log,
		// Fixed order (plan 0.004 §3.4): machine, then project (read-only looks into Iyye's repositories, S5).
		tools: new ToolBroker({
			db,
			log,
			toolkits: [
				machineToolkit,
				projectKit,
				// Iyye may write to people on its own (plan 0.008 change): labelled, capped, the owner told.
				messaging,
				// Last (plan 0.010 M2): the web for curiosity's investigations, on Iyye's own daily budget.
				// Investigation sessions never get `messaging` (ToolBroker.allowed): a page must not make Iyye write.
				...(ownWebToolkit ? [ownWebToolkit] : []),
				// Last (2026-10-12): the sandbox for Iyye's own work, only when switched on (a new M4 trial period).
				...(sandboxKit && config.sandbox.background ? [sandboxKit] : []),
				...(monitorKit && config.monitor.background ? [monitorKit] : []),
				// Last (plan 0.018 W4): Iyye's own records about its body; what investigations of a surprising
				// reading look at first.
				selfKit,
			],
		}),
		// Plan 0.018 W4 (owner decision 7): what Iyye knows about the machine, in its own work too. Nothing of the
		// owner's is in it. Not in a plan's steps: their question may be a contact's.
		backgroundNotes: (scope) => (scope.startsWith(PLAN_STEP_SCOPE) ? null : selfModel.aboutOwnWork()),
	});
	// Plan 0.010 M4: initiative's allowances, one initiative job at a time, and its priority (read durable rows).
	const ledger = new InitiativeLedger({
		db,
		budgetMin: config.self.initiativeBudgetMin,
		rules: {
			socialHours: config.self.socialHours,
			proposalsPerDay: config.self.proposalsDaily,
			socialPerDay: config.self.socialDailyMax,
		},
	});
	// M4's trial period: a new one whenever what decides behaviour changed.
	// The behaviour's settings; the character's live reasoning and voice configuration join them only when
	// something is selected (owner decision 13), so with everything off the fingerprint is unchanged.
	const trialSettings = (digest: string | null) => ({
		threshold: config.self.motivationThreshold,
		sustain: config.self.motivationSustain,
		sweepS: config.self.motivationSweepS,
		proposalsDaily: config.self.proposalsDaily,
		socialDailyMax: config.self.socialDailyMax,
		socialHours: config.self.socialHours,
		budgetMin: config.self.initiativeBudgetMin,
		shares: SHARES,
		...(digest ? { character: digest } : {}),
		// Iyye's own work with the sandbox changes what investigations can do: a new period when switched on.
		...(sandboxKit && config.sandbox.background ? { sandbox: "background" } : {}),
		...(monitorKit && config.monitor.background ? { monitor: "background" } : {}),
		...(pdf && config.pdf.background ? { pdf: "background" } : {}),
		...(config.toolProgress.background ? { toolProgress: "background" } : {}),
		// Plan 0.018 W3: letting the reasons from what is normal act is a new period.
		...(config.self.signals === "act" ? { selfSignals: "act" } : {}),
	});
	const trial = ensureTrial(db, behaviourFingerprint(trialSettings(liveControlsDigest(db))), new Date());
	log.info("motivation: trial period", { since: trial.start, behaviour: trial.fingerprint });
	const background = new BackgroundWorker({
		db,
		device,
		deviceFor,
		models,
		conversations: backgroundConversations,
		chatPending: () => scheduler.hasRunnableJobs() || scheduler.busy,
		rhythm: { mode: () => rhythm.mode() },
		log,
		quietMs: config.backgroundQuietS * 1000,
		gapMs: config.backgroundGapS * 1000,
		energy: adenosine,
		initiative: ledger,
		onSettled: (job) => {
			log.info("background: step settled", { id: job.id, origin: job.origin });
			investigations.onStepSettled(job);
			plans.onStepSettled(job);
			routines.onStepSettled(job);
		},
	});
	// Plan 0.011 F1: facts extracted during the day, one document at a time, on background work's rules.
	const factExtractor = new FactExtractor({
		db,
		log,
		device,
		deviceFor,
		models,
		background,
		complete: extractionComplete(modelUrl),
		energy: adenosine,
		enabled: config.facts.extract,
	});
	const admission = {
		db,
		now: () => new Date(),
		newId: () => crypto.randomUUID(),
		telegramAllowedUserIds: config.telegramAllowedUserIds,
	};
	const poller = config.telegramBotToken
		? new TelegramPoller({
				token: config.telegramBotToken,
				admission,
				log,
				wake: () => scheduler.wake(),
				// Plan 0.005 Stage 2: the owner hears about a new account, with link suggestions (never a link).
				// At most NEW_CONTACT_NOTICES_DAILY a day.
				newContact: (id) => {
					const content = newContactNoticeToday(db, id, new Date());
					if (content)
						void outbox
							.notifyOwner({ key: newContactKey(id), content })
							.catch((err: unknown) => log.warn("people: new-contact notice failed", { error: String(err) }));
				},
			})
		: null;
	// Receiving mail (plan 0.015): Iyye's own mailbox over IMAP, admitted like Telegram updates.
	const emailOpts = {
		ownAddress: "",
		untrustedDailyMax: config.email.untrustedDailyMax,
		senderDailyMax: config.email.senderDailyMax,
		trustedSenderDailyMax: config.email.trustedSenderDailyMax,
	};
	const emailPoller = config.email.inbound
		? new EmailPoller({
				db,
				log,
				load: () => {
					const s = loadInboundSettings(mailDir);
					if (typeof s !== "string") emailOpts.ownAddress = s.ownAddress;
					return s;
				},
				admit: (input) => {
					const r = admitEmail(admission, emailOpts, input);
					if (r.outcome === "admitted") scheduler.wake();
					// Owner decision 1 (plan 0.015): a new sender is told like a new Telegram account (shared daily cap).
					if (r.outcome === "admitted" && r.newContactId) {
						const content = newContactNoticeToday(db, r.newContactId, new Date());
						if (content)
							void outbox.notifyOwner({ key: newContactKey(r.newContactId), content }).catch(() => undefined);
					}
					// Someone Iyye knows, or someone pretending: the owner hears about it (a few a day at most).
					if (r.spoofed && spoofNoticesToday(db) < 3)
						void outbox
							.notifyOwner({
								key: `email-unverified:${r.inboxId}`,
								content: `A mail claiming to be from ${r.spoofed} was not verified by the mail server, so Iyye did not read or answer it (/email).`,
							})
							.catch(() => undefined);
				},
			})
		: null;
	// Hindsight's model calls reach the router only through this, and only inside the gate.
	const passthrough = new MemoryPassthrough({
		port: config.memory.passthroughPort,
		routerUrl: router.url,
		key: () => memory.passthroughKey(),
		log,
	});
	models.onRouterLost(() => passthrough.abortAll("model router lost"));
	const memoryGate = new MemoryGate({
		device,
		models,
		passthrough,
		chatPending: () => scheduler.hasRunnableJobs(),
		log,
	});
	// The fact ledger (plan 0.011): one completion per document, on the router, thinking off.
	const factComplete = extractionComplete(router.url);
	// Day and night (plan 0.002 L4/L5): STM moves into LTM only while asleep.
	const rhythm = new Rhythm({
		db,
		window: config.memory.sleepWindow,
		night: ltm
			? new NightWork({
					db,
					ltm,
					gate: memoryGate,
					log,
					thinking: config.memory.thinking,
					purgeTraces: (bank) => memory.purgeTraces(bank),
					// Plan 0.011 F5: Hindsight's own turn extraction, or the fact ledger only (after the comparison).
					turnExtraction: config.facts.turns,
					// Shadow (plan 0.003 K3): journaled, never read by the night.
					salience: {
						ask: (e) => memorySalience.ask(e),
						outcome: (id, t) => memorySalience.outcome(id, t),
					},
					// Plan 0.011 F2: leftover extraction, the merge into beliefs, the structured facts' storage.
					facts:
						config.facts.extract || config.facts.merge
							? new FactNight({
									db,
									ltm,
									gate: memoryGate,
									complete: factComplete,
									log,
									extract: config.facts.extract,
									merge: config.facts.merge,
									maxStep: config.facts.maxStep,
									// F3, shadow: journaled, never read by the merge. `factRelation` is created below.
									relation: { ask: (pair, scope, ref) => factRelation.ask(pair, scope, ref) },
								})
							: null,
				})
			: null,
		turnRunning: () => device.holder !== null && !device.holder.startsWith("memory:"),
		// Asleep, only the memory model stays loaded; waking loads the chat models again.
		models,
		keep: () => {
			const m = models.selected("memory");
			return m ? [m] : [];
		},
		ready: () => models.state === "up" && memory.status.state === "up",
		// Owner decision (2026-10-03): chat history does not survive the night; memory carries the days.
		onNightEnd: async () => {
			const n = await conversations.resetAll();
			// resetAll retired every session row, background ones too: close the background conversations as well,
			// or a paused step would continue its old in-memory conversation (plan 0.007 S1).
			await backgroundConversations.disposeAll();
			// The sandbox's workspaces last the day, like the conversations that wrote them.
			sandbox?.wipeAll();
			log.info("rhythm: conversations start afresh", { retired: n });
			// Plan 0.018 W7: what could be removed is measured; with `allowed`, the actions the owner allowed run.
			try {
				maintenance.nightly();
			} catch (err) {
				log.warn("maintenance: the night's pass failed", { error: String(err) });
			}
		},
		notify: (text) => appendFeed(db, { kind: "notice", text, at: new Date().toISOString() }),
		energy: adenosine,
		minRestMs: config.adenosine.minRestMin * 60_000,
		// The end of a completed day (plan 0.007 S3): the summary, then the wake check, as web chat messages.
		dayEnd: {
			compose: async (w) => {
				const r = await composeDaySummary(db, w, {
					complete: async (system, user) => {
						const out = await memoryGate.run(
							"day-summary",
							// A summary cut off at its limit throws: the digest is sent instead, never half a note.
							(model) => completeOnce(router.url, { model, system, user, maxTokens: 400 }),
							{ thinking: false },
						);
						return out.ok ? out.value : null;
					},
				});
				log.info("rhythm: day summary", { source: r.source, problem: r.problem });
				return r.text;
			},
			afterWake: async (day, summary) => {
				// The self model looks at last night first: power, sleep on battery, the network (plan 0.010).
				await selfModel.afterWake().catch(() => undefined);
				if (summary) {
					// Owner decision (2026-10-04): the summary also goes into short-term memory, so Iyye can talk about it.
					recordIyyeEntry(db, {
						id: `summary:${day - 1}`,
						kind: "summary",
						text: summary,
						at: new Date().toISOString(),
					});
					await outbox.notifyOwner({ key: `day-summary:${day - 1}`, content: summary });
				}
				const status = await models.status();
				const missing = models
					.dayKeys()
					.map((k) => models.selected(k))
					.filter(
						(m): m is string =>
							m !== null &&
							!models.isRemote(m) &&
							!status.models.some((s) => s.name === m && s.status === "loaded"),
					);
				const problems = wakeProblems({
					db,
					services: {
						"the model router": models.state,
						"long-term memory": config.memory.enabled ? memory.status.state : "disabled",
						"the decision service": decisions.status.state,
						"web search": searxng.status.state,
						Telegram: poller ? poller.status.state : "disabled",
					},
					missingModels: [...new Set(missing)],
				});
				if (problems.length)
					await outbox.notifyOwner({ key: `wake-check:${day}`, content: wakeMessage(day, problems) });
			},
		},
		log,
	});
	const stmCount = (states: string) =>
		(db.prepare(`SELECT count(*) AS n FROM stm_episodes WHERE state IN (${states})`).get() as { n: number }).n;
	// /forget and /remember (plan 0.002 L6).
	const memoryControl = new MemoryControl({
		db,
		ltm,
		log,
		mode: () => rhythm.mode(),
		forgetConversations: (scopes) => conversations.forgetScopes(scopes),
		forgetBackground: (scopes) => backgroundConversations.forgetScopes(scopes),
		retireConversations: (scopes) => conversations.retireScopes(scopes),
		// Owner decision 2026-10-19: transcripts in every conversation store that name the person go too.
		transcripts: {
			count: (names, exclude) =>
				conversations.transcriptsMentioning(names, exclude).length +
				backgroundConversations.transcriptsMentioning(names, exclude).length,
			erase: async (names) =>
				(await conversations.eraseTranscriptsMentioning(names)) +
				(await backgroundConversations.eraseTranscriptsMentioning(names)),
		},
		forgetQueued: (scopes) => {
			// A workspace may hold anything a conversation wrote about the person: all of them go.
			sandbox?.wipeAll();
			selectionShadow.forgetScopes(scopes);
			selector.forgetScopes(scopes);
			thinkingNeed.forgetScopes(scopes);
			replyDepth.forgetScopes(scopes);
		},
		purgeTraces: (bank) => memory.purgeTraces(bank),
		mediaDir: join(config.stateDir, "media"),
	});
	// The commitment clock (plan 0.006 C1): due reminders become actions on their exact route; asleep, they wait.
	const commitmentClock = new CommitmentClock({
		db,
		outbox,
		mode: () => rhythm.mode(),
		log,
		tickMs: config.commitments.tickMs,
		lateMs: config.commitments.lateH * 3_600_000,
		maxLateMs: config.commitments.maxLateD * 86_400_000,
	});
	// Plans (plan 0.006 C4): typed steps, each done only with its evidence; the owner authorizes what reaches beyond them.
	const plans = new PlanRunner({
		db,
		worker: background,
		outbox,
		log,
		contactMax: config.commitments.contactPlansMax,
		routinesMax: config.self.routinesMax,
	});
	// Plan 0.018 W6: routines the owner approved, each run a background step with the web, delivered by the host.
	const routines = new RoutineRunner({
		db,
		worker: background,
		outbox,
		mode: () => rhythm.mode(),
		online: () => surroundings.network().online,
		log,
	});
	// Plan 0.010 M0b: the extended self model (observe and record; owner-only facets).
	const selfModel = new SelfModel({
		db,
		log,
		mode: () => rhythm.mode(),
		repoDir: PROJECT_ROOT,
		hostDir: join(PROJECT_ROOT, "host"),
		llamaServer: config.llamaServer,
		geoHttp: config.self.geolocation ? webHttp : null,
		live: () => ({
			models: Object.fromEntries(models.dayKeys().map((k) => [k, models.selected(k)])),
			loaded: models.loadedNow(),
			mode: rhythm.mode(),
			day: Number(getKv(db, "rhythm.day")) || null,
		}),
	});
	// Plan 0.018 W7: maintenance inside the state directory. Report first: something is removed only by the
	// owner's own command, or (with IYYE2_MAINTAIN=allowed) by an action the owner allowed, at the end of a night.
	const maintenance = new Maintenance({
		db,
		log,
		stateDir: config.stateDir,
		dbPath: join(config.stateDir, "iyye.db"),
		mode: config.self.maintain,
		logDays: config.self.maintainLogDays,
		leftoverDays: config.self.maintainLeftoverDays,
		memoryModels: () => [config.memory.embeddingsModel, config.memory.rerankerModel],
		decisionsModel: () => config.decisions.model,
		forecast: () => expectations.diskAsks()?.text ?? null,
		notifyOwner: (n) =>
			void outbox
				.notifyOwner(n)
				.catch((err: unknown) => log.warn("maintenance: notice failed", { error: String(err) })),
	});
	// Plan 0.018 W1: the machine's vitals, what uses memory and disk, the host's runs and the nights (records only).
	const upkeep = new SelfUpkeep({
		db,
		log,
		self: selfModel,
		removable: () => maintenance.line(),
		mode: () => rhythm.mode(),
		vitalsMs: config.self.vitalsS * 1000,
		processes: () => {
			const mem = memory.pids;
			return [
				{ role: "the host", pid: process.pid },
				{ role: "the model router", pid: router.pid ?? 0, router: true },
				{ role: "long-term memory", pid: mem.hindsight ?? 0 },
				{ role: "the memory database", pid: mem.database ?? 0 },
				{ role: "the decision service", pid: decisions.pid ?? 0 },
				{ role: "web search", pid: searxng.pid ?? 0 },
			];
		},
		paths: { home: homedir(), state: config.stateDir, models: registry.modelsDir },
		dirs: () => {
			let children: string[] = [];
			try {
				children = readdirSync(config.stateDir, { withFileTypes: true })
					.filter((e) => e.isDirectory())
					.map((e) => e.name);
			} catch {
				children = [];
			}
			return {
				...Object.fromEntries(children.map((c) => [`state/${c}`, join(config.stateDir, c)])),
				models: registry.modelsDir,
				"memory install": config.memory.installDir,
			};
		},
		models: () => registry.models.map((m) => ({ name: m.name, path: m.remote ? null : m.path })),
		rhythm: () => ({
			mode: rhythm.mode(),
			sleptAt: getKv(db, "rhythm.slept_at"),
			reason: getKv(db, "rhythm.sleep_reason"),
			lastNightAt: getKv(db, "rhythm.last_night_at"),
			interruptedAt: getKv(db, "rhythm.interrupted_at"),
			summary: getKv(db, "rhythm.last_summary"),
		}),
		inRestWindow: (at) => windowStartFor(at, config.memory.sleepWindow) !== null,
		process: {
			ppid: process.ppid,
			env: process.env,
			terminal: Boolean(process.stdout.isTTY || process.stderr.isTTY),
		},
	});
	selfModel.attach(upkeep);
	// Plan 0.018 W2: the link, the local network and the machines Iyye uses; the cause of an outage that is
	// outside the service that shows it. The other machine may serve two models: one peer, both its servers.
	const peerServers = [
		...(remote && config.remote.model
			? [{ endpoint: remote.endpoint, serves: "the background model", url: config.remote.model.url, at: remote }]
			: []),
		...(thinkingRemote && thinkingConfig
			? [
					{
						endpoint: thinkingRemote.endpoint,
						serves: "the thinking model",
						url: thinkingConfig.url,
						at: thinkingRemote,
					},
				]
			: []),
	];
	// What needs what is declared here, not learned (plan 0.018 §3.4).
	const needs: Record<string, Need> = {
		Telegram: "internet",
		"web search": "internet",
		...(config.self.geolocation ? { "the place estimate": "internet" as const } : {}),
		...(config.email.on ? { email: "internet" as const } : {}),
		...Object.fromEntries(peerServers.map((p) => [`${p.serves} on ${p.endpoint}`, { peer: p.endpoint }])),
	};
	const surroundings = new SelfSurroundings({
		db,
		log,
		self: selfModel,
		mode: () => rhythm.mode(),
		lan: config.self.lan,
		sweepsPerDay: config.self.lanSweepsDaily,
		peers: () =>
			[...new Set(peerServers.map((p) => p.endpoint))].map((endpoint) => {
				const servers = peerServers.filter((p) => p.endpoint === endpoint);
				const down = servers.find((p) => p.at.status.state !== "up");
				return {
					endpoint,
					serves: servers.map((p) => p.serves).join(" and "),
					address: privateAddressOf(servers[0]!.url),
					answering: !down,
					error: down?.at.status.detail ?? null,
				};
			}),
		needs,
		// The observation of the machine should not wait its two hours for this.
		onLinkChange: () => void observer.lookNow("machine").catch(() => undefined),
	});
	selfModel.attach(surroundings);
	// Plan 0.018 W3: what is normal (baselines, regularities, forecasts), and the reasons that come of it.
	const window = config.memory.sleepWindow;
	const expectations = new SelfExpectations({
		db,
		log,
		self: selfModel,
		mode: () => rhythm.mode(),
		needs,
		restWindowMinutes: (window.endMin - window.startMin + 1440) % 1440,
		removable: () => maintenance.line(),
	});
	selfModel.attach(expectations);
	// Plan 0.010 M0: the four motivations' needs, in shadow (journaled, nothing acts on them).
	// Plan 0.010 M1: the motivations act (notices, the owner's self-model questions, model maintenance).
	const actor = new MotivationActor({
		db,
		log,
		mode: () => rhythm.mode(),
		notifyOwner: (req) => outbox.notifyOwner(req),
		// Plan 0.018 W6: a request the owner keeps making, as a routine in the chat it is made in.
		routineIdea: (cluster) => {
			const r = recurringRequests(db, new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone).find(
				(x) => x.cluster === cluster,
			);
			const event = r
				? (db.prepare("SELECT * FROM events WHERE id = ?").get(r.eventId) as EventRow | undefined)
				: null;
			if (!r || !event || event.channel === "email") return null;
			return {
				task: r.task,
				atMinute: r.atMinute,
				schedule: r.schedule,
				days: r.days,
				route: Outbox.chatRouteFor(event),
				eventId: r.eventId,
			};
		},
		// Plan 0.018 W5: a follow-up goes out in an hour the person usually writes in (the host's local hours).
		usualHour: (personId, hour) => {
			const person = getContact(db, personId);
			const usual = person
				? usualHoursFor(db, person, new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone)
				: null;
			return usual ? inUsualHours(usual, hour) : null;
		},
		// Plan 0.018 W3, W4: questions the owner answers by command (a regularity, a silent machine, a new host).
		byCommand: (cluster) => {
			if (!cluster.startsWith("regularity:")) return surroundings.question(cluster);
			const id = cluster.slice("regularity:".length);
			const question = expectations.question(id);
			const ref = id.slice(0, 6);
			return question ? { question, answer: `/self expected ${ref} or /self unexpected ${ref}` } : null;
		},
		self: selfModel,
		// The owner's own statements: their bank, the people's words only (never Iyye's, never a contact's).
		ownerFactsAbout: ltm
			? async (name) =>
					(await ltm.recall("iyye-owner", name, 600, { excludeIyye: true }))
						.filter((f) => f.tags.includes(SPEAKER_PERSON))
						.map((f) => f.text)
			: null,
		retryModel: (name) => models.retryHeal(name),
		quietMs: config.backgroundQuietS * 1000,
		// Plan 0.010 M3: proposals and follow-ups, one model call each under background work's rules.
		compose: makeComposer({
			device,
			deviceFor,
			models,
			background,
			complete: routerComplete(modelUrl, 600),
			energy: adenosine,
			ledger,
		}),
		proposePlan: (p) => plans.proposePlan(p),
		ledger,
		sendMessage: iyyeMessenger({
			db,
			outbox: { sendOwn: (req) => outbox.sendOwn(req), notifyOwner: (req) => outbox.notifyOwner(req) },
			maxPerDay: config.send.dailyMax,
			contactMaxPerDay: config.send.contactDailyMax,
			iyyeMaxPerDay: config.send.iyyeDailyMax,
		}),
		proposalsPerDay: config.self.proposalsDaily,
		socialPerDay: config.self.socialDailyMax,
		socialHours: config.self.socialHours,
	});
	// Every minute, each service's state, since when and its last error (the self-preservation evidence).
	let serviceTimer: NodeJS.Timeout | null = null;
	const watchServices = () => {
		// Once a minute from a timer: a locked database costs one record, never the host.
		try {
			recordServices(
				db,
				() => ({
					"the model router": { state: models.state },
					"long-term memory": config.memory.enabled ? memory.status : { state: "disabled" },
					"the decision service": decisions.status,
					"web search": searxng.status,
					Telegram: poller ? poller.status : { state: "disabled" },
					// Plan 0.012: an outage of the other machine is one visible service state, not stalled work.
					...(remote ? { [`the background model on ${remote.endpoint}`]: remote.status } : {}),
					...(thinkingRemote
						? { [`the thinking model on ${thinkingRemote.endpoint}`]: thinkingRemote.status }
						: {}),
				}),
				new Date(),
			);
		} catch (err) {
			log.warn("services: their state was not recorded", { error: errorText(err) });
		}
	};
	const motivation = new MotivationTracker({
		db,
		log,
		actor,
		mode: () => rhythm.mode(),
		sweepMs: config.self.motivationSweepS * 1000,
		// Plan 0.018 W3: reasons from what is normal are only journaled until the owner lets them act
		// (IYYE2_SELF_SIGNALS=act). Questions to the owner, and since W4 the investigation of a surprising
		// reading, act either way; an expected event that did not happen has no action yet.
		journalOnly: new Set([
			"expected_missing",
			...(config.self.signals === "act"
				? []
				: ["disk_filling", "nights_outside_window", "nights_too_long", "not_running", "problem_pattern"]),
		]),
		threshold: config.self.motivationThreshold,
		sustain: config.self.motivationSustain,
		sources: {
			selfGaps: () => selfModel.gaps(),
			healing: () => models.healingReport(),
			// Plan 0.018 W6: when the owner usually asks for something, in the host's own hours.
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			sleep: () => {
				// Only a fresh reading: an old one (a probe that stopped, or another machine's, 2026-10-09) says nothing now.
				const age = selfModel.ageMs("sleep", new Date());
				if (age === null || age > 2 * WINDOWS_MS.sleep) return null;
				const v = selfModel.value<boolean>("sleep", "sleptOnBattery");
				const m = selfModel.value<number>("sleep", "asleepMinutes");
				return v === null || m === null ? null : { sleptOnBattery: v, asleepMinutes: m };
			},
			// Plan 0.018 W2: the network away is one signal, and a failing service names a cause outside it.
			network: () => surroundings.network(),
			cause: (service) => surroundings.cause(service),
			// Plan 0.018 W3: reasons from what is normal, and what is usual now by the owner's own answer.
			usual: (subject) => expectations.usual(subject) || surroundings.usual(subject),
			expectations: () => [...expectations.signals(), ...surroundings.reasons()],
		},
	});
	// Plan 0.009 CH1a: the character's records and character.json; nothing reads its values yet.
	character = new Character({
		db,
		stateDir: config.stateDir,
		// Every owner change (and undo, reset) of the live reasoning or voice is an M4 trial boundary.
		onChange: (r) => {
			const t = ensureTrial(
				db,
				behaviourFingerprint(trialSettings(controlsDigest(controlsOf(r.state), definitionsOf(r.state)))),
				new Date(),
			);
			log.info("motivation: trial period", { since: t.start, behaviour: t.fingerprint });
		},
	});
	character.init();
	// Plan 0.009 CH2: mood from records, journaled every half hour while awake; read only by the voice.
	const moodTimer = setInterval(() => {
		if (rhythm.mode() !== "awake") return;
		try {
			const now = new Date();
			recordMood(db, moodAt(db, null, now), "sweep", now);
		} catch (err) {
			log.warn("mood: sample failed", { error: (err as Error).message });
		}
	}, 30 * 60_000);
	moodTimer.unref();
	// Plan 0.009 CH3: the voice in shadow (built below, once the decision client exists).
	if (registry.models.some((m) => m.name === config.voice.model && !m.remote))
		seedSelectedModel(db, "voice", config.voice.model, new Date().toISOString());
	const personNames = () =>
		(db.prepare("SELECT display_name FROM contacts WHERE kind != 'owner'").all() as { display_name: string }[])
			.map((r) => r.display_name)
			.filter((n) => n && n.trim().length >= 2);
	let voiceShadow: VoiceShadow | null = null;
	voiceActor = new VoiceActor({
		db,
		log,
		models,
		complete: routerVoice(router.url),
		character,
		names: personNames,
		effectToolkits: () =>
			new Set(
				tools.toolkits
					.filter(
						(k) =>
							k.effect === "self" ||
							k.effect === "reach" ||
							k.effect === "act" ||
							k.effect === "compute" ||
							k.effect === "send",
					)
					.map((k) => k.name),
			),
		deadlineMs: config.voice.deadlineS * 1000,
	});
	const commandExtras = {
		character,
		thinking: { command: (args: string[], issuer: string) => thinkCommand(args, issuer, { db, registry }) },
		maintain: maintenance,
		moodReport: () =>
			moodReport(db, new Date(), (scope) => {
				if (scope === "owner") return "you";
				const id = /^contact:(.+)$/.exec(scope)?.[1];
				const c = id
					? (db.prepare("SELECT display_name FROM contacts WHERE id = ?").get(id) as
							| { display_name: string }
							| undefined)
					: undefined;
				return c?.display_name ?? scope;
			}),
		voice: new VoiceCommands({
			db,
			act: voiceActor,
			names: personNames,
			status: () => ({
				model: models.selected("voice"),
				pending: voiceShadow?.pending() ?? 0,
				waiting: voiceShadow
					? voiceShadow.lastReason
					: config.voice.shadow
						? "starting"
						: "off (IYYE2_VOICE_SHADOW=0)",
			}),
		}),
		commitments: new ReminderCommands({ db }),
		plans,
		sentReport: () => sentReport(db),
		emailReport: () =>
			emailInboxReport(db, emailPoller ? emailPoller.status() : "receiving is off (IYYE2_EMAIL_INBOUND=0)"),
		self: selfModel,
		motivationReport: (args: string[] = []) => {
			const [sub, a, b] = args;
			if (sub === "report")
				return motivationReport(db, ledger, { now: new Date(), days: a ? Number(a) || null : null });
			if (sub === "trace" && a) return traceOpportunity(db, a);
			if (sub === "useful" && a && b) return markUseful(db, a, b, new Date());
			if (sub) return "usage: /motivation [report [days] | trace <id> | useful <id> yes|no]";
			return motivation.report();
		},
		facts: new FactsCommand({
			db,
			log,
			ltm,
			extractorStatus: () => factExtractor.status(),
			relation: { labelCorrection: (old, text, same, at) => factRelation.labelCorrection(old, text, same, at) },
		}),
		motivations: {
			pause: (m: string, by: string) => {
				const x = motivationNamed(m);
				return x ? actor.pause(x, by) : null;
			},
			resume: (m: string) => {
				const x = motivationNamed(m);
				return x ? actor.resume(x) : null;
			},
			questionsReport: () => actor.questionsReport(),
			accept: (ref: string, text: string, by: string) => actor.accept(ref, text, by),
			dismiss: (ref: string) => actor.dismiss(ref),
		},
		energyReport: () => adenosine.report(),
		opportunities: () => investigations.report(),
		domains: {
			report: () => observer.report(),
			set: (name: string, on: boolean) => observer.setEnabled(name, on),
		},
		focus: {
			report: async () => {
				const name = models.selected("background");
				const status = await models.status();
				return focusReport({
					db,
					worker: background,
					deviceHolder: device.holder,
					queuedReplies: (
						db.prepare("SELECT count(*) AS n FROM jobs WHERE status = 'queued'").get() as { n: number }
					).n,
					backgroundModel: {
						name,
						loaded: status.models.some((m) => m.name === name && m.status === "loaded"),
						remote: name && models.isRemote(name) ? status.models.find((m) => m.name === name)?.status : null,
					},
					quietS: config.backgroundQuietS,
					gapS: config.backgroundGapS,
				});
			},
			pause: (by: string) => background.pauseInitiative(by),
			resume: () => background.resumeInitiative(),
		},
		rhythm,
		memoryControl,
		people: new People({ db }),
		toolsReport: () => toolsReport(db, tools.toolkits),
		decisionsReport: (args: string[] = [], issuer = "owner") => {
			if (args[0] === "label") return labelDecision(db, args.slice(1), issuer, new Date().toISOString());
			if (args[0] === "queue") {
				const role = QUEUE_ROLES.find((r) => r === args[1]);
				const count = role ? args[2] : args[1];
				const n = count === undefined ? 5 : Number(count);
				if (!Number.isInteger(n) || n < 1)
					return `usage: /decisions queue [role] [n]; roles: ${QUEUE_ROLES.join(", ")}`;
				return queueReport(db, n, config.decisions.labelsDaily, new Date(), role);
			}
			// Plan 0.017 N3: the offline training sessions and what the registry holds (records only).
			if (args[0] === "learning")
				return learningReport(db, {
					...config.decisions.training,
					minFitLabels: MIN_FIT_LABELS,
					testLooks: config.decisions.testLooks,
					anchorsPerClass: config.decisions.anchorsPerClass,
				});
			// Plan 0.017 N4: a candidate's evaluation, the owner's answer to a held one, two models' training compared.
			if (args[0] === "candidate") return candidateReport(db, args[1]);
			if (args[0] === "review") return reviewCandidate(db, args.slice(1), issuer, new Date().toISOString());
			if (args[0] === "compare") return compareReport(db, args.slice(1));
			// Plan 0.017 N2: what a dataset cut now would hold, in counts. Nothing is frozen and no test row is read out.
			if (args[0] === "dataset")
				return describeDataset(
					planDataset(db, {
						policy: configuredPolicy({
							testLooks: config.decisions.testLooks,
							minPerClass: config.decisions.training.minPerClass,
							anchorsPerClass: config.decisions.anchorsPerClass,
						}),
						now: new Date(),
					}),
				);
			if (args[0]) return roleReport(db, args[0]);
			return decisionsReport(
				db,
				decisions.status,
				selectionShadow.pending,
				replyReview.pending,
				thinkingNeed.pending,
				replyDepth.pending,
			);
		},
		rhythmReport: {
			day: () => rhythm.describeDay(stmCount("'day'"), stmCount("'backlog'")),
			night: () =>
				rhythm.describeNight({
					deviceHolder: device.holder,
					stmWaiting: stmCount("'day', 'backlog'"),
					problem: memoryGate.problem,
				}),
		},
		memoryReport: () =>
			memoryReport(db, {
				mode: rhythm.mode(),
				day: rhythm.day(),
				lastNight: rhythm.lastNight(),
				ltm: `${memory.status.state}: ${memory.status.detail}`,
				problem: memoryGate.problem,
			}),
	};
	const memoryStatus = () => {
		const base = `${rhythm.mode().replace("_", " ")}, day ${rhythm.day()} · energy ${Math.round(adenosine.level() * 100)}% · long-term ${memory.status.state}: ${memory.status.detail}`;
		return memoryGate.problem ? `${base} — ${memoryGate.problem}` : base;
	};
	// Local typed decisions (plan 0.003): Kev, shadow-only in this increment.
	const decisions = new DecisionService({
		installDir: config.decisions.installDir,
		...(config.decisions.python ? { command: [config.decisions.python, "-m", "kev.serve"] } : {}),
		stateDir: join(config.stateDir, "decisions"),
		port: config.decisions.port,
		model: config.decisions.model,
		enabled: config.decisions.enabled,
		log,
	});
	const decisionClient = new DecisionClient({ db, service: decisions, timeoutMs: config.decisions.timeoutMs });
	// Observation domains (plan 0.007 S4): Iyye's own workspace repository, created once by the host.
	try {
		ensureWorkspace(config.workspaceDir, log);
	} catch (err) {
		log.warn("workspace: could not be created", { dir: config.workspaceDir, error: (err as Error).message });
	}
	// Opportunities and investigations (plan 0.007 S5): findings that raise a question, looked into within bounds.
	const investigations = new Investigations({
		db,
		worker: background,
		energy: adenosine,
		mode: () => rhythm.mode(),
		initiative: new InitiativeShadow({ client: decisionClient, device }),
		ledger,
		log,
		sweepMs: config.sweepS * 1000,
		curiosityPaused: () => actor.paused("curiosity"),
		// Plan 0.010 M2: memory on an owner's recurring question, recalled by the host as the owner (the asker).
		// Only the owner's own conversation: contacts' words must never reach a background prompt (gate #15).
		recall: (topic) => ownerOwnRecall(gateway, topic),
	});
	const observer = new Observer({
		db,
		domains: [
			machineDomain({
				vitals: () => upkeep.current(),
				network: () => ({ ...surroundings.network(), usual: expectations.usual("network") }),
				memoryGb: systemMemoryProbe,
				loadedModels: async () =>
					(await models.status()).models.filter((m) => m.status === "loaded").map((m) => m.name),
				services: () => ({
					"the model router": models.state,
					"long-term memory": config.memory.enabled ? memory.status.state : "disabled",
					"the decision service": decisions.status.state,
					"web search": searxng.status.state,
					Telegram: poller ? poller.status.state : "disabled",
				}),
			}),
			gitDomain("workspace", config.workspaceDir, "Iyye's own workspace repository", 12 * 3_600_000),
			...(config.projectRepo
				? [gitDomain("project", config.projectRepo, `the repository ${config.projectRepo}`, 6 * 3_600_000)]
				: []),
		],
		defaultEnabled: ["machine", "workspace"],
		importance: new ObservationImportance({ client: decisionClient, device }),
		notifyOwner: (key, text) => outbox.notifyOwner({ key, content: text }),
		mode: () => rhythm.mode(),
		log,
		findingsPerDay: config.findingsPerDay,
		quietMs: config.backgroundQuietS * 1000,
	});
	const selector = new ToolkitSelector({ db, client: decisionClient, log });
	// Toolkit selection in shadow (plan 0.004 T4): asked after each turn, when the device is free.
	const selectionShadow = new ToolkitSelectionShadow({
		db,
		client: decisionClient,
		device,
		chatPending: () => scheduler.hasRunnableJobs(),
		log,
	});
	// Shadow (owner decision 2026-11-14): after each turn that had the thinking model on offer, whether Kev would
	// have asked it, beside whether the chat model did.
	const thinkingNeed = new ThinkingNeedShadow({
		db,
		client: decisionClient,
		device,
		chatPending: () => scheduler.hasRunnableJobs(),
		ready: () => decisions.checkpoint !== null,
		log,
	});
	// Shadow (owner decision 2026-12-25): whether a message deserved more thought than the fixed reasoning depth.
	const replyDepth = new ReplyDepthShadow({
		db,
		client: decisionClient,
		device,
		chatPending: () => scheduler.hasRunnableJobs(),
		ready: () => decisions.checkpoint !== null,
		forgotten: () => forgottenNames(db),
		log,
	});
	// Plan 0.003 K3, both shadow: memory salience inside the night loop; reply review after delivery, when idle.
	const memorySalience = new MemorySalience({ db, client: decisionClient, device, log });
	// Plan 0.011 F3, shadow: how a new fact relates to a stored belief of another key.
	const factRelation = new FactRelation({ db, client: decisionClient, device, log });
	const replyReview = new ReplyReviewShadow({
		db,
		client: decisionClient,
		device,
		chatPending: () => scheduler.hasRunnableJobs(),
		ready: () => decisions.checkpoint !== null,
		log,
	});
	if (config.voice.shadow)
		voiceShadow = new VoiceShadow({
			db,
			log,
			device,
			models,
			background,
			complete: routerVoice(router.url),
			character,
			names: personNames,
			energy: adenosine,
			decisions: {
				client: decisionClient,
				ready: () => decisions.checkpoint !== null,
				chatPending: () => scheduler.hasRunnableJobs(),
			},
		});
	const owner = ensureOwnerToken(config.stateDir);
	const web = new WebServer({
		port: config.webPort,
		host: config.webListen,
		log,
		ownerToken: owner.token,
		sessions: new WebSessions(db),
		admission,
		models,
		outbox,
		scheduler,
		memoryStatus,
		decisionsStatus: () => `${decisions.status.state}: ${decisions.status.detail}`,
		remindersStatus: () => remindersChip(remindersToday(db, new Date())),
		webStatus: () => `${searxng.status.state}: ${searxng.status.detail}`,
		commandExtras,
		telegramStatus: () =>
			poller ? `${poller.status.state}: ${poller.status.detail}` : "disabled (no TELEGRAM_BOT_TOKEN)",
	});

	// Router and health timers are unref'd; this keeps the resident process alive until a signal.
	const keepAlive = setInterval(() => {}, 1 << 30);
	let shuttingDown = false;
	const done = new Promise<number>((resolve) => {
		const shutdown = async (signal: string) => {
			if (shuttingDown) {
				log.warn(`second ${signal}: exiting without cleanup`);
				process.exit(1);
			}
			shuttingDown = true;
			log.info(`${signal}: stopping`);
			if (serviceTimer) clearInterval(serviceTimer);
			const failed = await runShutdown(
				[
					// A shutdown is the only way a run is marked as ended (plan 0.018 W1: a run without it was killed).
					["run record", () => upkeep.shutdown()],
					["web", () => web.stop()],
					["poller", () => poller?.stop()],
					["emailPoller", () => emailPoller?.stop()],
					["rhythm", () => rhythm.stop()],
					["scheduler", () => scheduler.stop()],
					["outbox", () => outbox.stop()],
					["memory", () => memory.stop()],
					["selectionShadow", () => selectionShadow.stop()],
					["thinkingNeed", () => thinkingNeed.stop()],
					["replyDepth", () => replyDepth.stop()],
					["replyReview", () => replyReview.stop()],
					["voiceShadow", () => voiceShadow?.stop()],
					["mood timer", () => clearInterval(moodTimer)],
					["factExtractor", () => factExtractor.stop()],
					["background", () => background.stop()],
					["adenosine", () => adenosine.stop()],
					["observer", () => observer.stop()],
					["investigations", () => investigations.stop()],
					["commitmentClock", () => commitmentClock.stop()],
					["plans", () => plans.stop()],
					["routines", () => routines.stop()],
					["motivation", () => motivation.stop()],
					["selfModel", () => selfModel.stop()],
					["upkeep", () => upkeep.stop()],
					["surroundings", () => surroundings.stop()],
					["expectations", () => expectations.stop()],
					["decisions", () => decisions.stop()],
					["searxng", () => searxng.stop()],
					["passthrough", () => passthrough.stop()],
					["conversations sessions", () => conversations.disposeAll()],
					["backgroundConversations sessions", () => backgroundConversations.disposeAll()],
					["remote", () => remote?.stop()],
					["thinkingRemote", () => thinkingRemote?.stop()],
					["models", () => models.stop()],
					["database", () => db.close()],
				],
				log,
			);
			clearInterval(keepAlive);
			releaseHostLock(config.stateDir);
			if (failed.length) {
				log.error("iyye host stopped, but not cleanly", { failed: failed.join(", ") });
				resolve(1);
				return;
			}
			log.info("iyye host stopped");
			resolve(0);
		};
		process.on("SIGINT", () => void shutdown("SIGINT"));
		process.on("SIGTERM", () => void shutdown("SIGTERM"));
	});

	log.info("iyye host starting", { stateDir: config.stateDir, routerPort: config.routerPort });
	// Settle anything a crash left half-done before new work is admitted (HLD §13).
	await recover(db, outbox, scheduler, log);
	outbox.start();
	await web.start();
	process.stderr.write(
		owner.created || process.stderr.isTTY
			? `\nOwner web chat: ${web.loginUrl}\n\n`
			: `\nOwner web chat: http://127.0.0.1:${config.webPort}/ (token in ${join(config.stateDir, "owner_token")})\n\n`,
	);
	if (web.lanLoginUrls.length)
		process.stderr.write(
			`Owner web chat on the LAN (plain HTTP, IYYE2_WEB_LISTEN=${config.webListen}):\n${web.lanLoginUrls
				.map((u) => `  ${owner.created || process.stderr.isTTY ? u : u.replace(/#.*/, "")}`)
				.join("\n")}\n\n`,
		);
	scheduler.start();
	rhythm.start();
	poller?.start();
	emailPoller?.start();
	if (config.memory.enabled) await passthrough.start(); // before Hindsight, which calls it
	memory.start(); // in the background: chat works while memory comes up
	if (ltm) {
		// Once long-term memory is up: finish queued /forget deletions and drop any stored model traces.
		const settle = setInterval(() => {
			if (memory.status.state !== "up") return;
			clearInterval(settle);
			void memoryControl
				.resumeDeletions()
				.then(() => memory.purgeTraces())
				.catch((err) => log.warn("memory: startup cleanup failed", { error: (err as Error).message }));
		}, 5000);
		settle.unref();
	}
	decisions.start(); // in the background too
	selectionShadow.start();
	thinkingNeed.start();
	replyDepth.start();
	replyReview.start();
	voiceShadow?.start();
	background.start();
	factExtractor.start();
	observer.start();
	investigations.start();
	commitmentClock.start();
	plans.start();
	routines.start();
	selfModel.start();
	upkeep.start();
	surroundings.start();
	expectations.start();
	motivation.start();
	adenosine.start();
	searxng.start();
	// Plan 0.012: the pass-through to the other machine, and its first health check.
	await remote?.start();
	await thinkingRemote?.start();
	// After every service has started (one still "stopped" here would be recorded as an outage).
	watchServices();
	serviceTimer = setInterval(watchServices, 60_000);
	serviceTimer.unref();
	await models.start();
	log.info("iyye host ready", { router: models.state, web: `http://127.0.0.1:${config.webPort}/` });

	if (process.stdin.isTTY) startOwnerConsole(models, conversations, db, device, commandExtras, log);
	return done;
}

/**
 * Temporary owner console on the host's own terminal. Whoever holds the
 * terminal that started the host is the owner. It goes away once the
 * authenticated web chat (M4) and the scheduler (M7) carry the same work.
 *
 * Chat here uses its own scope ("owner-console") so development turns never
 * mix into the owner's real web-chat conversation, and it bypasses admission
 * and the outbox: replies are printed, not delivered anywhere.
 */
function startOwnerConsole(
	models: ModelManager,
	conversations: PiConversations,
	db: Db,
	device: DeviceSlot,
	commandExtras: CommandExtras,
	log: Logger,
): void {
	const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "iyye> " });
	let current: AbortController | null = null;
	models.onRouterLost(() => current?.abort());
	rl.prompt();
	rl.on("line", async (line) => {
		const text = line.trim();
		rl.pause();
		try {
			if (!text) {
				// nothing
			} else if (isCommand(text)) {
				const r = await handleOwnerCommand(text, { models, db, issuer: "owner_terminal", ...commandExtras });
				process.stdout.write(`${r.reply}\n`);
			} else {
				const model = models.selected("web");
				const lease = model ? await models.acquire(model) : { ok: false, message: "no model selected for web" };
				if (!("release" in lease)) {
					process.stdout.write(`(no reply: ${lease.message})\n`);
				} else {
					current = new AbortController();
					commandExtras.rhythm?.noteOwnerActivity();
					const releaseDevice = await device.acquire("console");
					try {
						const r = await conversations.turn({
							scope: "owner-console",
							view: { kind: "owner", channel: "console" },
							model: lease.model,
							depth: "web",
							text,
							signal: current.signal,
						});
						process.stdout.write(r.ok ? `${r.text}\n` : `(no reply: ${r.reason}: ${r.message})\n`);
					} finally {
						current = null;
						lease.release();
						releaseDevice();
					}
				}
			}
		} catch (err) {
			log.error("console input failed", { error: (err as Error).message });
		}
		rl.resume();
		rl.prompt();
	});
	rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
}

main().then(
	(code) => process.exit(code),
	(err) => {
		process.stderr.write(`fatal: ${(err as Error).stack ?? err}\n`);
		process.exit(1);
	},
);
