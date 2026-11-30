/**
 * protokoll – a running per-turn protocol instead of summarising the whole history at compaction time.
 *
 * - The system prompt asks the model to end every final answer with a <protocol> block.
 * - The block is cut out of the answer and stored as a session entry (shown collapsed).
 * - A final answer without a block triggers one follow-up request with the unchanged context
 *   plus a short instruction, so a prompt cache (e.g. Strata) only has to read the new tokens.
 * - On compaction the summary has three tiers with hard limits:
 *   1. the latest turns stay in full (keepRecentTurns, at most keepRecentPercent of the window);
 *   2. the newest condensed turns: user message verbatim + protocol (detailMaxTokens);
 *   3. everything older as a status (statusMaxTokens): rules, open items and files built from the
 *      protocols without a model, plus a "state of work" the model updates incrementally with the
 *      protocols of turns leaving tier 2. It is stored in the compaction entry and never redone.
 * - Tools: protocol_search finds earlier turns by keywords, protocol_turn returns one in full.
 * - A turn that stopped early (aborted, error, output limit) gets its protocol when the session
 *   continues: the request repeats the last context plus a short instruction, so a prompt cache only
 *   reads the new tokens. Compaction backfills whatever is still missing and shows its progress.
 *
 * Configuration: <agent-dir>/protokoll.json, overridden by <project>/.pi/protokoll.json.
 * Commands: /protokoll [status|show|export [file]|pin N|unpin N|on|off|reload|rebuild|repair]
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, estimateTokens, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	activeRules,
	backfillPrompt,
	buildIndex,
	COMPACT_AFTER_ENTRY,
	COMPACT_ENTRY,
	type CompactAfterData,
	type CompactCounts,
	type CompactEntryData,
	type CompactionPlan,
	type CompactStepData,
	type CutChoice,
	chooseCut,
	clip,
	clipMiddle,
	clipToTokens,
	collectDeadEnds,
	collectPins,
	collectProtocols,
	collectTurns,
	compactDuration,
	compactStatusLine,
	consolidationPrompt,
	contentText,
	currentOpenItems,
	currentSections,
	DEFAULT_CONFIG,
	DISABLED_NOTE,
	decodeRanges,
	diagnosticAppendix,
	ENABLED_NOTE,
	enabledRulesNote,
	encodeRanges,
	extractBlock,
	type FoldState,
	findSections,
	focusNarrative,
	foldInputs,
	foldPrompt,
	foldTargetTokens,
	followUpRequest,
	HINT_MESSAGE,
	hasProtocolKeys,
	hasSystemMessage,
	hideBlocks,
	hintMessage,
	hintTurns,
	hotSections,
	indexBudget,
	indexLine,
	interruptedRequest,
	isNoneItem,
	isOwnCompaction,
	isUnsupportedModelCall,
	LONG_CHAT_NOTE,
	laterOnSameSubject,
	latestFoldState,
	loadConfig,
	lookupTable,
	matchKeyLine,
	narrativeBudget,
	nextOvershoot,
	outdatedNote,
	PIN_ENTRY,
	type PinEntryData,
	type PlainEntry,
	PROGRESS_CHANNEL,
	PROTOCOL_ENTRY,
	type ProgressEvent,
	type ProgressStep,
	type ProjectedMessage,
	type ProtocolConfig,
	type ProtocolEntryData,
	type ProtocolFields,
	parseConsolidation,
	parseModelRef,
	parseSupplement,
	planCompaction,
	progressRequest,
	protocolsWith,
	REBUILD_ENTRY,
	RECALL_ANSWER_TOKENS,
	RECALL_DEFAULT_ITEMS,
	RECALL_ENTRY,
	RECALL_JUDGE_REASONING,
	RECALL_JUDGE_TOKENS,
	RECALL_MAX_ITEMS,
	RECALL_TOOL_ROUNDS,
	type RecallAnswer,
	type RecallEntryData,
	type RecallItem,
	type RecallTotals,
	type RecallTotalsV1,
	type RecallTurnResult,
	readBlock,
	rebuildRequested,
	recallCandidates,
	recallExpected,
	recallJudgePrompt,
	recallJudgeVerdict,
	recallPick,
	recallPreVerdict,
	recallQuestion,
	recallReport,
	recallTotals,
	recallTotalsLine,
	recallVerbatim,
	recallWantsLookup,
	renderStatus,
	renderSummary,
	STATE_ENTRY,
	STATS_LEGEND,
	type StateEntryData,
	SUPPLEMENT_ENTRY,
	type SupplementEntryData,
	SWITCH_MESSAGE,
	searchTurns,
	sectionKnownToBranch,
	serializeTurn,
	sessionState,
	sessionStats,
	shortenPrompt,
	similarity,
	staleSwitchEntries,
	stateSections,
	statsSummary,
	statsTable,
	statsTotalsLines,
	stoppedEarly,
	supplementPrompt,
	suppressedFor,
	switchNoteSeen,
	systemPromptSection,
	TOPIC_MESSAGE,
	type Turn,
	tok,
	topicAutoloadMessage,
	topicAutoloadPicks,
	topicMatches,
	touchedFiles,
	turnHasWork,
	turnTopics,
	turnUserText,
	WORDS_PER_TOKEN,
} from "./core.ts";
import {
	ABSTAIN_ANSWER,
	abstainQuestionPrompt,
	askText,
	factQuestionPrompt,
	formatQuestionFile,
	genUserText,
	MAX_GENERATED_QUESTIONS,
	parseGenerated,
	parseQuestionFile,
	parseResultsReport,
	parseRevision,
	type QuestionResult,
	questionJudgePrompt,
	questionLeaks,
	questionReport,
	questionSummaryLine,
	type RecallQuestion,
	type ReusedAnswers,
	recordOf,
	revisionCheckPrompt,
	sameQuestion,
	termOccurs,
	topicLines,
	updatePairs,
	updateQuestionPrompt,
} from "./questions.ts";

const SECTION_KEY = "session_protocol";
/** The section about how the session works (LONG_CHAT_NOTE), in both modes. */
const CONTEXT_KEY = "session_context";
const TOOL_NAME = "protocol_turn";
const SEARCH_TOOL = "protocol_search";
const READ_TOOL = "protocol_read";
const STATE_TOOL = "protocol_state";
/** Fixed text of the summary around the tiers (header, section titles). */
const SUMMARY_OVERHEAD = 400;
const STATUS_KEY = "protokoll";
/** Widget with the result of the last compaction; Pi redraws the chat after a compaction, which removes notifications. */
const RESULT_KEY = "protokoll-result";

/** Pi cuts widgets after this many lines. */
const MAX_WIDGET_LINES = 10;

type StepState = "wait" | "run" | "ok" | "fail";
interface Step {
	label: string;
	state: StepState;
	note?: string;
	started?: number;
	ended?: number;
	/** Characters received so far (thinking and text). */
	chars: number;
	thinking: boolean;
	/** all characters of every model call of this step, text and thinking apart (kept in the pass entry) */
	textTotal?: number;
	thinkingTotal?: number;
	/** the end of what the model sent so far, for progress bars that show it (see Progress tailChars) */
	tail?: string;
}

/**
 * The last `chars` characters of live model text, whitespace folded so the text rolls as one
 * stream. It is one widget line: Pi's Text component wraps it to the terminal width, and Pi's
 * limit of 10 widget lines counts it once.
 */
export function tailText(text: string, chars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (!flat || chars <= 0) return "";
	return flat.length > chars ? `…${flat.slice(flat.length - chars + 1)}` : flat;
}

/**
 * Progress lines above the editor while the extension waits for the model (compaction,
 * backfill, follow-up). Refreshed every second so prefill time is visible too.
 */
export class Progress {
	private steps: Step[] = [];
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly began = Date.now();
	private readonly ctx: ExtensionContext;
	private readonly title: string;
	/** live line for other extensions (pi-webapp shows it in the browser); nothing is persisted */
	private readonly report?: (line: ProgressStep) => void;
	private closed = false;
	/** characters of live model text shown under the running step (0 = none) */
	private readonly tailChars: number;
	private lastTailRender = 0;
	constructor(ctx: ExtensionContext, title: string, report?: (line: ProgressStep) => void, tailChars = 0) {
		this.ctx = ctx;
		this.title = title;
		this.report = report;
		this.tailChars = tailChars;
	}

	private get visible(): boolean {
		return this.ctx.hasUI && typeof this.ctx.ui.setWidget === "function";
	}

	add(label: string): Step {
		const step: Step = { label, state: "wait", chars: 0, thinking: false };
		this.steps.push(step);
		this.render();
		return step;
	}

	find(label: string): Step | undefined {
		return this.steps.find((s) => s.label === label && s.state === "wait");
	}

	start(step: Step): void {
		step.state = "run";
		step.started = Date.now();
		step.chars = 0;
		step.tail = "";
		if (!this.timer && (this.visible || this.report)) {
			this.timer = setInterval(() => this.render(), 1000);
			this.timer.unref?.();
		}
		this.render();
	}

	update(step: Step, chars: number, thinking: boolean, delta?: string): void {
		let changed = Math.floor(chars / 200) !== Math.floor(step.chars / 200) || thinking !== step.thinking;
		if (this.tailChars > 0 && delta) {
			// a switch between thinking and text starts the visible text afresh
			const base = thinking !== step.thinking ? "" : (step.tail ?? "");
			step.tail = (base + delta).slice(-this.tailChars * 2);
			// at most four repaints a second for the rolling text
			const now = Date.now();
			if (now - this.lastTailRender >= 250) {
				this.lastTailRender = now;
				changed = true;
			}
		}
		if (delta) {
			if (thinking) step.thinkingTotal = (step.thinkingTotal ?? 0) + delta.length;
			else step.textTotal = (step.textTotal ?? 0) + delta.length;
		}
		step.chars = chars;
		step.thinking = thinking;
		if (changed) this.render();
	}

	/** Changes the label of a step, e.g. to say which lookup a running answer just made. */
	relabel(step: Step, label: string): void {
		step.label = label;
		step.tail = "";
		this.render();
	}

	finish(step: Step, ok: boolean, note?: string): void {
		step.state = ok ? "ok" : "fail";
		step.note = note;
		step.ended = Date.now();
		this.render();
	}

	/** Steps that never ran (aborted run) are marked as skipped. */
	skipRest(): void {
		for (const s of this.steps) if (s.state === "wait") s.note = "skipped";
		this.render();
	}

	/** The run in plain data for the session entry: every step with its own wall time. */
	summary(): CompactStepData[] {
		return this.steps.map((s) => ({
			label: s.label,
			state: s.state === "wait" ? "skipped" : s.state === "run" ? "fail" : s.state,
			ms: Math.max(0, (s.ended ?? s.started ?? this.began) - (s.started ?? this.began)),
			...(s.note ? { note: s.note } : s.state === "run" ? { note: "interrupted" } : {}),
			...(s.textTotal ? { textChars: s.textTotal } : {}),
			...(s.thinkingTotal ? { thinkingChars: s.thinkingTotal } : {}),
		}));
	}

	/** Wall time of the whole run so far. */
	elapsed(): number {
		return Math.max(0, Date.now() - this.began);
	}

	close(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		if (this.visible) this.ctx.ui.setWidget(STATUS_KEY, undefined);
		if (!this.closed) {
			this.closed = true;
			this.publish();
		}
	}

	lines(): string[] {
		const secs = (a: number, b: number) => `${Math.max(0, Math.round((b - a) / 1000))} s`;
		const now = Date.now();
		const done = this.steps.filter((s) => s.state === "ok" || s.state === "fail").length;
		const out = [
			`${this.title} · step ${Math.min(done + 1, this.steps.length)}/${this.steps.length} · ${secs(this.began, now)}`,
		];
		// Pi shows at most 10 widget lines: long runs show the steps around the current one
		const running = this.steps.find((s) => s.state === "run");
		const tail = this.tailChars > 0 && running ? tailText(running.tail ?? "", this.tailChars) : "";
		const room = MAX_WIDGET_LINES - 1 - (tail ? 1 : 0);
		let shown = this.steps;
		let before: Step[] = [];
		let after: Step[] = [];
		if (this.steps.length > room) {
			const span = room - 2;
			const cur = this.steps.findIndex((s) => s.state === "wait" || s.state === "run");
			const at = cur < 0 ? this.steps.length : cur;
			const start = Math.max(0, Math.min(at - 2, this.steps.length - span));
			before = this.steps.slice(0, start);
			shown = this.steps.slice(start, start + span);
			after = this.steps.slice(start + span);
		}
		if (before.length) {
			const failed = before.filter((s) => s.state === "fail").length;
			out.push(`  ✓ ${before.length} done${failed ? `, ${failed} of them failed` : ""}`);
		}
		for (const s of shown) {
			if (s.state === "wait") out.push(`  · ${s.label}${s.note ? ` (${s.note})` : ""}`);
			else if (s.state === "run") {
				const phase =
					s.chars === 0
						? "reading context"
						: `${s.thinking ? "thinking" : "writing"} ≈ ${Math.round(s.chars / 3.5)} tokens`;
				out.push(`  ▸ ${s.label} · ${phase} · ${secs(s.started ?? now, now)}`);
				if (s === running && tail) out.push(`    │ ${tail}`);
			} else {
				const mark = s.state === "ok" ? "✓" : "✗";
				out.push(`  ${mark} ${s.label}${s.note ? ` – ${s.note}` : ""} · ${secs(s.started ?? now, s.ended ?? now)}`);
			}
		}
		if (after.length) out.push(`  · ${after.length} more`);
		return out;
	}

	render(): void {
		if (this.visible) this.ctx.ui.setWidget(STATUS_KEY, this.lines());
		this.publish();
	}

	/** Current step as plain data for the shared bus. Runs without a console UI too. */
	private publish(): void {
		if (!this.report) return;
		const done = this.steps.filter((s) => s.state === "ok" || s.state === "fail").length;
		const current = this.steps.find((s) => s.state === "run") ?? this.steps.find((s) => s.state === "wait");
		const now = Date.now();
		this.report({
			version: 1,
			session: this.ctx.sessionManager.getSessionId(),
			title: this.title,
			step: Math.min(done + 1, this.steps.length),
			steps: this.steps.length,
			label: current?.label ?? "",
			state: current?.state ?? (this.steps.length > 0 && done >= this.steps.length ? "ok" : "wait"),
			ms: this.elapsed(),
			// every step as the console shows it: state, own time, what the model has sent so far
			lines: this.steps.map((s) => ({
				label: s.label,
				state: s.state,
				ms:
					s.started === undefined && s.ended === undefined
						? null
						: Math.max(0, (s.ended ?? now) - (s.started ?? this.began)),
				chars: s.chars,
				thinking: s.thinking,
				...(s.note ? { note: s.note } : {}),
			})),
			closed: this.closed,
		});
	}
}

interface ModelReply {
	text?: string;
	error?: string;
	/** True when the answer hit the output limit (a block in it may be cut off). */
	truncated?: boolean;
	/** True when the model called a tool instead of (or besides) writing text. */
	toolCall?: boolean;
	/** The whole assistant message (to continue the exchange after a misplaced tool call). */
	message?: { content?: unknown };
	/** True when the provider cannot serve this kind of request at all (Cursor), so the caller must not retry another way. */
	unsupportedProvider?: boolean;
}

/** Why a reply carried no usable block, in words for the user. */
function failureReason(reply: ModelReply, signal?: AbortSignal): string {
	if (reply.error !== undefined) {
		const timeout = signal?.aborted && String(signal.reason ?? "").includes("Timeout");
		return timeout ? "time limit reached (followUpTimeoutMs)" : `error: ${reply.error}`;
	}
	if (reply.truncated) return "output limit reached, thinking counts against it (raise followUpMaxTokens)";
	if (reply.toolCall && !reply.text) return "the model called a tool instead of writing the block";
	return "the answer contained no block";
}

/** Why this extension cannot make one of its own model requests right now. */
type BlockedModel = "no-model" | "cursor" | "aux-cursor" | "aux-malformed" | "aux-missing";

/** Notices already shown: one per session and cause, so a blocked provider stays quiet. */
const shownNotices = new Set<string>();

function warnOnce(ctx: ExtensionContext, cause: string, text: string): void {
	const key = `${ctx.sessionManager.getSessionId()}|${cause}`;
	if (shownNotices.has(key)) return;
	shownNotices.add(key);
	ctx.ui.notify(text, "warning");
}

/** One understandable sentence about a blocked request, with the way out. */
function blockedNotice(blocked: BlockedModel, reference: string): string {
	if (blocked === "cursor")
		return 'protokoll: automatic model requests are unavailable with Cursor. Set "auxiliaryModel" in protokoll.json to use a different model for protocol generation.';
	if (blocked === "aux-cursor")
		return `protokoll: the auxiliary model "${reference}" is a Cursor model, which cannot serve these requests either. Choose a different "auxiliaryModel" in protokoll.json.`;
	if (blocked === "aux-malformed")
		return `protokoll: auxiliaryModel "${reference}" is not "provider/model" – protocol requests are skipped.`;
	return `protokoll: auxiliaryModel "${reference}" is not a known model – protocol requests are skipped, the session model is not used instead.`;
}

/**
 * Which model this extension's own requests (follow-up, backfill, state review, repair) go to:
 * `auxiliaryModel` when configured, otherwise the model of the session. The model of the normal chat
 * is never touched. A Cursor model is reported instead of called: the direct request has no session
 * mapping there, and the raw provider exception would otherwise return on every turn.
 */
export function resolveProtocolModel(
	ctx: ExtensionContext,
	reference: string,
): { model?: NonNullable<ExtensionContext["model"]>; blocked?: BlockedModel } {
	if (reference) {
		const ref = parseModelRef(reference);
		if (!ref) return { blocked: "aux-malformed" };
		const found = ctx.modelRegistry.find(ref.provider, ref.id);
		if (!found) return { blocked: "aux-missing" };
		if (isUnsupportedModelCall(found)) return { blocked: "aux-cursor" };
		return { model: found as NonNullable<ExtensionContext["model"]> };
	}
	const model = ctx.model;
	if (!model) return { blocked: "no-model" };
	if (isUnsupportedModelCall(model)) return { blocked: "cursor" };
	return { model };
}

/** The same, plus the one-time notice for the user. Guards and requests both call this. */
export function protocolModel(ctx: ExtensionContext, reference: string) {
	const choice = resolveProtocolModel(ctx, reference);
	if (choice.blocked && choice.blocked !== "no-model")
		warnOnce(ctx, `${choice.blocked}|${reference}`, blockedNotice(choice.blocked, reference));
	return choice;
}

/** One request; streams when the provider allows it, so the progress shows tokens as they come. */
async function callModel(
	ctx: ExtensionContext,
	config: Pick<ProtocolConfig, "auxiliaryModel">,
	context: { messages: unknown[]; tools?: unknown[] },
	options: Record<string, unknown>,
	progress?: { bar: Progress; step: Step },
): Promise<ModelReply> {
	const choice = protocolModel(ctx, config.auxiliaryModel);
	const model = choice.model;
	if (!model) {
		const blocked = choice.blocked === "cursor" || choice.blocked === "aux-cursor";
		return {
			error: blocked
				? "the provider cannot serve these requests (Cursor)"
				: `no usable model for protocol requests (${choice.blocked})`,
			unsupportedProvider: blocked,
		};
	}
	try {
		const stream = ctx.modelRegistry.streamSimple(model, context as never, options as never) as unknown as {
			result(): Promise<{ content?: unknown; stopReason?: string; errorMessage?: string }>;
			[Symbol.asyncIterator]?: () => AsyncIterator<{ type: string; delta?: string }>;
		};
		if (progress && typeof stream[Symbol.asyncIterator] === "function") {
			let chars = 0;
			for await (const ev of stream as unknown as AsyncIterable<{ type: string; delta?: string }>) {
				if (typeof ev.delta === "string" && ev.type.endsWith("_delta")) {
					chars += ev.delta.length;
					progress.bar.update(progress.step, chars, ev.type === "thinking_delta", ev.delta);
				}
			}
		}
		const response = await stream.result();
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			return { error: response.errorMessage ?? response.stopReason };
		}
		const toolCall =
			Array.isArray(response.content) &&
			(response.content as { type?: string }[]).some((b) => b?.type === "toolCall");
		return {
			text: contentText(response.content).trim(),
			truncated: response.stopReason === "length",
			toolCall,
			message: response,
		};
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** 213621 -> "213,621" (thousands separator independent of the system locale). */
function fmt(n: number): string {
	return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Writes the thinking level into an OpenAI-compatible request body; other APIs stay untouched. */
export function forceThinkingLevel(payload: unknown, model: { api?: string }, level: string): unknown {
	if (model.api !== "openai-completions" || !payload || typeof payload !== "object") return undefined;
	const body = { ...(payload as Record<string, unknown>) };
	if (level === "off") {
		body.reasoning_effort = "none";
		const kwargs = body.chat_template_kwargs;
		body.chat_template_kwargs = {
			...(kwargs && typeof kwargs === "object" ? (kwargs as Record<string, unknown>) : {}),
			enable_thinking: false,
		};
	} else {
		body.reasoning_effort = level;
	}
	return body;
}

/**
 * Where a `--file` argument points: `~` and `~/…` mean the home folder (the shell does not expand
 * them inside a Pi command), anything relative is relative to the session's working directory.
 */
export function outputPath(name: string, cwd: string): string {
	const trimmed = name.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
	return isAbsolute(trimmed) ? trimmed : join(cwd, trimmed);
}

export default function protokoll(pi: ExtensionAPI) {
	let config: ProtocolConfig = { ...DEFAULT_CONFIG };
	let enabled = config.enabled;
	/** Hard off (`/protokoll off --strip`): section and tools really go; soft off keeps both in place. */
	let strip = false;
	/** Block found in an answer of the current run, waiting for the end of the run. */
	let pending = new Map<string, { fields: ProtocolFields; raw: string; lenient?: ProtocolEntryData["lenient"] }>();
	/** a leniently read block was reported in this session */
	let lenientNoted = false;
	/** Reads a block body; notes once per session when it had to be read leniently. */
	const readProtocol = (body: string, ctx: ExtensionContext) => {
		const r = readBlock(body);
		if (!r) return undefined;
		const lenient =
			r.level > 0 && r.spelling && r.example !== undefined
				? { level: r.level, spelling: r.spelling, example: r.example }
				: undefined;
		if (lenient && !lenientNoted) {
			lenientNoted = true;
			ctx.ui.notify(
				`protokoll: block read leniently (${lenient.spelling}: ${JSON.stringify(lenient.example)}) – stored normally; /protokoll stats counts these`,
				"info",
			);
		}
		return { fields: r.fields, ...(lenient ? { lenient } : {}) };
	};
	const firstLine = (text: string) => {
		const line = text.split(/\r?\n/).find((l) => l.trim()) ?? "";
		return JSON.stringify(line.trim().slice(0, 80));
	};
	/** an unreadable block was reported in this session (once is enough to see the format drift) */
	let unreadableNoted = false;
	/** Reason of the last failed backfill, shown to the user. */
	let lastFailure = "";
	/** Messages of the running compaction, shown again after Pi has redrawn the chat. */
	let compactNotes: string[] = [];

	/** A notification during compaction: shown now and kept for the result widget. */
	const compactNote = (ctx: ExtensionContext, text: string, level: "info" | "warning") => {
		const plain = text.replace(/^protokoll:\s*/, "");
		compactNotes.push(level === "warning" ? `⚠ ${plain}` : plain);
		ctx.ui.notify(text, level);
	};

	const showResult = (ctx: ExtensionContext, lines: string[] | undefined) => {
		if (!ctx.hasUI || typeof ctx.ui.setWidget !== "function") return;
		const fitted =
			lines && lines.length > MAX_WIDGET_LINES
				? [...lines.slice(0, MAX_WIDGET_LINES - 1), `  … ${lines.length - MAX_WIDGET_LINES + 1} more lines`]
				: lines;
		ctx.ui.setWidget(RESULT_KEY, fitted);
	};

	const plainBranch = (ctx: ExtensionContext): PlainEntry[] =>
		ctx.sessionManager.getBranch() as unknown as PlainEntry[];

	const entryTokens = (e: PlainEntry): number => {
		if (e.type === "message" && e.message) return estimateTokens(e.message as never);
		if (e.type === "custom_message") return Math.ceil(contentText((e as { content?: unknown }).content).length / 4);
		return 0;
	};

	const reload = (ctx: ExtensionContext) => {
		const loaded = loadConfig(getAgentDir(), ctx.cwd);
		config = loaded.config;
		for (const w of loaded.warnings) ctx.ui.notify(`protokoll: ${w}`, "warning");
		const state = sessionState(plainBranch(ctx), config.enabled);
		enabled = state.enabled;
		strip = state.strip;
		refreshCompacted(ctx);
		syncTool();
	};

	/** The fixed text of the section. It must never change afterwards: every edit costs all running sessions their prefix cache once. */
	const sectionText = () => systemPromptSection(config);

	/** Sections the model currently has in its prompt. */
	const projectedMessages = (ctx: ExtensionContext): ProjectedMessage[] =>
		ctx.sessionManager.buildSessionProjection().messages as ProjectedMessage[];

	/**
	 * The tools stay declared while the protocol is on or softly off, so switching does not touch the
	 * prompt; only `--strip` takes them out.
	 */
	/**
	 * The lookup tools are declared only once the branch holds a compaction. Before that every turn is
	 * still in the context, so there is nothing to look up; a model that sees the tools anyway may
	 * start probing them (one reported session counted `protocol_turn(1)`, `(2)`, `(3)` … for 35
	 * rounds). A compaction rewrites the context anyway, so declaring them then costs no extra cache.
	 */
	let compacted = false;
	const refreshCompacted = (ctx: ExtensionContext) => {
		compacted = plainBranch(ctx).some((e) => e.type === "compaction");
	};

	const syncTool = () => {
		const declared = (enabled || !strip) && compacted;
		const want = new Map([
			[TOOL_NAME, declared && config.lookupTool],
			[READ_TOOL, declared && config.lookupTool],
			[SEARCH_TOOL, declared && config.searchTool],
			[STATE_TOOL, declared && config.topicFocus && config.stateOfWork],
		]);
		const active = pi.getActiveTools();
		let next = active.filter((t) => want.get(t) !== false);
		for (const [name, on] of want) if (on && !next.includes(name)) next = [...next, name];
		if (next.length !== active.length || next.some((t, i) => t !== active[i])) pi.setActiveTools(next);
	};

	// ------------------------------------------------------------------ lifecycle

	pi.on("session_start", async (_event, ctx) => {
		pending = new Map();
		unreadableNoted = false;
		lenientNoted = false;
		reload(ctx);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		pending = new Map();
		// /tree can move to a branch where /protokoll on|off was set differently
		const state = sessionState(plainBranch(ctx), config.enabled);
		const hadCompaction = compacted;
		refreshCompacted(ctx);
		if (state.enabled !== enabled || state.strip !== strip || compacted !== hadCompaction) {
			enabled = state.enabled;
			strip = state.strip;
			syncTool();
		}
		showResult(ctx, undefined);

		// how the session works and when to look things up: in both modes while the extension is on; a soft
		// off keeps the text the model already has (cache), a strip takes it out with the tools
		{
			const projected = projectedMessages(ctx);
			const sections = currentSections(projected);
			const had = sections[CONTEXT_KEY] !== undefined;
			// a session that ran without the extension keeps its prefix when it is switched on mid-way (the
			// rules come as a message then); everything else gets the note: the first run of a session, a
			// session that already had it, and one the extension already worked in (an update or a mode
			// switch changes the prompt once anyway)
			const welcome =
				had ||
				!hasSystemMessage(projected) ||
				sectionKnownToBranch(plainBranch(ctx), CONTEXT_KEY) ||
				collectProtocols(plainBranch(ctx)).size > 0;
			if ((enabled && welcome) || (had && !strip)) event.systemPromptOptions.sections[CONTEXT_KEY] = LONG_CHAT_NOTE;
			else delete event.systemPromptOptions.sections[CONTEXT_KEY];
		}

		if (!config.inline) {
			// afterwards-only mode: the model never reads anything about the protocol format. The block is
			// requested after the final answer (agent_before_settle), so no format section and no switch notes.
			delete event.systemPromptOptions.sections[SECTION_KEY];
			return;
		}

		const section = sectionText();
		const projected = projectedMessages(ctx);
		const inPrompt = currentSections(projected)[SECTION_KEY] !== undefined;
		const head = hasSystemMessage(projected);
		// a section the model already read once belongs back in the prompt; one it never had stays out
		const known = sectionKnownToBranch(plainBranch(ctx), SECTION_KEY);
		if (enabled) {
			// The section is where the model can read it, the prompt is being built from scratch (first
			// run of the session), or the model read it once and only lost it to a strip: put it in the prompt.
			if (inPrompt || !head || known) event.systemPromptOptions.sections[SECTION_KEY] = section;
			else {
				// The session ran without the section. Keeping the prefix as it is matters more than
				// having the rules in the prompt, so they come once as a message at this point.
				delete event.systemPromptOptions.sections[SECTION_KEY];
				if (!switchNoteSeen(projected, true))
					return {
						message: {
							customType: SWITCH_MESSAGE,
							content: enabledRulesNote(section),
							display: true,
							details: { enabled: true },
						},
					};
			}
		} else if (inPrompt && !strip && switchNoteSeen(projected, false)) {
			// soft off: the prompt keeps the exact text the model already has (no patch, cache stays),
			// which works only while the withdrawal is still in the context
			event.systemPromptOptions.sections[SECTION_KEY] = section;
		} else delete event.systemPromptOptions.sections[SECTION_KEY];
	});

	/**
	 * topicAutoload: a user message that names a topic shown only as one line in the session protocol
	 * gets that topic's full state as a message right after it. The message stays in the session, so
	 * nothing earlier in the context changes (prefix cache); each topic at most once between two
	 * compactions. Runs after the handler above, which has updated `enabled` and `compacted`.
	 */
	pi.on("before_agent_start", async (event, ctx) => {
		if (!enabled || !compacted || event.messageType !== "user") return;
		if (!config.topicFocus || !config.topicAutoload || !config.stateOfWork) return;
		const branch = plainBranch(ctx);
		const state = latestFoldState(branch, branch.length);
		if (!state?.cold?.length) return;
		// topics already loaded since the last compaction
		let last = -1;
		branch.forEach((e, i) => {
			if (e.type === "compaction") last = i;
		});
		const loaded = new Set<string>();
		for (const e of branch.slice(last + 1)) {
			const d = (e as PlainEntry & { details?: { topics?: unknown } }).details;
			if (e.type === "custom_message" && e.customType === TOPIC_MESSAGE && Array.isArray(d?.topics))
				for (const t of d.topics) if (typeof t === "string") loaded.add(t);
		}
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		// topics the model called unhelpful for a similar message are not offered again for it
		const deadTopics = suppressedFor(event.prompt, collectDeadEnds(turns, protocols)).topics;
		for (const sec of stateSections(state.narrative).sections)
			if (deadTopics.some((t) => topicMatches(sec.name, t))) loaded.add(sec.name);
		const tagsOfTurn = (n: number): string[] => {
			const t = turns[n - 1];
			const f = t ? protocols.get(t.userEntryId)?.fields : undefined;
			return [...(f?.tags ?? []), ...(f?.topic ?? [])];
		};
		const picks = topicAutoloadPicks(
			event.prompt,
			state.narrative,
			state.cold,
			tagsOfTurn,
			loaded,
			config.topicAutoloadMax,
		);
		if (!picks.length) return;
		return {
			message: {
				customType: TOPIC_MESSAGE,
				content: topicAutoloadMessage(picks.map((p) => p.section)),
				display: true,
				details: { topics: picks.map((p) => p.section.name), scores: picks.map((p) => p.score) },
			},
		};
	});

	/**
	 * lookupHints: one line per earlier turn that the user message may concern and that is no longer in
	 * the context (older than the detail tier of the last compaction), as a message after the user
	 * message. Append-only (prefix cache); each turn at most once between two compactions.
	 */
	pi.on("before_agent_start", async (event, ctx) => {
		if (!enabled || !compacted || event.messageType !== "user" || !config.lookupHints) return;
		const branch = plainBranch(ctx);
		let at = -1;
		branch.forEach((e, i) => {
			if (e.type === "compaction") at = i;
		});
		if (at < 0) return;
		const cmp = branch[at] as PlainEntry & {
			firstKeptEntryId?: string;
			details?: { protokoll?: boolean; detailTurns?: number };
		};
		const firstKept = branch.findIndex((e) => e.id === cmp.firstKeptEntryId);
		const turns = collectTurns(branch);
		const condensed = turns.filter((t) => t.index < (firstKept < 0 ? at : firstKept));
		// the newest condensed turns stand in the summary in detail, pinned ones in full
		const inDetail = cmp.details?.protokoll ? (cmp.details.detailTurns ?? 0) : 0;
		const pins = collectPins(branch);
		const eligible = new Set(
			condensed
				.slice(0, Math.max(0, condensed.length - inDetail))
				.filter((t) => !pins.has(t.userEntryId))
				.map((t) => t.number),
		);
		const hinted = new Set<number>();
		for (const e of branch.slice(at + 1)) {
			const d = (e as PlainEntry & { details?: { turns?: unknown } }).details;
			if (e.type === "custom_message" && e.customType === HINT_MESSAGE && Array.isArray(d?.turns))
				for (const n of d.turns) if (typeof n === "number") hinted.add(n);
		}
		const protocols = collectProtocols(branch);
		// turns the model called unhelpful for a similar message are not suggested again for it
		for (const n of suppressedFor(event.prompt, collectDeadEnds(turns, protocols)).turns) hinted.add(n);
		const hits = hintTurns(event.prompt, turns, protocols, eligible, hinted, config.lookupHintsMax);
		if (!hits.length) return;
		const lines = hits.map(({ turn }) => {
			const later = config.outdatedNotes ? laterOnSameSubject(turn, turns, protocols, 3) : [];
			const note = later.length ? ` (later on the same subject: ${later.map((n) => `T${n}`).join(", ")})` : "";
			return `${indexLine(turn, protocols.get(turn.userEntryId), 140)}${note}`;
		});
		return {
			message: {
				customType: HINT_MESSAGE,
				content: hintMessage(lines),
				display: true,
				details: { turns: hits.map((h) => h.turn.number), scores: hits.map((h) => h.score) },
			},
		};
	});

	/**
	 * interruptedProtocol "next-turn": protocols for earlier turns that stopped early, written at the
	 * end of the following turn while its answer is read. Newest first, each with the context up to and
	 * including that turn, so every request is a prefix of the one before and comes from the cache.
	 * A turn whose context is gone (compacted) or whose request fails is left to the next compaction.
	 */
	async function backfillInterrupted(
		ctx: ExtensionContext,
		turns: Turn[],
		current: Turn,
		stored: Map<string, ProtocolEntryData>,
		drafts: ProtocolEntryData[],
	): Promise<ProtocolEntryData[]> {
		const out: ProtocolEntryData[] = [];
		const candidates = turns
			.filter(
				(t) =>
					t.userEntryId !== current.userEntryId &&
					!stored.has(t.userEntryId) &&
					!drafts.some((d) => d.userEntryId === t.userEntryId) &&
					turnHasWork(t) &&
					stoppedEarly(t),
			)
			.sort((x, y) => y.number - x.number)
			.slice(0, config.backfillMaxPerCompaction);
		if (!candidates.length) return out;
		const bar = new Progress(ctx, "protokoll");
		try {
			for (const turn of candidates) {
				const step = bar.add(`turn ${turn.number} was interrupted – writing its protocol`);
				const data = await backfillByPrefix(
					ctx,
					turn,
					interruptedRequest(config),
					AbortSignal.timeout(config.followUpTimeoutMs),
					{ bar, step },
					turn,
				);
				if (data) {
					out.push(data);
					bar.finish(step, true);
				} else {
					// marked so that later turns do not ask again; compaction retries it
					out.push({ version: 1, userEntryId: turn.userEntryId, turn: turn.number, source: "missing" });
					bar.finish(step, false, `${lastFailure} – retried at the next compaction`);
				}
			}
		} finally {
			bar.close();
		}
		return out;
	}

	/**
	 * The chat context up to and including `turn`, as the model saw it when that turn ended; undefined
	 * when the turn is no longer in the context (an earlier compaction summarized it).
	 */
	function contextUpTo(ctx: ExtensionContext, turn: Turn): unknown[] | undefined {
		const projection = ctx.sessionManager.buildSessionProjection();
		const ids = new Set(turn.entries.map((e) => e.id));
		let cut = -1;
		projection.entries.forEach((e, i) => {
			if (ids.has(e.sourceEntry.id) && e.messages.length) cut = i;
		});
		if (cut < 0) return undefined;
		return convertToLlm(projection.entries.slice(0, cut + 1).flatMap((e) => e.messages));
	}

	/**
	 * Protocol for a turn from the chat context plus one instruction. For the LAST turn the request
	 * starts with exactly what the model saw last; with `upTo` it is cut after that earlier turn, so the
	 * model sees nothing later. Either way it is a prefix of what the cache holds.
	 */
	async function backfillByPrefix(
		ctx: ExtensionContext,
		turn: Turn,
		instruction: string,
		signal: AbortSignal | undefined,
		progress?: { bar: Progress; step: Step },
		upTo?: Turn,
	): Promise<ProtocolEntryData | undefined> {
		if (progress) progress.bar.start(progress.step);
		let messages: unknown[];
		try {
			const context = upTo
				? contextUpTo(ctx, upTo)
				: convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
			if (!context) {
				lastFailure = "turn no longer in the context";
				return undefined;
			}
			messages = [...context, { role: "user" as const, content: instruction, timestamp: Date.now() }];
		} catch {
			return undefined;
		}
		const reply = await askWithChatContext(ctx, messages, signal, progress);
		const entry = reply.text && !reply.truncated ? toEntry(turn, reply.text, ctx) : undefined;
		if (!entry) lastFailure = failureReason(reply, signal);
		return entry;
	}

	/** Protocol for an earlier turn from its transcript (no conversation context needed). */
	async function backfillByTranscript(
		ctx: ExtensionContext,
		turn: Turn,
		signal: AbortSignal | undefined,
		progress?: { bar: Progress; step: Step },
	): Promise<ProtocolEntryData | undefined> {
		if (progress) progress.bar.start(progress.step);
		const transcript = clipMiddle(
			serializeTurn(turn.entries, 1500, 6000),
			config.backfillTranscriptTokens,
			`middle of the turn left out`,
		);
		const reply = await callModel(
			ctx,
			config,
			{
				messages: [
					{ role: "user", content: backfillPrompt(config, turn.number, transcript), timestamp: Date.now() },
				],
			},
			{ maxTokens: config.backfillMaxTokens, ...(signal ? { signal } : {}), ...reasoningOption() },
			progress,
		);
		const entry = reply.text && !reply.truncated ? toEntry(turn, reply.text, ctx) : undefined;
		if (!entry) lastFailure = failureReason(reply, signal);
		return entry;
	}

	/** How often a misplaced tool call is answered with "no tools now" before giving up. */
	const TOOL_REDIRECTS = 2;

	/**
	 * A request that repeats the chat context. The tools stay declared (removing them would change
	 * the prompt prefix and miss the cache), so the model may call one out of habit. Such a call is
	 * not executed: it is answered with a tool result saying that tools are unavailable right now,
	 * and the model is asked again. The prefix stays identical, only the new messages are read.
	 */
	async function askWithChatContext(
		ctx: ExtensionContext,
		messages: unknown[],
		signal: AbortSignal | undefined,
		progress?: { bar: Progress; step: Step },
	): Promise<ModelReply> {
		let current = messages;
		for (let attempt = 0; ; attempt++) {
			const reply = await callModel(
				ctx,
				config,
				{ messages: current },
				{ maxTokens: config.followUpMaxTokens, ...(signal ? { signal } : {}), ...chatReasoningOption() },
				progress,
			);
			const body = reply.text ? extractBlock(reply.text, config.tag).body : undefined;
			const hasBlock = body !== undefined && hasProtocolKeys(body);
			if (!reply.toolCall || hasBlock || reply.error !== undefined || attempt >= TOOL_REDIRECTS) return reply;
			const calls = ((reply.message?.content as { type?: string; id?: string; name?: string }[]) ?? []).filter(
				(b) => b?.type === "toolCall",
			);
			if (progress) progress.step.label += " · Werkzeugaufruf abgewiesen";
			current = [
				...current,
				reply.message,
				...calls.map((c) => ({
					role: "toolResult" as const,
					toolCallId: c.id ?? "",
					toolName: c.name ?? "",
					content: [
						{
							type: "text",
							text: `Tools are not available right now and nothing was executed. Write only the <${config.tag}> block as plain text, nothing else.`,
						},
					],
					isError: true,
					timestamp: Date.now(),
				})),
			];
		}
	}

	/**
	 * The protocol in a reply to one of the extension's own protocol requests: the tagged block, or –
	 * since the model was asked for nothing else and sometimes drops the tags – a bare reply whose
	 * first line is already a protocol key. Prose is never read as a protocol.
	 */
	function protocolText(text: string): string | undefined {
		const { body } = extractBlock(text, config.tag);
		if (body !== undefined) return body;
		const first = text.split(/\r?\n/).find((l) => l.trim()) ?? "";
		return matchKeyLine(first) ? text : undefined;
	}

	function toEntry(turn: Turn, text: string, ctx: ExtensionContext): ProtocolEntryData | undefined {
		const usable = protocolText(text);
		if (usable === undefined) return undefined;
		const read = readProtocol(usable, ctx);
		if (!read || (read.fields.result.length === 0 && read.fields.decision.length === 0)) return undefined;
		return {
			version: 1,
			userEntryId: turn.userEntryId,
			turn: turn.number,
			source: "backfill",
			...read,
			raw: usable,
		};
	}

	// cut the block out of the answer
	pi.on("message_end", async (event, ctx) => {
		if (!enabled) return;
		const message = event.message;
		if (message.role !== "assistant") return;
		const parts = message.content;
		for (let i = parts.length - 1; i >= 0; i--) {
			const part = parts[i];
			if (part.type !== "text") continue;
			const { body, rest } = extractBlock(part.text, config.tag);
			if (body === undefined) continue;
			if (!hasProtocolKeys(body)) {
				// a block whose keys cannot be read: the TUI hides it anyway, so take it out of the stored
				// answer too (otherwise RPC/print consumers get it raw); the turn then counts as without a
				// protocol and the follow-up asks for it again
				if (!unreadableNoted) {
					unreadableNoted = true;
					ctx.ui.notify(
						`protokoll: found a <${config.tag}> block whose keys could not be read${config.strip ? " – removed from the answer" : ""}, the turn counts as without a protocol. First line: ${firstLine(body)}`,
						"warning",
					);
				}
				if (!config.strip) return;
				const content = [...parts];
				content[i] = { ...part, text: rest };
				return { message: { ...message, content } };
			}
			const read = readProtocol(body, ctx);
			// keyed by the running turn: a run can span several turns (queued follow-up messages)
			const turn = collectTurns(plainBranch(ctx)).at(-1);
			if (read && turn) pending.set(turn.userEntryId, { ...read, raw: body });
			if (!config.strip) return;
			const content = [...parts];
			content[i] = { ...part, text: rest };
			return { message: { ...message, content } };
		}
	});

	// store the block, or ask for it once
	pi.on("agent_before_settle", async (event, ctx) => {
		// a compaction keeps the prompt (Pi copies the system message onto its entry) but can cut away a
		// switch note, so notes that now contradict the state go out of the context here
		const edits = staleSwitchEntries(plainBranch(ctx), { enabled, strip: strip || !config.inline }).map((id) => ({
			type: "context_edit" as const,
			targetId: id,
			replacement: null,
		}));
		if (!enabled) return edits.length ? { entries: [...event.entries, ...edits] } : undefined;
		const branch = plainBranch(ctx);
		const turns = collectTurns(branch);
		const stored = collectProtocols(branch);
		const drafts: ProtocolEntryData[] = [];
		// blocks found during the run, one per turn
		for (const t of turns) {
			const block = pending.get(t.userEntryId);
			if (block && !stored.get(t.userEntryId)?.fields) {
				drafts.push({ version: 1, userEntryId: t.userEntryId, turn: t.number, source: "inline", ...block });
			}
		}
		pending = new Map();

		const turn = turns[turns.length - 1];
		const last = event.context.contextMessages[event.context.contextMessages.length - 1];
		const finished = event.outcome === "completed" && last?.role === "assistant" && last.stopReason === "stop";
		if (
			turn &&
			finished &&
			!stored.get(turn.userEntryId)?.fields &&
			!drafts.some((d) => d.userEntryId === turn.userEntryId)
		) {
			drafts.push(
				(config.followUp || !config.inline) && protocolModel(ctx, config.auxiliaryModel).model
					? await followUp(event.context.llmMessages, turn, ctx)
					: { version: 1, userEntryId: turn.userEntryId, turn: turn.number, source: "missing" },
			);
		}
		if (turn && finished && config.backfill && config.interruptedProtocol === "next-turn") {
			drafts.push(...(await backfillInterrupted(ctx, turns, turn, stored, drafts)));
		}
		if (!drafts.length && !edits.length) return;
		return {
			entries: [
				...event.entries,
				...drafts.map((data) => ({ type: "custom" as const, customType: PROTOCOL_ENTRY, data })),
				...edits,
			],
		};
	});

	async function followUp(llmMessages: unknown[], turn: Turn, ctx: ExtensionContext): Promise<ProtocolEntryData> {
		const base = { version: 1 as const, userEntryId: turn.userEntryId, turn: turn.number };
		const { model } = protocolModel(ctx, config.auxiliaryModel);
		if (!model) return { ...base, source: "missing" };
		const bar = new Progress(ctx, "protokoll");
		const step = bar.add(`turn ${turn.number}: block missing – asking for it`);
		bar.start(step);
		try {
			const signals = [AbortSignal.timeout(config.followUpTimeoutMs)];
			if (ctx.signal) signals.push(ctx.signal);
			const signal = AbortSignal.any(signals);
			const messages = [
				...(llmMessages as never[]),
				{ role: "user" as const, content: followUpRequest(config), timestamp: Date.now() },
			];
			const reply = await askWithChatContext(ctx, messages, signal, { bar, step });
			if (reply.error !== undefined) {
				bar.finish(step, false, reply.error);
				ctx.ui.notify(`protokoll: follow-up request failed (${reply.error})`, "warning");
				return { ...base, source: "missing" };
			}
			const text = reply.text ?? "";
			const usable = protocolText(text);
			const read = usable === undefined ? undefined : readProtocol(usable, ctx);
			if (
				!reply.truncated &&
				usable !== undefined &&
				read &&
				(read.fields.result.length > 0 || read.fields.decision.length > 0)
			) {
				bar.finish(step, true);
				return { ...base, source: "followup", ...read, raw: usable };
			}
			const reason = failureReason(reply, signal);
			// the model ignored the request: write the block from the transcript right away
			// (no chat context, so no tools to call and no habit of continuing the task)
			if (!signal.aborted) {
				step.label = `turn ${turn.number}: protocol from the transcript (${reason})`;
				const data = await backfillByTranscript(ctx, turn, signal, { bar, step });
				if (data) {
					bar.finish(step, true);
					return data;
				}
			}
			bar.finish(step, false, reason);
			ctx.ui.notify(
				`protokoll: turn ${turn.number} has no protocol (${reason}; transcript: ${lastFailure}) – next attempt at compaction`,
				"warning",
			);
			return { ...base, source: "missing" };
		} catch (error) {
			ctx.ui.notify(
				`protokoll: follow-up request failed (${error instanceof Error ? error.message : String(error)})`,
				"warning",
			);
			return { ...base, source: "missing" };
		} finally {
			bar.close();
		}
	}

	// ------------------------------------------------------------------ compaction

	/**
	 * Thinking level of the extension's own requests. Pi passes a level only when models.json
	 * declares reasoning support, and "off" only through thinkingLevelMap; without that the server
	 * uses its default (for Qwen templates: long thinking). So for OpenAI-compatible servers the
	 * level is also written into the request itself: reasoning_effort, and for "off" additionally
	 * chat_template_kwargs.enable_thinking=false (vLLM, llama.cpp, Strata).
	 */
	/**
	 * Requests that repeat the chat context (follow-up, backfill of the last turn) must look exactly
	 * like the chat's own requests up to the new instruction, or the server cannot reuse its cache.
	 * Chat templates such as Qwen's write the thinking level into the start of the system prompt, so
	 * these requests use the chat's thinking level unchanged, the same way Pi's agent passes it.
	 */
	function chatReasoningOption() {
		// a different model has no chat cache to protect, so its own thinking level applies
		if (config.auxiliaryModel) return reasoningOption();
		const level = pi.getThinkingLevel();
		return level === "off" ? {} : { reasoning: level };
	}

	function reasoningOption(level: ProtocolConfig["followUpReasoning"] = config.followUpReasoning) {
		return {
			...(level === "off" ? {} : { reasoning: level }),
			onPayload: (payload: unknown, model: { api?: string }) => forceThinkingLevel(payload, model, level),
		};
	}

	/** One plain model request; undefined on error, abort or an empty answer. */
	async function ask(
		ctx: ExtensionContext,
		prompt: string,
		maxTokens: number,
		signal?: AbortSignal,
		progress?: { bar: Progress; step: Step },
		level: ProtocolConfig["followUpReasoning"] = config.followUpReasoning,
	) {
		const reply = await callModel(
			ctx,
			config,
			{ messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
			{ maxTokens, ...(signal ? { signal } : {}), ...reasoningOption(level) },
			progress,
		);
		return reply.text || undefined;
	}

	/**
	 * Writes the missing protocols of condensed turns before the summary is built: the last turn of
	 * the branch from the cached context, earlier ones from their transcript, the turn in progress
	 * as a progress note (not stored, the turn ends with its own block).
	 */
	async function backfillForCompaction(
		branch: PlainEntry[],
		plan: CompactionPlan,
		inProgress: Turn | undefined,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		allowPrefix: boolean,
		bar: Progress,
	): Promise<Map<string, ProtocolEntryData>> {
		const extra = new Map<string, ProtocolEntryData>();
		if (!config.backfill || !protocolModel(ctx, config.auxiliaryModel).model) return extra;
		const protocols = collectProtocols(branch);
		const turns = collectTurns(branch);
		const lastTurn = turns[turns.length - 1];
		const candidates = [...plan.detail.map((b) => b.turn), ...plan.toFold]
			.filter((t) => !protocols.get(t.userEntryId)?.fields && turnHasWork(t))
			.sort((a, b) => b.number - a.number)
			.slice(0, config.backfillMaxPerCompaction);
		// a cut inside the last turn means "still running" only while the agent works; a turn that
		// ended early (aborted, error, output limit) is finished and gets its protocol for good (stoppedEarly)
		const jobs = candidates.map((turn) => {
			const progress = turn === inProgress && !stoppedEarly(turn);
			return {
				turn,
				progress,
				step: bar.add(
					progress
						? `turn ${turn.number} (still running): record progress so far`
						: `turn ${turn.number}: write missing protocol`,
				),
			};
		});
		for (const job of jobs) {
			if (signal?.aborted) break;
			const { turn } = job;
			let data: ProtocolEntryData | undefined;
			if (allowPrefix) {
				// newest first (candidates are sorted that way): each earlier turn's context is a prefix of
				// the request before, so all of them come from the cache; the model sees nothing later
				const isLast = turn.userEntryId === lastTurn?.userEntryId;
				const instruction = job.progress
					? progressRequest(config)
					: stoppedEarly(turn)
						? interruptedRequest(config)
						: followUpRequest(config);
				data = await backfillByPrefix(
					ctx,
					turn,
					instruction,
					signal,
					{ bar, step: job.step },
					isLast ? undefined : turn,
				);
			}
			if (!data && !signal?.aborted) data = await backfillByTranscript(ctx, turn, signal, { bar, step: job.step });
			if (!data) {
				bar.finish(job.step, false, `${lastFailure} – stays as a shortened transcript`);
				continue;
			}
			extra.set(turn.userEntryId, data);
			// a running turn ends with its own block; everything else is kept for good
			if (!job.progress) pi.appendEntry<ProtocolEntryData>(PROTOCOL_ENTRY, data);
			bar.finish(job.step, true);
		}
		return extra;
	}

	/** Turns per request when index and tags are written for older protocols. */
	const SUPPLEMENT_BATCH = 8;

	/**
	 * /protokoll repair: brings the protocols of this branch to the current form. Turns without a
	 * protocol get one from their transcript; protocols without index/tags get them from their
	 * stored fields. Already repaired turns are skipped, so a second run continues where the
	 * first stopped.
	 */
	async function repair(ctx: ExtensionContext): Promise<{ written: number; supplemented: number; failed: number }> {
		const branch = plainBranch(ctx);
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		const last = turns[turns.length - 1];
		const missing = turns.filter((t) => !protocols.get(t.userEntryId)?.fields && turnHasWork(t));
		const bare = turns.filter((t) => {
			const f = protocols.get(t.userEntryId)?.fields;
			return f && !f.index?.length && !f.tags?.length;
		});
		const result = { written: 0, supplemented: 0, failed: 0 };
		if (!missing.length && !bare.length) return result;
		const bar = new Progress(ctx, "protokoll repair");
		const jobs = missing.map((turn) => ({
			turn,
			step: bar.add(`turn ${turn.number}: write protocol from the transcript`),
		}));
		const batches: { turns: Turn[]; step: Step }[] = [];
		for (let i = 0; i < bare.length; i += SUPPLEMENT_BATCH) {
			const part = bare.slice(i, i + SUPPLEMENT_BATCH);
			const label = part.length > 1 ? `turns ${part.map((t) => t.number).join(", ")}` : `turn ${part[0].number}`;
			batches.push({ turns: part, step: bar.add(`${label}: index and tags`) });
		}
		try {
			for (const { turn, step } of jobs) {
				// the last turn of a running agent is not finished yet
				if (turn === last && !ctx.isIdle()) {
					bar.finish(step, false, "still running");
					continue;
				}
				const data = await backfillByTranscript(ctx, turn, undefined, { bar, step });
				if (!data) {
					result.failed++;
					bar.finish(step, false, lastFailure);
					continue;
				}
				pi.appendEntry<ProtocolEntryData>(PROTOCOL_ENTRY, data);
				result.written++;
				bar.finish(step, true);
			}
			for (const { turns: part, step } of batches) {
				bar.start(step);
				const items = part.map((t) => ({
					number: t.number,
					user: turnUserText(t.entries, 600, "shortened"),
					fields: protocols.get(t.userEntryId)?.fields as ProtocolFields,
				}));
				const reply = await callModel(
					ctx,
					config,
					{ messages: [{ role: "user", content: supplementPrompt(items), timestamp: Date.now() }] },
					{ maxTokens: config.backfillMaxTokens, ...reasoningOption() },
					{ bar, step },
				);
				const parsed = reply.text && !reply.truncated ? parseSupplement(reply.text) : new Map();
				let ok = 0;
				for (const t of part) {
					const v = parsed.get(t.number);
					if (!v) continue;
					pi.appendEntry<SupplementEntryData>(SUPPLEMENT_ENTRY, {
						userEntryId: t.userEntryId,
						turn: t.number,
						index: v.index,
						tags: v.tags,
					});
					ok++;
				}
				result.supplemented += ok;
				result.failed += part.length - ok;
				if (ok === part.length) bar.finish(step, true);
				else bar.finish(step, ok > 0, ok ? `${part.length - ok} without result` : failureReason(reply));
			}
		} finally {
			bar.close();
		}
		return result;
	}

	interface Assembled {
		summary: string;
		state: FoldState;
		plan: CompactionPlan;
		newlyFolded: number;
		pending: number;
		dropped: string[];
	}

	/**
	 * Builds the tiered summary for a cut. With `useModel` the turns leaving the detail tier are
	 * folded into the state of work and rules/open items are reviewed; without, they appear as
	 * one line each (preview, or when the model is unavailable).
	 */
	async function assemble(
		branch: PlainEntry[],
		cutIndex: number,
		splitTurn: boolean,
		ctx: ExtensionContext,
		useModel: boolean,
		signal?: AbortSignal,
		extra?: Map<string, ProtocolEntryData>,
		bar?: Progress,
		/** settings for a single run (`/protokoll recall` measures with and without the state of
		 *  work); what `protokoll.json` holds is never changed */
		configOverride?: Partial<ProtocolConfig>,
	): Promise<Assembled> {
		const settings: ProtocolConfig = configOverride ? { ...config, ...configOverride } : config;
		const rebuild = rebuildRequested(branch);
		const plan = planCompaction({
			config: settings,
			branch,
			cutIndex,
			splitTurn,
			extraProtocols: extra,
			rebuildState: rebuild,
		});
		const protocols = protocolsWith(branch, extra);
		// /protokoll rebuild: start from an empty state and fold every older turn again
		let narrative = rebuild ? "" : (plan.previous?.narrative ?? "");
		const folded = rebuild ? new Set<number>() : decodeRanges(plan.previous?.folded);
		const foreignConsumed = new Set(plan.previous?.foreignConsumed ?? []);

		const condensedProtocols = plan.condensed
			.map((t) => protocols.get(t.userEntryId))
			.filter((p): p is ProtocolEntryData => !!p);
		// reviewed rules of the last compaction plus the rules of turns condensed since then
		const prevRules = plan.previous?.rules;
		const rulesThrough = plan.previous?.rulesThrough ?? 0;
		const newer = plan.condensed
			.filter((t) => t.number > rulesThrough)
			.map((t) => protocols.get(t.userEntryId))
			.filter((p): p is ProtocolEntryData => !!p);
		let rules = prevRules ? activeRules(newer, prevRules) : activeRules(condensedProtocols);
		// a turn cut in the middle ends with its own protocol later: its rules are taken next time
		const finished = splitTurn ? plan.condensed.slice(0, -1) : plan.condensed;
		const lastFinished = finished.length ? finished[finished.length - 1].number : rulesThrough;
		let open = currentOpenItems(condensedProtocols);
		const files = touchedFiles(condensedProtocols, plan.condensed, ctx.cwd);
		const index = buildIndex(plan.older, protocols, indexBudget(settings, { rules, open, files }));
		// the narrative gets what index and lists leave of the status budget (at least a fifth)
		const narrativeTokens = narrativeBudget(settings, { index, rules, open, files });
		// the length target follows what this model actually writes: before any measurement it is
		// generous (INITIAL_OVERSHOOT), then each fold measures how far the answer overshot and the
		// next target is set so the answer lands under the limit without a shortening pass
		let overshoot = plan.previous?.overshoot;
		const targetTokens = () => foldTargetTokens(narrativeTokens, overshoot);
		const wordsFor = (tokens: number) => Math.max(60, Math.floor(tokens * WORDS_PER_TOKEN));
		let newlyFolded = 0;
		/** turns folded in this pass: the sections that mention them were just written (topic focus) */
		const justFolded = new Set<number>();

		const foldModel = protocolModel(ctx, settings.auxiliaryModel).model;
		// consolidateEvery n: the review runs on every n-th compaction of this extension only; in
		// between, new rules and open items are added unreviewed and the next review sees them all
		const ownBefore = branch.filter((e) => e.type === "compaction" && isOwnCompaction(e)).length;
		const reviewDue = settings.consolidateEvery <= 1 || (ownBefore + 1) % settings.consolidateEvery === 0;
		const willConsolidate = useModel && settings.consolidate && reviewDue && !!foldModel;
		if (settings.stateOfWork && useModel && foldModel && (plan.toFold.length || plan.foreign.length)) {
			const chunks = foldInputs(plan, branch, settings, extra);
			const steps = chunks.map((c, i) =>
				bar?.add(
					`update state of work${chunks.length > 1 ? ` (part ${i + 1}/${chunks.length})` : ""}: ` +
						(c.turns.length ? `turns ${encodeRanges(c.turns)}` : "earlier summary"),
				),
			);
			// listed up front so the whole plan is visible from the start
			if (willConsolidate) bar?.add("review rules and open items");
			for (let i = 0; i < chunks.length; i++) {
				const chunk = chunks[i];
				const step = steps[i];
				if (bar && step) bar.start(step);
				const prog = bar && step ? { bar, step } : undefined;
				const target = targetTokens();
				const words = wordsFor(target);
				let next = await ask(
					ctx,
					foldPrompt(narrative, chunk.text, words, settings.topicFocus),
					Math.min(8192, narrativeTokens * 3),
					signal,
					prog,
				);
				if (!next) {
					if (bar && step) bar.finish(step, false, "no answer – next time");
					bar?.skipRest();
					break; // the rest stays pending and is tried again next time
				}
				overshoot = nextOvershoot(overshoot, tok(next), target);
				// at most one shortening pass: a second one costs as much again and rarely saves the
				// middle cut below
				if (tok(next) > narrativeTokens && !signal?.aborted) {
					if (bar && step) step.label += " · shorten";
					const shorter = await ask(
						ctx,
						shortenPrompt(next, wordsFor(targetTokens())),
						Math.min(8192, narrativeTokens * 2),
						signal,
						prog,
					);
					if (shorter && tok(shorter) < tok(next)) next = shorter;
				}
				if (tok(next) > narrativeTokens) {
					// cut the middle, not the end: the newest topics and known problems stand last
					compactNote(
						ctx,
						`protokoll: state of work still too long after shortening (≈${tok(next)} instead of ${narrativeTokens} tokens) – middle cut`,
						"warning",
					);
					next = clipMiddle(
						next,
						narrativeTokens,
						"middle of the state cut at the size limit; protocol_read the [T..] turns for details",
					);
				}
				narrative = next;
				for (const n of chunk.turns) {
					folded.add(n);
					justFolded.add(n);
				}
				for (const id of chunk.foreignIds) foreignConsumed.add(id);
				newlyFolded += chunk.turns.length;
				if (bar && step) bar.finish(step, true);
			}
		}

		// turns not yet in the narrative need no extra lines: the index lists every older turn
		// (without a state of work nothing is folded, so nothing is pending: the index lists every turn)
		const pendingTurns = settings.stateOfWork ? plan.toFold.filter((t) => !folded.has(t.number)) : [];
		const pendingForeign = settings.stateOfWork ? plan.foreign.filter((f) => !foreignConsumed.has(f.id)) : [];
		const pendingLines = pendingForeign.map(
			(f) =>
				`[earlier summary, not merged yet] ${clip((f.summary ?? "").replace(/\s+/g, " "), 600, "use protocol_search")}`,
		);
		let notes: string[] = [];
		if (willConsolidate && (rules.length || open.length) && !signal?.aborted) {
			const step = bar
				? (bar.find("review rules and open items") ?? bar.add("review rules and open items"))
				: undefined;
			if (bar && step) bar.start(step);
			const context = clipToTokens(`${narrative}\n\n${plan.detail.map((b) => b.text).join("\n\n")}`, 12000);
			const answer = await ask(
				ctx,
				consolidationPrompt(rules, open, context),
				settings.consolidateReasoning === "off" ? 4096 : settings.followUpMaxTokens,
				signal,
				bar && step ? { bar, step } : undefined,
				settings.consolidateReasoning,
			);
			if (bar && step) bar.finish(step, !!answer, answer ? undefined : "no answer");
			const parsed = answer ? parseConsolidation(answer, rules, open) : undefined;
			if (parsed) {
				const dropped = rules.length - parsed.rules.length + (open.length - parsed.open.length);
				if (dropped)
					compactNote(
						ctx,
						`review: ${rules.length - parsed.rules.length} rules and ${open.length - parsed.open.length} open items removed`,
						"info",
					);
				rules = parsed.rules;
				open = parsed.open;
				notes = parsed.notes;
			} else if (answer) {
				compactNote(ctx, "review answer unreadable – unreviewed lists are kept", "warning");
			}
		}

		const foldedNums = [...folded];
		const covers = foldedNums.length ? `${Math.min(...foldedNums)}–${Math.max(...foldedNums)}` : "";
		// topic focus: the topics of the recent turns in full, every other topic as one line; chosen
		// here only, so the summary stays the same until the next compaction (prefix cache)
		let shown = narrative;
		let cold: string[] = [];
		if (settings.topicFocus && settings.stateOfWork && narrative.trim()) {
			const recentTurns = [
				...plan.detail.map((b) => b.turn),
				...collectTurns(branch).filter((t) => t.index >= cutIndex),
			];
			const hot = hotSections(stateSections(narrative).sections, {
				topics: turnTopics(recentTurns, protocols),
				folded: justFolded,
			});
			const focused = focusNarrative(narrative, hot);
			shown = focused.text;
			cold = focused.cold;
			if (cold.length) compactNote(ctx, `protokoll: ${hot.size} topics in full, ${cold.length} as one line`, "info");
		}
		const status = renderStatus(
			{
				rules,
				open,
				files,
				narrative: shown,
				index,
				pendingLines,
				notes,
			},
			settings,
			covers,
		);
		const dropped = [...status.dropped];
		if (plan.pinnedDropped.length) dropped.push(`pinned turns ${plan.pinnedDropped.join(", ")} did not fit`);
		return {
			summary: renderSummary(status.text, plan.detail, settings),
			state: {
				version: 3,
				narrative,
				folded: encodeRanges(folded),
				foreignConsumed: [...foreignConsumed],
				rules,
				rulesThrough: Math.max(rulesThrough, lastFinished),
				...(cold.length ? { cold } : {}),
				...(overshoot === undefined ? {} : { overshoot: Math.round(overshoot * 1000) / 1000 }),
			},
			plan,
			newlyFolded,
			pending: pendingLines.length + pendingTurns.length,
			dropped,
		};
	}

	pi.on("session_before_compact", async (event, ctx) => {
		if (!enabled || config.compaction !== "protocol") return;
		const bar = new Progress(ctx, "protokoll compaction", (line) =>
			pi.events.emit(PROGRESS_CHANNEL, { ...line, run: "compaction" } satisfies ProgressEvent),
		);
		compactNotes = [];
		showResult(ctx, undefined);
		/** What the pass becomes in the session: one entry with the time of every step. */
		const beganAt = new Date();
		let outcome: CompactEntryData["outcome"] | undefined;
		const counts: CompactCounts = {};
		try {
			const { preparation } = event;
			counts.tokensBefore = preparation.tokensBefore;
			const branch = event.branchEntries as unknown as PlainEntry[];
			const turns = collectTurns(branch);
			const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
			if (!window || turns.length === 0) return;
			const room = window - preparation.settings.reserveTokens;
			const keepBudget = Math.max(0, Math.min(Math.floor((window * config.keepRecentPercent) / 100), room - 8192));

			const choice: CutChoice | undefined = chooseCut(
				branch,
				turns,
				config.keepRecentTurns,
				keepBudget,
				entryTokens,
			);
			const candidates: { firstKept: string; split: boolean; kept: number }[] = [];
			if (choice) candidates.push({ firstKept: choice.firstKeptEntryId, split: false, kept: choice.keptTurns });
			candidates.push({ firstKept: preparation.firstKeptEntryId, split: preparation.isSplitTurn, kept: 0 });

			for (const cand of candidates) {
				const cutIndex = branch.findIndex((e) => e.id === cand.firstKept);
				if (cutIndex < 0) continue;
				// fit check with the upper bound before any model call
				const plan = planCompaction({ config, branch, cutIndex, splitTurn: cand.split });
				if (plan.condensed.length === 0) continue;
				let keptTokens = 0;
				for (let i = cutIndex; i < branch.length; i++) keptTokens += entryTokens(branch[i]);
				const detailTokens = plan.detail.reduce((sum, b) => sum + tok(b.text) + 1, 0);
				if (SUMMARY_OVERHEAD + detailTokens + config.statusMaxTokens + keptTokens > room - 4096) continue;

				const inProgress = cand.split ? plan.condensed[plan.condensed.length - 1] : undefined;
				const extra = await backfillForCompaction(
					branch,
					plan,
					inProgress,
					ctx,
					event.signal,
					event.reason !== "overflow",
					bar,
				);
				const a = await assemble(branch, cutIndex, cand.split, ctx, true, event.signal, extra, bar);
				const backfilled = [...extra.values()].filter((d) => d.turn !== inProgress?.number).length;
				compactNote(
					ctx,
					`protokoll: ${a.plan.condensed.length} turns condensed – ${a.plan.detail.length} in detail` +
						(backfilled ? `, ${backfilled} protocols written afterwards` : "") +
						(a.newlyFolded ? `, ${a.newlyFolded} newly folded into the state` : "") +
						(a.pending ? `, ${a.pending} not folded yet (next time)` : "") +
						(a.plan.missingTurns ? `, ${a.plan.missingTurns} without protocol` : "") +
						(cand.split ? ", last turn split" : `, ${cand.kept} kept in full`) +
						(a.dropped.length ? ` · limit reached: ${a.dropped.join(", ")}` : ""),
					a.dropped.length || a.pending ? "warning" : "info",
				);
				outcome = "protocol";
				counts.condensedTurns = a.plan.condensed.length;
				counts.detailTurns = a.plan.detail.length;
				counts.missingTurns = a.plan.missingTurns;
				counts.keptTurns = cand.kept;
				counts.backfilled = backfilled;
				counts.newlyFolded = a.newlyFolded;
				counts.pending = a.pending;
				counts.dropped = a.dropped;
				return {
					compaction: {
						summary: a.summary,
						firstKeptEntryId: cand.firstKept,
						tokensBefore: preparation.tokensBefore,
						details: {
							protokoll: true,
							version: 3,
							status: a.state,
							condensedTurns: a.plan.condensed.length,
							detailTurns: a.plan.detail.length,
							missingTurns: a.plan.missingTurns,
							keptTurns: cand.kept,
						},
					},
				};
			}
			outcome = "no_room";
			compactNote(ctx, "protokoll: the summary would not free enough space – Pi summarizes itself", "warning");
			return;
		} catch (error) {
			outcome = "failed";
			counts.error = error instanceof Error ? error.message : String(error);
			compactNote(
				ctx,
				`protokoll: compaction failed (${error instanceof Error ? error.message : String(error)}) – Pi summarizes itself`,
				"warning",
			);
			return;
		} finally {
			bar.close();
			// a pass that never started (no context window, no turns) leaves no entry behind
			if (outcome)
				pi.appendEntry<CompactEntryData>(COMPACT_ENTRY, {
					version: 1,
					outcome,
					startedAt: beganAt.toISOString(),
					durationMs: bar.elapsed(),
					steps: bar.summary(),
					notes: [...compactNotes],
					...counts,
				});
		}
	});

	// after any compaction (own or Pi's): how big the context is now
	pi.on("session_compact", async (event, ctx) => {
		compacted = true;
		syncTool();
		try {
			const messages = ctx.sessionManager.buildSessionProjection().messages as {
				role: string;
				content?: unknown;
			}[];
			let total = 0;
			let system = 0;
			for (const m of messages) {
				const t = estimateTokens(m as never);
				total += t;
				if (m.role === "system") system += t;
			}
			// same estimate as Pi uses for the messages (4 characters per token)
			const summary = Math.ceil((event.compactionEntry.summary ?? "").length / 4);
			const kept = Math.max(0, total - system - summary);
			const before = event.compactionEntry.tokensBefore;
			const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
			// the same numbers, stored: /protokoll stats quotes them later instead of showing them once
			const compactionId = (event.compactionEntry as { id?: string } | undefined)?.id ?? "";
			if (compactionId)
				pi.appendEntry<CompactAfterData>(COMPACT_AFTER_ENTRY, {
					version: 1,
					compactionEntryId: compactionId,
					fromExtension: event.fromExtension === true,
					...(typeof before === "number" ? { tokensBefore: before } : {}),
					totalAfter: total,
					systemPrompt: system,
					summary,
					keptVerbatim: kept,
					...(window ? { contextWindow: window } : {}),
				});
			const line =
				`context after compaction ≈ ${fmt(total)} tokens` +
				(before ? ` (before ${fmt(before)}, −${Math.round((1 - total / before) * 100)} %)` : "") +
				(window ? `, ${Math.round((total / window) * 100)} % of the window` : "") +
				` · system prompt ≈ ${fmt(system)}, summary ≈ ${fmt(summary)}, kept verbatim ≈ ${fmt(kept)}` +
				(event.fromExtension ? "" : " (Pi's own compaction)");
			if (ctx.hasUI)
				showResult(
					ctx,
					[...compactNotes, line].map((l) => `protokoll: ${l.replace(/^protokoll: /, "")}`),
				);
			else ctx.ui.notify(line, "info");
			compactNotes = [];
		} catch {
			// only a display; never disturb the compaction
		}
	});

	// ------------------------------------------------------------------ tool

	/** Soft off keeps the tools declared, so they answer instead of reading the session. */
	const disabledToolResult = () => ({
		content: [{ type: "text" as const, text: "pi-protokoll is disabled" }],
		details: { disabled: true },
	});

	// The three lookups as plain functions: the registered tools call them, and so does
	// `/protokoll recall --tools`, which runs them in its own small tool loop.
	const lookupTools = {
		[TOOL_NAME]: {
			description:
				"Return the original text of an earlier turn of this session (user message, answers, tool calls, shortened tool output; thinking omitted). Use it when the session protocol mentions a turn whose details you need. Turn numbers are those shown in the session protocol.",
			parameters: Type.Object({
				turn: Type.Integer({ minimum: 1, description: "Turn number as shown in the session protocol" }),
			}),
		},
		[READ_TOOL]: {
			description:
				'Return the full stored protocols of earlier turns of this session (user message verbatim, result, decisions, files, open items, rules). Much shorter than protocol_turn. Use it for turns listed in the index of the session protocol. Argument: turn numbers and ranges, e.g. "12, 40-44" (at most 30 turns).',
			parameters: Type.Object({
				turns: Type.String({ description: 'Turn numbers and ranges, e.g. "12, 40-44"' }),
			}),
		},
		[SEARCH_TOOL]: {
			description:
				"Search earlier turns of this session by keywords (user messages, protocols, final answers). Returns turn numbers with a short excerpt, best matches first. Use it to find where something was decided or discussed, then read the turn with protocol_turn.",
			parameters: Type.Object({
				query: Type.String({ description: "Keywords, e.g. file names, function names, topics" }),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: "Maximum number of hits" })),
			}),
		},
		[STATE_TOOL]: {
			description:
				'Return the full state of work of one topic of this session, as of the last compaction. Use it for topics listed under "Other topics" in the session protocol.',
			parameters: Type.Object({
				topic: Type.String({ description: "Topic name as listed in the session protocol" }),
			}),
		},
	};

	function lookupState(branch: PlainEntry[], topic: string): { text: string; details: Record<string, unknown> } {
		const state = latestFoldState(branch, branch.length);
		const narrative = state?.narrative ?? "";
		const hits = findSections(narrative, topic);
		if (!hits.length) {
			const names = stateSections(narrative).sections.map((x) => x.name);
			throw new Error(
				names.length
					? `No topic matches "${topic}". Topics: ${names.join("; ")}.`
					: "The state of work has no topics yet; use protocol_search instead.",
			);
		}
		const text = clipToTokens(
			hits.map((h) => h.text).join("\n\n"),
			config.lookupMaxTokens,
			"output limit of protocol_state reached",
		);
		return { text, details: { topics: hits.map((h) => h.name) } };
	}

	function lookupTurn(branch: PlainEntry[], n: number): { text: string; details: Record<string, unknown> } {
		const turns = collectTurns(branch);
		const turn = turns[n - 1];
		if (!turn)
			throw new Error(
				`Turn ${n} does not exist: this session has only ${turns.length} turn${turns.length === 1 ? "" : "s"} so far. ` +
					"Turn numbers come from the index of the session protocol; do not try further numbers. " +
					"Whatever is still visible in the conversation needs no lookup.",
			);
		const full = serializeTurn(turn.entries, 4000);
		const text = clip(full, config.lookupMaxTokens * 4, "output limit of protocol_turn reached");
		return {
			text: `Turn ${turn.number}, original text (thinking omitted):\n\n${text}`,
			details: { turn: turn.number, chars: full.length, truncated: text.length < full.length },
		};
	}

	function lookupRead(branch: PlainEntry[], spec: string): { text: string; details: Record<string, unknown> } {
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		const wanted = [...decodeRanges(spec)].sort((a, b) => a - b).slice(0, 30);
		if (!wanted.length) throw new Error(`No turn numbers in "${spec}"; this session has ${turns.length} turns.`);
		const parts: string[] = [];
		for (const n of wanted) {
			const turn = turns[n - 1];
			if (!turn) {
				parts.push(`### Turn ${n}\n(does not exist; this session has ${turns.length} turns)`);
				continue;
			}
			const f = protocols.get(turn.userEntryId)?.fields;
			const lines = [
				`### Turn ${n}`,
				`User: ${turnUserText(turn.entries, 3000, `full text via protocol_turn(${n})`)}`,
			];
			if (!f) lines.push(`(no protocol for this turn; protocol_turn(${n}) returns the transcript)`);
			else {
				for (const r of f.result) lines.push(`Result: ${r}`);
				for (const d of f.decision) lines.push(`Decision: ${d}`);
				if (f.files.length) lines.push(`Files: ${f.files.join(", ")}`);
				for (const o of f.open.filter((x) => !isNoneItem(x))) lines.push(`Open then: ${o}`);
				for (const r of f.rule.filter((x) => !isNoneItem(x))) lines.push(`Rule: ${r}`);
				for (const r of f.revoke) lines.push(`Revoked: ${r}`);
				for (const o of f.other) lines.push(`Note: ${o}`);
				if (f.tags?.length) lines.push(`Tags: ${f.tags.join(", ")}`);
				const note = config.outdatedNotes ? outdatedNote(laterOnSameSubject(turn, turns, protocols)) : "";
				if (note) lines.push(note);
			}
			parts.push(lines.join("\n"));
		}
		const text = clipToTokens(
			parts.join("\n\n"),
			config.lookupMaxTokens,
			"output limit of protocol_read reached; ask for fewer turns",
		);
		return { text, details: { turns: wanted.length } };
	}

	function lookupSearch(
		branch: PlainEntry[],
		query: string,
		limit?: number,
	): { text: string; details: Record<string, unknown> } {
		const max = Math.min(limit ?? config.searchMaxResults, config.searchMaxResults);
		const hits = searchTurns(branch, query, max);
		if (!hits.length) return { text: `No turn matches "${query}".`, details: { hits: 0 } };
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		const withNote = (h: { turn: number; text: string }) => {
			const turn = turns[h.turn - 1];
			const later = config.outdatedNotes && turn ? laterOnSameSubject(turn, turns, protocols) : [];
			return later.length
				? `${h.text}\n  later on the same subject: ${later.map((n) => `T${n}`).join(", ")}`
				: h.text;
		};
		const text = clipToTokens(hits.map(withNote).join("\n\n"), 3000, "more hits cut; refine the query");
		return { text, details: { hits: hits.length } };
	}

	/** Runs one lookup by name; used by the recall tool loop. */
	function runLookup(branch: PlainEntry[], name: string, args: Record<string, unknown>): string {
		if (name === TOOL_NAME) return lookupTurn(branch, Number(args.turn)).text;
		if (name === READ_TOOL) return lookupRead(branch, String(args.turns ?? "")).text;
		if (name === SEARCH_TOOL)
			return lookupSearch(branch, String(args.query ?? ""), typeof args.limit === "number" ? args.limit : undefined)
				.text;
		if (name === STATE_TOOL) return lookupState(branch, String(args.topic ?? "")).text;
		throw new Error(`Unknown tool ${name}; available: ${TOOL_NAME}, ${READ_TOOL}, ${SEARCH_TOOL}, ${STATE_TOOL}.`);
	}

	pi.registerTool({
		name: TOOL_NAME,
		label: "protokoll: read turn",
		...lookupTools[TOOL_NAME],
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!enabled) return disabledToolResult();
			const r = lookupTurn(plainBranch(ctx), params.turn);
			return { content: [{ type: "text", text: r.text }], details: r.details };
		},
	});

	pi.registerTool({
		name: READ_TOOL,
		label: "protokoll: read protocols",
		...lookupTools[READ_TOOL],
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!enabled) return disabledToolResult();
			const r = lookupRead(plainBranch(ctx), params.turns);
			return { content: [{ type: "text", text: r.text }], details: r.details };
		},
	});

	pi.registerTool({
		name: SEARCH_TOOL,
		label: "protokoll: search turns",
		...lookupTools[SEARCH_TOOL],
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!enabled) return disabledToolResult();
			const r = lookupSearch(plainBranch(ctx), params.query, params.limit);
			return { content: [{ type: "text", text: r.text }], details: r.details };
		},
	});

	pi.registerTool({
		name: STATE_TOOL,
		label: "protokoll: topic state",
		...lookupTools[STATE_TOOL],
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!enabled) return disabledToolResult();
			const r = lookupState(plainBranch(ctx), params.topic);
			return { content: [{ type: "text", text: r.text }], details: r.details };
		},
	});

	// ------------------------------------------------------------------ display

	pi.registerMarkdownTransformer((markdown, context) =>
		enabled && context.messageType === "assistant" ? hideBlocks(markdown, config.tag, context.isStreaming) : markdown,
	);

	pi.registerMessageRenderer<{ turns?: number[] }>(HINT_MESSAGE, (message, { expanded }, theme) => {
		const turns = message.details?.turns ?? [];
		const head = `▸ protokoll: lookup hints – ${turns.map((n) => `T${n}`).join(", ") || "?"}`;
		if (!expanded) return new Text(theme.fg("dim", head), 1, 0);
		const body = typeof message.content === "string" ? message.content : contentText(message.content);
		return new Text(theme.fg("dim", `${head}\n${body}`), 1, 0);
	});

	pi.registerMessageRenderer<{ topics?: string[] }>(TOPIC_MESSAGE, (message, { expanded }, theme) => {
		const topics = message.details?.topics ?? [];
		const head = `▸ protokoll: topic state loaded – ${topics.join("; ") || "?"}`;
		if (!expanded) return new Text(theme.fg("dim", head.length > 160 ? `${head.slice(0, 157)}…` : head), 1, 0);
		const body = typeof message.content === "string" ? message.content : contentText(message.content);
		return new Text(theme.fg("dim", `${head}\n${body}`), 1, 0);
	});

	pi.registerEntryRenderer<ProtocolEntryData>(PROTOCOL_ENTRY, (entry, { expanded }, theme) => {
		const d = entry.data;
		if (!d) return undefined;
		if (!d.fields) {
			return new Text(theme.fg("warning", `▸ protocol turn ${d.turn}: missing`), 1, 0);
		}
		const f = d.fields;
		const origin = d.source === "followup" ? " (asked for)" : d.source === "backfill" ? " (written afterwards)" : "";
		const head = `▸ protocol turn ${d.turn}${origin}: ${f.result[0] ?? f.decision[0] ?? "–"}`;
		if (!expanded) return new Text(theme.fg("dim", head.length > 160 ? `${head.slice(0, 157)}…` : head), 1, 0);
		const lines = [`protocol turn ${d.turn}${origin}`];
		const add = (label: string, values: string[]) => {
			for (const v of values) lines.push(`  ${label}: ${v}`);
		};
		add("result", f.result);
		add("decision", f.decision);
		if (f.files.length) lines.push(`  files: ${f.files.join(", ")}`);
		add("open", f.open.length ? f.open : ["none"]);
		add("rule", f.rule);
		add("revoke", f.revoke);
		add("note", f.other);
		return new Text(theme.fg("dim", lines.join("\n")), 1, 0);
	});

	pi.registerEntryRenderer<CompactEntryData>(COMPACT_ENTRY, (entry, { expanded }, theme) => {
		const d = entry.data;
		if (!d) return undefined;
		const head = `▸ protokoll ${compactStatusLine(d)}`;
		if (!expanded) return new Text(theme.fg("dim", head.length > 160 ? `${head.slice(0, 157)}…` : head), 1, 0);
		const lines = [head];
		for (const s of d.steps)
			lines.push(
				`  ${s.state === "ok" ? "✓" : s.state === "fail" ? "✗" : "·"} ${s.label}${s.note ? ` – ${s.note}` : ""} · ${compactDuration(s.ms)}`,
			);
		for (const note of d.notes) lines.push(`  ${note}`);
		if (d.error) lines.push(`  error: ${d.error}`);
		return new Text(theme.fg("dim", lines.join("\n")), 1, 0);
	});

	pi.registerEntryRenderer<CompactAfterData>(COMPACT_AFTER_ENTRY, (entry, { expanded }, theme) => {
		const d = entry.data;
		if (!d) return undefined;
		const head =
			`▸ protokoll after cut ≈ ${fmt(d.totalAfter)} tokens (system ${fmt(d.systemPrompt)}, ` +
			`summary ${fmt(d.summary)}, kept ${fmt(d.keptVerbatim)})` +
			(typeof d.tokensBefore === "number" ? `, before ${fmt(d.tokensBefore)}` : "") +
			(d.fromExtension ? "" : " · Pi's own compaction");
		return new Text(theme.fg("dim", expanded ? `${head}\n  estimate: 4 characters per token` : head), 1, 0);
	});

	pi.registerEntryRenderer<RecallEntryData>(RECALL_ENTRY, (entry, { expanded }, theme) => {
		const d = entry.data;
		if (!d) return undefined;
		const side = (t: RecallTotals | RecallTotalsV1): string =>
			"hits" in t ? `${t.hits} hits, mean ${t.mean}` : recallTotalsLine(t);
		const head =
			`▸ protokoll recall ${d.items} ${d.questions ? "questions from a question set" : "turns"} (${d.at.slice(0, 10)}${d.tools ? ", with lookup tools" : ""}): ` +
			`with state of work ${side(d.withState)} · without ${side(d.withoutState)}`;
		if (!expanded) return new Text(theme.fg("dim", head), 1, 0);
		const scoring = d.version === 1 ? `hit from similarity ${d.threshold}` : "scored by a judge request";
		return new Text(
			theme.fg(
				"dim",
				`${head}${d.questions ? `\n  question set: ${d.questions}` : ""}\n  turns: ${d.turns.join(", ")} · model calls: ${d.modelCalls} · fold: ${d.fold ? "with the model" : "stored state"} · ${scoring}`,
			),
			1,
			0,
		);
	});

	// ------------------------------------------------------------------ command

	/** The two contexts every recall run asks against: the summary as it stands (A) and without the state of work (B). */
	interface RecallSetup {
		branch: PlainEntry[];
		turns: Turn[];
		protocols: Map<string, ProtocolEntryData>;
		cutIndex: number;
		/** user entry ids of the turns left only as index line or in the state of work */
		older: Set<string>;
		/** user entry ids of the turns quoted in the detail tier */
		detail: Set<string>;
		textA: string;
		textB: string;
	}

	/** Builds A and B; undefined (after a notice) when aborted or when the contexts do not fit the window. */
	async function recallSetup(ctx: ExtensionContext, fold: boolean, label: string): Promise<RecallSetup | undefined> {
		const branch = plainBranch(ctx);
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		// the same boundary /protokoll show uses: everything before it is gone from the context
		const keepFrom = turns.length > config.keepRecentTurns ? turns[turns.length - config.keepRecentTurns] : undefined;
		const cutIndex = keepFrom ? keepFrom.index : branch.length;
		const signal = ctx.signal;
		if (fold) ctx.ui.notify(`${label}: updating the state of work with the model first (--fold)`, "info");
		const a = await assemble(branch, cutIndex, false, ctx, fold, signal, undefined, undefined);
		if (signal?.aborted) return undefined;
		const b = await assemble(branch, cutIndex, false, ctx, false, signal, undefined, undefined, {
			stateOfWork: false,
		});
		if (signal?.aborted) return undefined;
		const verbatim = recallVerbatim(
			turns.filter((t) => t.index >= cutIndex),
			config,
		);
		const textA = verbatim ? `${a.summary}\n\n${verbatim}` : a.summary;
		const textB = verbatim ? `${b.summary}\n\n${verbatim}` : b.summary;
		const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
		const sizes = [tok(textA), tok(textB)];
		if (window && sizes.some((v) => v + RECALL_ANSWER_TOKENS > window)) {
			ctx.ui.notify(
				`${label}: stopped – the test context is ≈${fmt(Math.max(...sizes))} tokens, ` +
					`which leaves no room for the answer in a ${fmt(window)} token window`,
				"error",
			);
			return undefined;
		}
		return {
			branch,
			turns,
			protocols,
			cutIndex,
			older: new Set(a.plan.older.map((t) => t.userEntryId)),
			detail: new Set(a.plan.detail.map((d) => d.turn.userEntryId)),
			textA,
			textB,
		};
	}

	/**
	 * Answers one recall question: without tools a single request, with tools a small loop that runs
	 * the lookups (the last round has no tools, so the model has to answer with what it found).
	 * `counter.calls` counts every model call.
	 */
	function recallAnswerer(
		ctx: ExtensionContext,
		branch: PlainEntry[],
		bar: Progress,
		withTools: boolean,
		counter: { calls: number },
	) {
		const signal = ctx.signal;
		const tools = withTools
			? Object.entries(lookupTools)
					.filter(([name]) => name !== STATE_TOOL || (config.topicFocus && config.stateOfWork))
					.map(([name, t]) => ({
						name,
						description: t.description,
						parameters: t.parameters,
					}))
			: undefined;
		return async (prompt: string, step: Step): Promise<{ text?: string; toolCalls: number }> => {
			const base = step.label;
			bar.start(step);
			if (!tools) {
				counter.calls++;
				const text = await ask(ctx, prompt, RECALL_ANSWER_TOKENS, signal, { bar, step }, "off");
				bar.finish(step, text !== undefined);
				return { text, toolCalls: 0 };
			}
			let messages: unknown[] = [{ role: "user", content: prompt, timestamp: Date.now() }];
			let toolCalls = 0;
			for (let round = 0; round <= RECALL_TOOL_ROUNDS; round++) {
				const last = round === RECALL_TOOL_ROUNDS;
				counter.calls++;
				const reply = await callModel(
					ctx,
					config,
					last ? { messages } : { messages, tools },
					{ maxTokens: RECALL_ANSWER_TOKENS, ...(signal ? { signal } : {}), ...reasoningOption("off") },
					{ bar, step },
				);
				if (reply.error !== undefined) {
					bar.finish(step, false, reply.error);
					return { text: undefined, toolCalls };
				}
				const blocks = (
					(reply.message?.content as {
						type?: string;
						id?: string;
						name?: string;
						arguments?: Record<string, unknown>;
					}[]) ?? []
				).filter((c) => c?.type === "toolCall");
				if (!reply.toolCall || !blocks.length || last) {
					bar.finish(step, true, toolCalls ? `${toolCalls} lookups` : undefined);
					return { text: reply.text || undefined, toolCalls };
				}
				toolCalls += blocks.length;
				const what = blocks
					.map((c) => {
						const args = JSON.stringify(c.arguments ?? {});
						return `${c.name ?? "?"}(${args.length > 60 ? `${args.slice(0, 59)}…` : args})`;
					})
					.join(", ");
				bar.relabel(step, `${base} · lookup ${toolCalls}: ${what}`);
				messages = [
					...messages,
					reply.message,
					...blocks.map((c) => {
						let text: string;
						let isError = false;
						try {
							text = runLookup(branch, c.name ?? "", c.arguments ?? {});
						} catch (err) {
							text = err instanceof Error ? err.message : String(err);
							isError = true;
						}
						return {
							role: "toolResult" as const,
							toolCallId: c.id ?? "",
							toolName: c.name ?? "",
							content: [{ type: "text", text }],
							isError,
							timestamp: Date.now(),
						};
					}),
				];
			}
			bar.finish(step, false);
			return { text: undefined, toolCalls };
		};
	}

	/** Rates one answer: without a judge when the verdict is plain, otherwise with a judge request. */
	async function recallJudge(
		ctx: ExtensionContext,
		text: string | undefined,
		withTools: boolean,
		expected: string,
		prompt: () => string,
		counter: { calls: number },
		twice = false,
	): Promise<RecallAnswer> {
		const pre = recallPreVerdict(text, withTools);
		const sim = text && expected ? similarity(text, expected) : 0;
		if (pre) {
			const gaveUp = withTools && pre === "unknown" && !!text?.trim() && recallWantsLookup(text);
			return { text, verdict: pre, similarity: sim, ...(gaveUp ? { gaveUp } : {}) };
		}
		const once = async () => {
			counter.calls++;
			const reply = await ask(ctx, prompt(), RECALL_JUDGE_TOKENS, ctx.signal, undefined, RECALL_JUDGE_REASONING);
			return recallJudgeVerdict(reply);
		};
		const verdict = await once();
		const verdict2 = twice ? await once() : undefined;
		return { text, verdict, similarity: sim, ...(verdict2 ? { verdict2 } : {}) };
	}

	/** Writes a report; asks before overwriting, falls back to the working directory if writing fails. */
	async function writeReport(
		ctx: ExtensionContext,
		target: string,
		text: string,
		fallbackName: string,
		short: string,
	): Promise<void> {
		const file = outputPath(target, ctx.cwd);
		if (existsSync(file)) {
			const ok = ctx.hasUI && (await ctx.ui.confirm("Overwrite file?", file));
			if (!ok) {
				const fallback = join(ctx.cwd, `${fallbackName}-${Date.now()}.md`);
				writeFileSync(fallback, text, "utf8");
				ctx.ui.notify(`protokoll: ${short}\n${file} already exists, report written: ${fallback}`, "warning");
				return;
			}
		}
		try {
			writeFileSync(file, text, "utf8");
			ctx.ui.notify(`protokoll: ${short}\nreport written: ${file}`, "info");
		} catch (err) {
			// the answers cost model calls: keep them in the working directory instead of losing them
			const fallback = join(ctx.cwd, `${fallbackName}-${Date.now()}.md`);
			writeFileSync(fallback, text, "utf8");
			ctx.ui.notify(
				`protokoll: ${short}\ncould not write ${file} (${err instanceof Error ? err.message : String(err)}); report written: ${fallback}`,
				"warning",
			);
		}
	}

	/**
	 * `/protokoll recall`: asks what the summary still holds of turns that left the context – twice,
	 * against the summary as the settings would build it (A) and against the same one without the
	 * state of work (B). Nothing in the session changes but one `protokoll-recall` entry.
	 */
	async function runRecall(
		count: number,
		opts: { fold: boolean; tools: boolean; seed: number; file: string },
		ctx: ExtensionContext,
	): Promise<void> {
		{
			const branch = plainBranch(ctx);
			const turns = collectTurns(branch);
			const keepFrom =
				turns.length > config.keepRecentTurns ? turns[turns.length - config.keepRecentTurns] : undefined;
			if (!recallCandidates(turns, collectProtocols(branch), keepFrom ? keepFrom.index : branch.length).length) {
				ctx.ui.notify(
					"protokoll recall: nothing to ask – every turn with a protocol is still in the context word for word",
					"warning",
				);
				return;
			}
		}
		const signal = ctx.signal;
		const stop = () => {
			if (signal?.aborted) ctx.ui.notify("protokoll recall: aborted", "warning");
			return signal?.aborted === true;
		};
		if (opts.file && !existsSync(dirname(outputPath(opts.file, ctx.cwd)))) {
			ctx.ui.notify(
				`protokoll recall: the folder for ${outputPath(opts.file, ctx.cwd)} does not exist – nothing was asked`,
				"warning",
			);
			return;
		}
		const setup = await recallSetup(ctx, opts.fold, "protokoll recall");
		if (!setup) {
			stop();
			return;
		}
		const { turns, protocols, cutIndex } = setup;
		// only turns the summary no longer quotes in its detail tier: there the protocol stands word
		// for word, so the answer would be in the context with and without the state of work
		const candidates = recallCandidates(turns, protocols, cutIndex, setup.older);
		if (!candidates.length) {
			ctx.ui.notify(
				"protokoll recall: nothing to ask – the turns that left the context are all still quoted in the detail tier of the summary",
				"warning",
			);
			return;
		}
		const items: RecallItem[] = recallPick(candidates, count, opts.seed).map((t) => ({
			turn: t.number,
			userEntryId: t.userEntryId,
			question: recallQuestion(turnUserText(t.entries)),
			expected: recallExpected(protocols.get(t.userEntryId)),
		}));
		ctx.ui.notify(
			`protokoll recall: ${items.length} items × 2 contexts = ${items.length * 2} answers + ${items.length * 2} judge calls` +
				(opts.tools
					? `, each answer may take up to ${RECALL_TOOL_ROUNDS} lookup rounds (one model call each)`
					: "") +
				(opts.fold ? " (the state of work was updated with the model)" : " (no fold: the stored state is used)") +
				` · ${candidates.length} of ${turns.length} turns are candidates (outside the detail tier)`,
			"info",
		);

		const counter = { calls: 0 };
		// one step per answer and per judge call; the running one shows the model's text as it arrives
		const bar = new Progress(ctx, "protokoll recall", undefined, 240);
		const answer = recallAnswerer(ctx, setup.branch, bar, opts.tools, counter);
		const stepsOf = new Map<RecallItem, { a: Step; b: Step; judge: Step }>();
		for (const item of items)
			stepsOf.set(item, {
				a: bar.add(`turn ${item.turn} · A (with state of work)`),
				b: bar.add(`turn ${item.turn} · B (without)`),
				judge: bar.add(`turn ${item.turn} · judge`),
			});
		const judge = (item: RecallItem, text: string | undefined) =>
			recallJudge(
				ctx,
				text,
				opts.tools,
				item.expected,
				() => recallJudgePrompt(item.question, item.expected, text ?? ""),
				counter,
			);

		const rows: RecallTurnResult[] = [];
		try {
			for (const item of items) {
				if (stop()) break;
				const st = stepsOf.get(item) as { a: Step; b: Step; judge: Step };
				const ansA = await answer(`${setup.textA}\n\n${item.question}`, st.a);
				if (stop()) break;
				const ansB = await answer(`${setup.textB}\n\n${item.question}`, st.b);
				if (stop()) break;
				bar.start(st.judge);
				const ra = await judge(item, ansA.text);
				const rb = await judge(item, ansB.text);
				bar.finish(st.judge, true, `A ${ra.verdict} · B ${rb.verdict}`);
				if (opts.tools) {
					ra.toolCalls = ansA.toolCalls;
					rb.toolCalls = ansB.toolCalls;
				}
				rows.push({ item, a: ra, b: rb });
			}
		} finally {
			bar.skipRest();
			bar.close();
		}
		if (!rows.length) return;

		const withState = recallTotals(rows.map((r) => r.a));
		const withoutState = recallTotals(rows.map((r) => r.b));
		pi.appendEntry<RecallEntryData>(RECALL_ENTRY, {
			version: 2,
			at: new Date().toISOString(),
			items: rows.length,
			turns: rows.map((r) => r.item.turn),
			withState,
			withoutState,
			modelCalls: counter.calls,
			fold: opts.fold,
			tools: opts.tools,
		});
		const short =
			`recall over ${rows.length} turns${opts.tools ? " (with lookup tools)" : ""} – with state of work: ${recallTotalsLine(withState)}` +
			`${opts.tools ? ` (${withState.toolCalls} lookups)` : ""}; without: ${recallTotalsLine(withoutState)}` +
			`${opts.tools ? ` (${withoutState.toolCalls} lookups)` : ""} · ${counter.calls} model calls`;
		if (opts.file) {
			const text = `${recallReport(rows, { fold: opts.fold, tools: opts.tools, modelCalls: counter.calls }).join("\n")}\n`;
			await writeReport(ctx, opts.file, text, "protokoll-recall", short);
			return;
		}
		ctx.ui.notify(
			`${short}\n/protokoll recall ${count} --file <path> writes the questions, both answers and the scores.`,
			"info",
		);
	}

	/**
	 * `/protokoll recall --make-questions`: lets the model write a question set from this session –
	 * fact questions about turns that left the context, questions about things never discussed
	 * (abstain) and questions whose answer changed during the session (update) – and writes it as a
	 * Markdown file to curate. Nothing in the session changes.
	 */
	async function runMakeQuestions(
		counts: { fact: number; abstain: number; update: number },
		opts: { seed: number; file: string },
		ctx: ExtensionContext,
	): Promise<void> {
		const label = "protokoll recall --make-questions";
		const target = outputPath(opts.file || "protokoll-questions.md", ctx.cwd);
		if (!existsSync(dirname(target))) {
			ctx.ui.notify(`${label}: the folder for ${target} does not exist`, "warning");
			return;
		}
		if (existsSync(target)) {
			const ok = ctx.hasUI && (await ctx.ui.confirm("Overwrite file?", target));
			if (!ok) {
				ctx.ui.notify(`${label}: not written, ${target} already exists`, "warning");
				return;
			}
		}
		const branch = plainBranch(ctx);
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		const keepFrom = turns.length > config.keepRecentTurns ? turns[turns.length - config.keepRecentTurns] : undefined;
		const cutIndex = keepFrom ? keepFrom.index : branch.length;
		const signal = ctx.signal;
		// fact questions only about turns the summary no longer quotes (same rule as plain recall)
		const plan = await assemble(branch, cutIndex, false, ctx, false, signal, undefined, undefined);
		if (signal?.aborted) return;
		const older = new Set(plan.plan.older.map((t) => t.userEntryId));
		const candidates = recallCandidates(turns, protocols, cutIndex, older);
		const picked = recallPick(candidates, candidates.length, opts.seed, Number.POSITIVE_INFINITY);
		// spread first: the first `fact` picks cover the session evenly, the rest are reserves
		const first = recallPick(candidates, counts.fact, opts.seed, Number.POSITIVE_INFINITY);
		const order = [...first, ...picked.filter((t) => !first.includes(t))];
		const pairs = updatePairs(turns, protocols, cutIndex);
		const byNumber = new Map(turns.map((t) => [t.number, t]));
		// one message of the user as language sample for the requests that only see protocols
		const sample = [...turns]
			.reverse()
			.map((t) => genUserText(t))
			.find((u) => u.trim().length >= 40);
		ctx.ui.notify(
			`${label}: ${counts.fact} fact, ${counts.abstain} abstain, ${counts.update} update questions wanted · ` +
				`${candidates.length} turns outside the detail tier, ${pairs.length} revoked rules · ` +
				"up to two model calls per fact question (write it, then check whether a later turn revised it)",
			"info",
		);

		const bar = new Progress(ctx, "protokoll questions", undefined, 240);
		const factStep = counts.fact ? bar.add(`fact questions 0/${counts.fact}`) : undefined;
		const abstainStep = counts.abstain ? bar.add(`abstain questions 0/${counts.abstain}`) : undefined;
		const updateStep = counts.update ? bar.add(`update questions 0/${counts.update}`) : undefined;
		const questions: RecallQuestion[] = [];
		const notes: string[] = [];
		let calls = 0;
		const gen = async (prompt: string, step: Step, tokens = 400) => {
			calls++;
			return ask(ctx, prompt, tokens, signal, { bar, step }, "off");
		};
		const nextId = () => `Q${questions.length + 1}`;
		try {
			// fact
			let made = 0;
			let leaks = 0;
			let revised = 0;
			let updates = 0;
			if (factStep) bar.start(factStep);
			for (const t of factStep ? order : []) {
				if (made >= counts.fact || signal?.aborted) break;
				// at most twice the wanted number of attempts
				if (made + leaks >= counts.fact * 2 + 5) break;
				const f = protocols.get(t.userEntryId)?.fields;
				if (!f) continue;
				const g = parseGenerated(await gen(factQuestionPrompt(genUserText(t), f), factStep as Step))[0];
				if (!g?.answer) continue;
				if (questionLeaks(g.question, g.answer)) {
					leaks++;
					continue;
				}
				// later turns about the same subject: did one of them replace this answer?
				const later = searchTurns(branch, `${g.question} ${g.answer}`, 15)
					.filter((h) => h.turn > t.number)
					.slice(0, 5)
					.map((h) => {
						const lt = byNumber.get(h.turn);
						return { turn: h.turn, text: (lt && recordOf(protocols.get(lt.userEntryId))) || h.text };
					});
				const rev = later.length
					? parseRevision(
							await gen(
								revisionCheckPrompt({ question: g.question, answer: g.answer, turn: t.number }, later, sample),
								factStep as Step,
							),
							t.number,
						)
					: undefined;
				if (rev) {
					// a replaced fact is a bad fact question, but a good update question
					revised++;
					if (updates < counts.update) {
						questions.push({
							id: nextId(),
							kind: "update",
							oldTurn: t.number,
							turn: rev.turn,
							question: g.question,
							answer: rev.answer,
							outdated: g.answer,
						});
						updates++;
					}
					continue;
				}
				questions.push({ id: nextId(), kind: "fact", turn: t.number, question: g.question, answer: g.answer });
				made++;
				bar.relabel(factStep as Step, `fact questions ${made}/${counts.fact}`);
			}
			if (factStep) {
				const why = [
					leaks ? `${leaks} dropped: the question gave the answer away` : "",
					revised ? `${revised} revised later (${updates} kept as update questions)` : "",
				].filter(Boolean);
				bar.finish(factStep, made > 0, why.join(" · ") || undefined);
				if (made < counts.fact) notes.push(`fact: ${made} of ${counts.fact} (not enough usable turns)`);
				if (revised)
					notes.push(`fact: ${revised} answers were revised by a later turn – ${updates} became update questions`);
			}

			// abstain
			if (abstainStep && !signal?.aborted) {
				bar.start(abstainStep);
				const topics = topicLines(turns, protocols);
				// everything the session holds, to check that the key term of a question never came up
				const sessionText = branch
					.map((e) => JSON.stringify(e.message ?? (e as { data?: unknown }).data ?? ""))
					.join("\n")
					.toLowerCase();
				let kept = 0;
				let dropped = 0;
				for (let round = 0; round < 3 && kept < counts.abstain && !signal?.aborted; round++) {
					// ask for twice as many as still needed: some will turn out to be answerable
					const want = (counts.abstain - kept) * 2;
					const got = parseGenerated(await gen(abstainQuestionPrompt(topics, want, sample), abstainStep, 1200));
					for (const g of got) {
						if (kept >= counts.abstain) break;
						if (!g.key || termOccurs(sessionText, g.key)) {
							dropped++;
							continue;
						}
						if (questions.some((q) => q.kind === "abstain" && sameQuestion(q.question, g.question))) continue;
						questions.push({
							id: nextId(),
							kind: "abstain",
							question: g.question,
							answer: ABSTAIN_ANSWER,
							check: `key term "${g.key}" occurs nowhere in the session text – still read the question: it must not be answerable without that term`,
						});
						kept++;
						bar.relabel(abstainStep, `abstain questions ${kept}/${counts.abstain}`);
					}
				}
				bar.finish(
					abstainStep,
					kept > 0,
					`${kept}/${counts.abstain}${dropped ? `, ${dropped} dropped: key term missing or found in the session` : ""}`,
				);
				if (kept < counts.abstain)
					notes.push(`abstain: ${kept} of ${counts.abstain} (${dropped} dropped by the key-term check)`);
			}

			// update
			if (updateStep && !signal?.aborted) {
				bar.start(updateStep);
				let done = questions.filter((q) => q.kind === "update").length;
				let tried = 0;
				for (const p of pairs) {
					if (done >= counts.update || signal?.aborted || tried >= counts.update * 4 + 5) break;
					tried++;
					const g = parseGenerated(await gen(updateQuestionPrompt(p.older, p.newer, sample), updateStep))[0];
					if (!g?.answer || questionLeaks(g.question, g.answer)) continue;
					questions.push({
						id: nextId(),
						kind: "update",
						oldTurn: p.older.turn,
						turn: p.newer.turn,
						question: g.question,
						answer: g.answer,
						...(g.outdated ? { outdated: g.outdated } : {}),
					});
					done++;
					bar.relabel(updateStep, `update questions ${done}/${counts.update} (${tried} pairs checked)`);
				}
				bar.finish(updateStep, done > 0, `${done}/${counts.update}, ${tried} pairs checked`);
				if (done < counts.update) notes.push(`update: ${done} of ${counts.update} (${tried} pairs checked)`);
			}
		} finally {
			bar.skipRest();
			bar.close();
		}
		if (!questions.length) {
			ctx.ui.notify(`${label}: no usable question – nothing written`, "warning");
			return;
		}
		writeFileSync(
			target,
			formatQuestionFile(questions, {
				at: new Date().toISOString(),
				turns: turns.length,
				session: ctx.sessionManager.getSessionId(),
			}),
			"utf8",
		);
		ctx.ui.notify(
			`protokoll: ${questions.length} questions written to ${target} (${calls} model calls)` +
				(notes.length ? `\n  ${notes.join("\n  ")}` : "") +
				"\nCurate the file, then: /protokoll recall --questions <file> [--file <report>]",
			"info",
		);
	}

	/**
	 * `/protokoll recall --questions <file>`: asks a frozen question set against A and B and reports
	 * correct rates with Wilson intervals and the paired McNemar test. Lookup tools are on unless
	 * `--no-tools` is given.
	 */
	async function runQuestionSet(
		source: string,
		opts: { fold: boolean; tools: boolean; file: string; reuse: string; judgeTwice: boolean },
		ctx: ExtensionContext,
	): Promise<void> {
		const label = "protokoll recall --questions";
		const path = outputPath(source, ctx.cwd);
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch (err) {
			ctx.ui.notify(`${label}: cannot read ${path} (${err instanceof Error ? err.message : String(err)})`, "error");
			return;
		}
		const { questions, errors, session } = parseQuestionFile(raw);
		// a set asked in another session measures nothing: its turns do not exist there or mean something else
		const here = ctx.sessionManager.getSessionId();
		if (session && session !== here) {
			const ok =
				ctx.hasUI &&
				(await ctx.ui.confirm(
					"Question set from another session",
					`${path} was generated in session ${session}, this is ${here}. Ask it here anyway?`,
				));
			if (!ok) {
				ctx.ui.notify(
					`${label}: not asked – the set belongs to session ${session}, this is ${here}. Open that session (or the fork it was made in) and run it there.`,
					"warning",
				);
				return;
			}
		}
		if (!questions.length) {
			ctx.ui.notify(
				`${label}: no usable question in ${path}${errors.length ? `\n  ${errors.join("\n  ")}` : ""}`,
				"error",
			);
			return;
		}
		const reportPath = opts.file || path.replace(/(\.md)?$/, ".results.md");
		if (!existsSync(dirname(outputPath(reportPath, ctx.cwd)))) {
			ctx.ui.notify(
				`${label}: the folder for ${outputPath(reportPath, ctx.cwd)} does not exist – nothing was asked`,
				"warning",
			);
			return;
		}
		// answers of an earlier run: questions with the same text are only judged again, not asked
		let reused = new Map<string, ReusedAnswers>();
		const reusePath = opts.reuse ? outputPath(opts.reuse, ctx.cwd) : "";
		if (reusePath) {
			try {
				reused = parseResultsReport(readFileSync(reusePath, "utf8"));
			} catch (err) {
				ctx.ui.notify(
					`${label}: cannot read ${reusePath} (${err instanceof Error ? err.message : String(err)})`,
					"error",
				);
				return;
			}
		}
		const reuseOf = (q: RecallQuestion) => {
			const r = reused.get(q.id);
			return r && sameQuestion(r.question, q.question) ? r : undefined;
		};
		const toAsk = questions.filter((q) => !reuseOf(q)).length;
		const signal = ctx.signal;
		const stop = () => {
			if (signal?.aborted) ctx.ui.notify(`${label}: aborted`, "warning");
			return signal?.aborted === true;
		};
		const setup = await recallSetup(ctx, opts.fold, label);
		if (!setup) {
			stop();
			return;
		}
		const skipped = errors.map((e) => `${e} (not asked)`);
		const judgeCalls = questions.length * 2 * (opts.judgeTwice ? 2 : 1);
		ctx.ui.notify(
			`${label}: ${toAsk} questions × 2 contexts = ${toAsk * 2} answers` +
				(questions.length > toAsk ? ` (${questions.length - toAsk} reused from ${reusePath})` : "") +
				` + up to ${judgeCalls} judge calls` +
				(opts.tools ? `, each answer may take up to ${RECALL_TOOL_ROUNDS} lookup rounds` : ", no lookup tools") +
				(errors.length ? ` · ${errors.length} sections of the file not usable` : ""),
			"info",
		);
		const byNumber = new Map(setup.turns.map((t) => [t.number, t]));
		const locate = (n: number | undefined): QuestionResult["location"] => {
			if (n === undefined) return undefined;
			const t = byNumber.get(n);
			if (!t) return "missing";
			if (t.index >= setup.cutIndex) return "kept";
			return setup.detail.has(t.userEntryId) ? "detail" : "older";
		};
		const counter = { calls: 0 };
		const bar = new Progress(ctx, "protokoll recall", undefined, 240);
		const answer = recallAnswerer(ctx, setup.branch, bar, opts.tools, counter);
		const steps = questions.map((q) =>
			reuseOf(q)
				? { judge: bar.add(`${q.id} · judge (answers reused)`) }
				: {
						a: bar.add(`${q.id} ${q.kind} · A (with state of work)`),
						b: bar.add(`${q.id} ${q.kind} · B (without)`),
						judge: bar.add(`${q.id} · judge`),
					},
		);
		const rows: QuestionResult[] = [];
		try {
			for (let i = 0; i < questions.length; i++) {
				if (stop()) break;
				const q = questions[i];
				const st = steps[i];
				const old = reuseOf(q);
				let ansA: { text?: string; toolCalls?: number };
				let ansB: { text?: string; toolCalls?: number };
				if (old) {
					ansA = old.a;
					ansB = old.b;
				} else {
					ansA = await answer(`${setup.textA}\n\n${askText(q)}`, st.a as Step);
					if (stop()) break;
					ansB = await answer(`${setup.textB}\n\n${askText(q)}`, st.b as Step);
					if (stop()) break;
				}
				// a reused answer was given with tools when the old report counted its lookups
				const withTools = old ? old.a.toolCalls !== undefined : opts.tools;
				const t = q.kind === "fact" && q.turn !== undefined ? byNumber.get(q.turn) : undefined;
				const record = t ? recordOf(setup.protocols.get(t.userEntryId)) : "";
				bar.start(st.judge);
				const rate = (text: string | undefined) =>
					recallJudge(
						ctx,
						text,
						withTools,
						q.answer,
						() => questionJudgePrompt(q, text ?? "", record),
						counter,
						opts.judgeTwice,
					);
				const ra = await rate(ansA.text);
				const rb = await rate(ansB.text);
				bar.finish(st.judge, true, `A ${ra.verdict} · B ${rb.verdict}`);
				if (withTools) {
					ra.toolCalls = ansA.toolCalls ?? 0;
					rb.toolCalls = ansB.toolCalls ?? 0;
				}
				const location = locate(q.kind === "abstain" ? undefined : q.turn);
				rows.push({ q, a: ra, b: rb, ...(location ? { location } : {}) });
			}
		} finally {
			bar.skipRest();
			bar.close();
		}
		if (!rows.length) return;
		const withState = recallTotals(rows.map((r) => r.a));
		const withoutState = recallTotals(rows.map((r) => r.b));
		pi.appendEntry<RecallEntryData>(RECALL_ENTRY, {
			version: 2,
			at: new Date().toISOString(),
			items: rows.length,
			turns: rows.map((r) => r.q.turn).filter((n): n is number => typeof n === "number"),
			withState,
			withoutState,
			modelCalls: counter.calls,
			fold: opts.fold,
			tools: opts.tools,
			questions: path,
		});
		const short = `recall question set (${rows.length} questions${opts.tools ? ", with lookup tools" : ""}): ${questionSummaryLine(rows)} · ${counter.calls} model calls`;
		const text = `${questionReport(rows, {
			file: path,
			fold: opts.fold,
			tools: opts.tools,
			modelCalls: counter.calls,
			skipped,
			...(reusePath ? { reused: { file: reusePath, count: questions.length - toAsk } } : {}),
		}).join("\n")}\n`;
		await writeReport(ctx, reportPath, text, "protokoll-recall-questions", short);
	}

	const SUB = [
		"status",
		"show",
		"export",
		"stats",
		"recall",
		"pin",
		"unpin",
		"on",
		"off",
		"reload",
		"rebuild",
		"repair",
	];
	/** German names of the first versions, still accepted. */
	const ALIASES: Record<string, string> = {
		zeigen: "show",
		anheften: "pin",
		lösen: "unpin",
		loesen: "unpin",
		an: "on",
		aus: "off",
		"neu-laden": "reload",
		"stand-neu": "rebuild",
		heilen: "repair",
	};

	pi.registerCommand("protokoll", {
		description:
			"Session protocol: status | show | export [file] | stats [--file <path>] | recall [n] [--tools] [--fold] [--seed N] [--file <path>] | recall --make-questions [N] [--abstain K] [--update K] [--file <path>] | recall --questions <file> [--no-tools] [--fold] [--reuse <results.md>] [--judge-twice] [--file <path>] | pin N | unpin N | on | off [--strip] | reload | rebuild | repair",
		getArgumentCompletions: (prefix) =>
			SUB.filter((s) => s.startsWith(prefix.trim())).map((s) => ({ value: s, label: s })),
		handler: async (args, ctx) => {
			const [given = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const sub = ALIASES[given] ?? given;
			const branch = plainBranch(ctx);
			const turns = collectTurns(branch);

			const turnArg = (): { userEntryId: string; number: number } | undefined => {
				const n = Number.parseInt(rest[0] ?? "", 10);
				const t = Number.isInteger(n) ? turns[n - 1] : undefined;
				if (!t) ctx.ui.notify(`turn "${rest[0] ?? ""}" does not exist (1–${turns.length})`, "error");
				return t;
			};

			switch (sub) {
				case "status": {
					const protocols = collectProtocols(branch);
					const written = turns.filter((t) => protocols.get(t.userEntryId)?.fields).length;
					const state = latestFoldState(branch, branch.length);
					const pins = [...collectPins(branch)]
						.map((id) => turns.find((t) => t.userEntryId === id)?.number)
						.filter(Boolean);
					const compactions = branch.filter((e) => e.type === "compaction") as (PlainEntry & {
						timestamp?: string;
						tokensBefore?: number;
					})[];
					const own = compactions.filter(
						(e) => (e.details as { protokoll?: boolean } | undefined)?.protokoll === true,
					);
					const lastC = compactions[compactions.length - 1];
					const when = lastC?.timestamp
						? new Date(lastC.timestamp).toLocaleString(undefined, {
								day: "2-digit",
								month: "2-digit",
								hour: "2-digit",
								minute: "2-digit",
							})
						: "";
					const compactInfo = compactions.length
						? ` · compacted ${compactions.length}× (${own.length} protokoll, ${compactions.length - own.length} Pi)` +
							(when ? `, last ${when}` : "") +
							(lastC?.tokensBefore ? ` at ${fmt(lastC.tokensBefore)} tokens` : "")
						: " · not compacted yet";
					ctx.ui.notify(
						`protokoll ${enabled ? "on" : strip ? "off (section out of the prompt)" : "off (note withdraws it)"}` +
							(config.inline ? "" : " · afterwards only (nothing in the prompt)") +
							(config.stateOfWork ? "" : " · no state of work") +
							` · ${turns.length} turns, ${written} with protocol` +
							` · pinned: ${pins.length ? pins.join(", ") : "none"}` +
							` · compaction: ${config.compaction} · kept: ${config.keepRecentTurns} turns / ${config.keepRecentPercent} %` +
							` · detail ≤ ${config.detailMaxTokens}, status ≤ ${config.statusMaxTokens} tokens` +
							(state ? ` · state covers turns ${state.folded || "–"}` : " · no state yet") +
							compactInfo,
						"info",
					);
					return;
				}
				case "show":
				case "export": {
					const keepFrom =
						turns.length > config.keepRecentTurns ? turns[turns.length - config.keepRecentTurns] : undefined;
					const a = await assemble(branch, keepFrom ? keepFrom.index : branch.length, false, ctx, false);
					const text =
						"<!-- Preview without model call: turns not yet folded into the state appear as single lines. -->\n" +
						a.summary;
					if (sub === "show") {
						if (ctx.hasUI) await ctx.ui.editor("Session protocol (view only, changes are discarded)", text);
						else ctx.ui.notify(text, "info");
						return;
					}
					const name = rest.join(" ") || `protokoll-${ctx.sessionManager.getSessionId()}.md`;
					const file = outputPath(name, ctx.cwd);
					if (existsSync(file)) {
						const ok = ctx.hasUI && (await ctx.ui.confirm("Overwrite file?", file));
						if (!ok) {
							ctx.ui.notify(`not exported, ${file} already exists`, "warning");
							return;
						}
					}
					writeFileSync(
						file,
						`${text}\n${diagnosticAppendix(branch, config, rebuildRequested(branch))}\n`,
						"utf8",
					);
					ctx.ui.notify(`protocol exported: ${file}`, "info");
					return;
				}
				case "pin":
				case "unpin": {
					const t = turnArg();
					if (!t) return;
					pi.appendEntry<PinEntryData>(PIN_ENTRY, { userEntryId: t.userEntryId, pinned: sub === "pin" });
					ctx.ui.notify(
						sub === "pin" ? `turn ${t.number} is kept in full at compaction` : `turn ${t.number} unpinned`,
						"info",
					);
					return;
				}
				case "on":
				case "off": {
					const wantsStrip = sub === "off" && rest.some((a) => a === "--strip" || a === "-strip" || a === "strip");
					const on = sub === "on";
					if (enabled === on && (on || strip === wantsStrip)) {
						ctx.ui.notify(
							on
								? "protokoll is already enabled"
								: `protokoll is already disabled (${strip ? "section and tools are out of the prompt" : "the note withdraws the section, which stays"})`,
							"info",
						);
						return;
					}
					enabled = on;
					const wasStrip = strip;
					strip = on ? false : wantsStrip;
					pi.appendEntry<StateEntryData>(STATE_ENTRY, { enabled, ...(strip ? { strip: true } : {}) });
					syncTool();
					if (!config.inline) {
						// nothing in the prompt to switch: the protocol is simply requested or not after each answer
						ctx.ui.notify(
							on
								? "protokoll enabled for this session – the protocol is requested after every final answer; the prompt stays untouched"
								: strip
									? "protokoll disabled for this session – no protocol is requested any more and the protocol tools go out of the prompt (the next request reads the whole context again, once)"
									: 'protokoll disabled for this session – no protocol is requested any more; the protocol tools answer "pi-protokoll is disabled"',
							"info",
						);
						return;
					}
					const projected = projectedMessages(ctx);
					const inPrompt = currentSections(projected)[SECTION_KEY] !== undefined;
					if (!on) {
						// the note is only needed while the model still reads the rules somewhere: in the prompt or from an enabling note
						if (!strip && (inPrompt || switchNoteSeen(projected, true)))
							pi.sendMessage(
								{
									customType: SWITCH_MESSAGE,
									content: DISABLED_NOTE,
									display: true,
									details: { enabled: false },
								},
								{ triggerTurn: false },
							);
						ctx.ui.notify(
							strip
								? "protokoll disabled – the section leaves the system prompt and the protocol tools go with it, so the next request reads the whole context again (once)"
								: 'protokoll disabled for this session – the system prompt keeps its exact text and a note withdraws it, so the prefix cache stays; the protocol tools answer "pi-protokoll is disabled"',
							"info",
						);
						return;
					}
					// a session that never had the section keeps the prefix as it is and gets the rules as a message;
					// with no system message in the context (just compacted) or after a strip the section goes into the prompt
					if (hasSystemMessage(projected) && inPrompt)
						pi.sendMessage(
							{ customType: SWITCH_MESSAGE, content: ENABLED_NOTE, display: true, details: { enabled: true } },
							{ triggerTurn: false },
						);
					else if (!wasStrip && hasSystemMessage(projected))
						pi.sendMessage(
							{
								customType: SWITCH_MESSAGE,
								content: enabledRulesNote(sectionText()),
								display: true,
								details: { enabled: true },
							},
							{ triggerTurn: false },
						);
					ctx.ui.notify(
						`protokoll enabled for this session – ${
							inPrompt
								? "the section is still in the system prompt and a note brings it back"
								: wasStrip
									? "the section goes back into the system prompt, so the next request reads the whole context again (once)"
									: "the section was never in the system prompt, so its rules come as a message and the prompt stays unchanged"
						} · turns older than this have no protocol and are compacted as shortened transcripts; /protokoll repair writes theirs`,
						"info",
					);
					return;
				}
				case "rebuild": {
					pi.appendEntry(REBUILD_ENTRY, { requested: Date.now() });
					ctx.ui.notify(
						"protokoll: the next compaction rebuilds the state of work from the protocols of all older turns (takes longer)",
						"info",
					);
					return;
				}
				case "repair": {
					if (!protocolModel(ctx, config.auxiliaryModel).model) {
						ctx.ui.notify("protokoll: no model selected", "error");
						return;
					}
					await ctx.waitForIdle();
					const r = await repair(ctx);
					pi.appendEntry(REBUILD_ENTRY, { requested: Date.now() });
					const parts = [
						r.written ? `${r.written} protocols written` : "",
						r.supplemented ? `${r.supplemented} turns given index and tags` : "",
						r.failed ? `${r.failed} without result (running /protokoll repair again continues there)` : "",
					].filter(Boolean);
					ctx.ui.notify(
						`protokoll: ${parts.join(", ") || "all protocols are already in the current form"}. Compacting now and rebuilding the state of work from all protocols.`,
						r.failed ? "warning" : "info",
					);
					ctx.compact({
						onError: (error) =>
							ctx.ui.notify(
								/Nothing to compact|Already compacted/.test(error.message)
									? "protokoll: too little is new since the last compaction, so Pi does not compact yet. The state of work is rebuilt automatically at the next compaction."
									: `protokoll: compaction failed (${error.message}); the rebuild stays requested for the next compaction`,
								"info",
							),
					});
					return;
				}
				case "stats": {
					const stats = sessionStats(branch);
					const at = rest.findIndex((a) => a === "--file" || a === "-file" || a === "file");
					const name = at >= 0 ? rest.slice(at + 1).join(" ") : "";
					const report = (rows: typeof stats.rows) =>
						[
							...statsTable({ rows, totals: stats.totals }),
							"",
							...statsTotalsLines(stats),
							"",
							"Legend:",
							...STATS_LEGEND.map((l) => `  ${l}`),
						].join("\n");
					if (name) {
						const file = outputPath(name, ctx.cwd);
						const calls = lookupTable(stats.totals.lookups);
						if (existsSync(file)) {
							const ok = ctx.hasUI && (await ctx.ui.confirm("Overwrite file?", file));
							if (!ok) {
								ctx.ui.notify(`protokoll: not written, ${file} already exists`, "warning");
								return;
							}
						}
						const lookups = calls.length
							? `\n## Lookups\n\nEvery call of protocol_search, protocol_read and protocol_turn the model made itself, with the turn it was made in.\n\n${calls.join("\n")}\n`
							: "";
						writeFileSync(file, `# protokoll stats\n\n${report(stats.rows)}\n${lookups}`, "utf8");
						ctx.ui.notify(`protokoll: stats written: ${file}`, "info");
						return;
					}
					// the newest compactions fit into a notification; the full table needs --file
					const shown = stats.rows.slice(-8);
					const hidden = stats.rows.length - shown.length;
					ctx.ui.notify(
						`protokoll stats: ${statsSummary(stats)}` +
							(hidden ? `\n  ${hidden} earlier compaction${hidden === 1 ? "" : "s"} not shown` : "") +
							`\n\n${report(shown)}\n\n/protokoll stats --file <path> writes the whole table.`,
						"info",
					);
					return;
				}
				case "recall": {
					// the test asks the model on its own; while a turn runs it would disturb it
					if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
						ctx.ui.notify(
							"protokoll recall: the agent is still working – run it once the turn has ended",
							"warning",
						);
						return;
					}
					const of = (name: string): string | undefined => {
						const i = rest.indexOf(`--${name}`);
						return i >= 0 ? rest[i + 1] : undefined;
					};
					const valueFlags = [
						"--seed",
						"--file",
						"--questions",
						"--abstain",
						"--update",
						"--make-questions",
						"--reuse",
					];
					const values = new Set(valueFlags.map((f) => rest.indexOf(f) + 1).filter((i) => i > 0));
					const num = (name: string): number | undefined => {
						const v = Number.parseInt(of(name) ?? "", 10);
						return Number.isFinite(v) && v >= 0 ? v : undefined;
					};
					if (rest.includes("--make-questions")) {
						// --make-questions N: N fact questions, a fifth of that each for abstain and update
						const fact = Math.min(num("make-questions") ?? 40, MAX_GENERATED_QUESTIONS);
						const fifth = Math.max(fact >= 3 ? 1 : 0, Math.round(fact / 5));
						await runMakeQuestions(
							{ fact, abstain: num("abstain") ?? fifth, update: num("update") ?? fifth },
							{ seed: num("seed") ?? 0, file: of("file") ?? "" },
							ctx,
						);
						return;
					}
					const set = of("questions");
					if (set) {
						await runQuestionSet(
							set,
							{
								fold: rest.includes("--fold"),
								tools: !rest.includes("--no-tools"),
								file: of("file") ?? "",
								reuse: of("reuse") ?? "",
								judgeTwice: rest.includes("--judge-twice"),
							},
							ctx,
						);
						return;
					}
					// the count is the first plain number that is not the value of a flag
					const n = Number.parseInt(rest.find((arg, i) => !values.has(i) && /^\d+$/.test(arg)) ?? "", 10);
					if (Number.isFinite(n) && n > RECALL_MAX_ITEMS)
						ctx.ui.notify(`protokoll recall: at most ${RECALL_MAX_ITEMS} items per run`, "warning");
					const count = Math.max(1, Math.min(Number.isFinite(n) ? n : RECALL_DEFAULT_ITEMS, RECALL_MAX_ITEMS));
					await runRecall(
						count,
						{
							fold: rest.includes("--fold"),
							tools: rest.includes("--tools"),
							seed: num("seed") ?? 0,
							file: of("file") ?? "",
						},
						ctx,
					);
					return;
				}
				case "reload": {
					reload(ctx);
					ctx.ui.notify("protokoll: configuration reloaded", "info");
					return;
				}
				default:
					ctx.ui.notify(`unknown: ${sub}. Possible: ${SUB.join(", ")}`, "error");
			}
		},
	});
}
