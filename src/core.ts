/**
 * protokoll – pure logic (no Pi runtime): configuration, protocol block parsing,
 * turn bookkeeping, cut selection, the tiered compaction summary and turn search.
 *
 * Kept free of runtime calls so it can be unit-tested with plain data.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// ============================================================================
// Configuration
// ============================================================================

export interface ProtocolConfig {
	/** Master switch. `/protokoll off` overrides it per session. */
	enabled: boolean;
	/** Tag name of the block the model writes, e.g. <protocol>…</protocol>. */
	tag: string;
	/** Soft length limit written into the system prompt. */
	maxWords: number;
	/** Remove the block from the stored answer (it lives on as a protocol entry). */
	strip: boolean;
	/**
	 * true: the system prompt asks the model to end every final answer with the block (a follow-up
	 * request only fills the gaps). false: nothing is added to the system prompt and the model never
	 * sees the format while it works; the block is requested after every final answer in an extra
	 * request that repeats the unchanged chat context plus one instruction carrying the format.
	 */
	inline: boolean;
	/** Ask the model again right after a final answer that carried no block (always on when `inline` is false). */
	followUp: boolean;
	/** Thinking level of the extension's requests WITHOUT the chat context (backfill from transcript, state, review); "off" turns thinking off. */
	followUpReasoning: "off" | "minimal" | "low" | "medium" | "high";
	/** Thinking level of the review of rules and open items (comparing every rule with the later ones profits from thinking). */
	consolidateReasoning: "off" | "minimal" | "low" | "medium" | "high";
	/** Output limit of requests that repeat the chat context (follow-up, backfill of the last turn); they think at the chat's level, and thinking counts against it. */
	followUpMaxTokens: number;
	/** Hard time limit for the follow-up request. */
	followUpTimeoutMs: number;
	/**
	 * Model for this extension's own requests (follow-up, backfill, state review, repair) as
	 * "provider/model", for example "openai/gpt-4.1-mini". Empty means: use the session's model.
	 * The model of the normal chat is never changed by this.
	 */
	auxiliaryModel: string;
	/** "protocol": build the compaction summary from the protocol; "default": leave compaction to Pi. */
	compaction: "protocol" | "default";
	/** Let the model tidy rules and open items once per compaction (the turn log is never rewritten). */
	consolidate: boolean;
	/** Review rules and open items only on every n-th compaction (1 = every compaction). */
	consolidateEvery: number;
	/**
	 * Keep the state of work: a text the model rewrites at every compaction to cover the turns that leave
	 * the detail tier. false: no such text and no fold requests; the index gets the status budget the text
	 * would have had, and what is older stays reachable through the index and the lookup tools.
	 */
	stateOfWork: boolean;
	/**
	 * Topic focus (needs the state of work): every protocol names the topic of its turn (`topic:`),
	 * the state of work is written as one section per topic, and at compaction only the topics of the
	 * recent turns are shown in full; every other topic gets one line. protocol_state returns any
	 * topic in full. The choice is made at compaction only, so the summary stays the same between
	 * compactions (prefix cache).
	 */
	topicFocus: boolean;
	/**
	 * With topicFocus: when a user message matches a topic that was shown as one line, its full state
	 * is added as a message after the user message (append-only, so the prefix cache stays valid); each
	 * topic at most once between two compactions.
	 */
	topicAutoload: boolean;
	/** At most this many topics added per user message by topicAutoload. */
	topicAutoloadMax: number;
	/**
	 * Lookup hints: a user message that matches turns no longer in the context (older than the detail
	 * tier) gets one line per such turn as a message after it, so the model knows where to look; it
	 * still decides whether to read them. Append-only (prefix cache); each turn at most once between
	 * two compactions.
	 */
	lookupHints: boolean;
	/** At most this many turns per user message for lookupHints. */
	lookupHintsMax: number;
	/**
	 * protocol_read, protocol_search and lookup hints mark a turn when a later turn worked on the same
	 * subject (same topic, or at least two shared tags): its protocol may be outdated.
	 */
	outdatedNotes: boolean;
	/** Keep at most this many of the latest turns in full. */
	keepRecentTurns: number;
	/** …and at most this share of the context window (percent). The smaller limit wins. */
	keepRecentPercent: number;
	/** Quote every user message verbatim in the summary. */
	keepUserMessages: boolean;
	/** Longer user messages are cut in the summary (the original stays reachable via the tool). */
	userMessageMaxChars: number;
	/** Register the tool that returns the original text of an earlier turn. */
	lookupTool: boolean;
	/** Output limit of that tool, in tokens (≈ 4 characters each). */
	lookupMaxTokens: number;
	/** Size limit for each pinned turn inside the summary, in tokens. */
	pinnedMaxTokens: number;
	/** Size limit for the digest of a turn without protocol, in tokens. */
	digestMaxTokens: number;
	/** Hard limit for the detailed tier (newest condensed turns: user message + protocol). */
	detailMaxTokens: number;
	/** Hard limit for the status (rules, files, open items, state of work) covering everything older. */
	statusMaxTokens: number;
	/** Input size of one model call that folds turns into the state of work. */
	foldChunkTokens: number;
	/** Register the tool that searches earlier turns. */
	searchTool: boolean;
	/** Maximum hits returned by that tool. */
	searchMaxResults: number;
	/** Write the protocol of an interrupted turn afterwards: when the session continues, at the latest at compaction. */
	backfill: boolean;
	/**
	 * When an interrupted turn (Esc, error, output limit) gets its protocol. "compaction": at the next
	 * compaction, where the cache is rebuilt anyway; the next prompt starts without waiting.
	 * "next-turn": at the end of the next turn, after its own protocol, while the answer is being read.
	 * Both send the context up to and including that turn plus one instruction, so the model sees what
	 * it saw then and nothing later. On an engine whose cache follows only the last request (llama.cpp
	 * with one slot), "next-turn" makes the following prompt read the newest turn again.
	 */
	interruptedProtocol: "compaction" | "next-turn";
	/** At most this many turns are backfilled from their transcript in one compaction. */
	backfillMaxPerCompaction: number;
	/** Input size of the transcript a backfill request reads, in tokens. */
	backfillTranscriptTokens: number;
	/** Output limit of a backfill request; thinking counts against it. */
	backfillMaxTokens: number;
}

export const DEFAULT_CONFIG: ProtocolConfig = {
	enabled: true,
	tag: "protocol",
	maxWords: 250,
	strip: true,
	inline: false,
	followUp: true,
	followUpReasoning: "off",
	consolidateReasoning: "low",
	followUpMaxTokens: 16384,
	followUpTimeoutMs: 600_000,
	auxiliaryModel: "",
	compaction: "protocol",
	consolidate: true,
	consolidateEvery: 1,
	stateOfWork: true,
	topicFocus: false,
	topicAutoload: false,
	topicAutoloadMax: 2,
	lookupHints: false,
	lookupHintsMax: 3,
	outdatedNotes: true,
	keepRecentTurns: 3,
	keepRecentPercent: 10,
	keepUserMessages: true,
	userMessageMaxChars: 4000,
	lookupTool: true,
	lookupMaxTokens: 8000,
	pinnedMaxTokens: 8000,
	digestMaxTokens: 1500,
	detailMaxTokens: 30000,
	statusMaxTokens: 8000,
	foldChunkTokens: 12000,
	searchTool: true,
	searchMaxResults: 10,
	backfill: true,
	interruptedProtocol: "compaction",
	backfillMaxPerCompaction: 8,
	backfillTranscriptTokens: 12000,
	backfillMaxTokens: 4096,
};

/** Lower bounds that keep the tiers workable. */
const MINIMUM: Partial<Record<keyof ProtocolConfig, number>> = {
	statusMaxTokens: 800,
	foldChunkTokens: 2000,
	searchMaxResults: 1,
	maxWords: 20,
	followUpMaxTokens: 128,
	backfillTranscriptTokens: 2000,
	backfillMaxTokens: 512,
	consolidateEvery: 1,
};

export const CONFIG_FILE_NAME = "protokoll.json";

/**
 * "provider/model" as it is written in protokoll.json. Split at the first slash, so model ids that
 * contain slashes work too. Returns null for anything that is not such a reference.
 */
export function parseModelRef(ref: string): { provider: string; id: string } | null {
	const at = ref.indexOf("/");
	if (at <= 0 || at === ref.length - 1) return null;
	const provider = ref.slice(0, at).trim();
	const id = ref.slice(at + 1).trim();
	return provider && id ? { provider, id } : null;
}

/**
 * Pi's Cursor path has no session mapping for the direct requests this extension makes, so asking
 * that provider directly fails. Detected from the model itself, without knowing the Cursor SDK.
 */
export function isUnsupportedModelCall(model: { provider?: string; api?: string }): boolean {
	return model.provider === "cursor" || model.api === "cursor-sdk";
}

/** Validates one raw config object; unknown keys and wrong types are reported, not applied. */
export function mergeConfig(base: ProtocolConfig, raw: unknown, source: string, warnings: string[]): ProtocolConfig {
	if (raw === undefined || raw === null) return base;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push(`${source}: erwartet ein JSON-Objekt`);
		return base;
	}
	const out: ProtocolConfig = { ...base };
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!(key in DEFAULT_CONFIG)) {
			warnings.push(`${source}: unknown key "${key}" ignored`);
			continue;
		}
		const k = key as keyof ProtocolConfig;
		const expected = typeof DEFAULT_CONFIG[k];
		if (typeof value !== expected) {
			warnings.push(`${source}: "${key}" must be of type ${expected} – ignored`);
			continue;
		}
		if (k === "compaction" && value !== "protocol" && value !== "default") {
			warnings.push(`${source}: "compaction" must be "protocol" or "default" – ignored`);
			continue;
		}
		if (k === "interruptedProtocol" && value !== "compaction" && value !== "next-turn") {
			warnings.push(`${source}: "interruptedProtocol" must be "compaction" or "next-turn" – ignored`);
			continue;
		}
		if (
			(k === "followUpReasoning" || k === "consolidateReasoning") &&
			!["off", "minimal", "low", "medium", "high"].includes(value as string)
		) {
			warnings.push(`${source}: "${k}" invalid – ignored`);
			continue;
		}
		if (k === "tag" && !/^[A-Za-z][A-Za-z0-9_-]*$/.test(value as string)) {
			warnings.push(`${source}: "tag" may only contain letters, digits, - and _ – ignored`);
			continue;
		}
		if (k === "auxiliaryModel" && (value as string) !== "" && !parseModelRef(value as string)) {
			warnings.push(`${source}: "auxiliaryModel" must be "provider/model" or empty – ignored`);
			continue;
		}
		if (expected === "number" && (!Number.isFinite(value as number) || (value as number) < 0)) {
			warnings.push(`${source}: "${key}" must be a non-negative number – ignored`);
			continue;
		}
		const min = MINIMUM[k];
		if (min !== undefined && (value as number) < min) {
			warnings.push(`${source}: "${key}" must be at least ${min} – ignored`);
			continue;
		}
		if (k === "keepRecentPercent" && (value as number) > 90) {
			warnings.push(`${source}: "keepRecentPercent" must be at most 90 – ignored`);
			continue;
		}
		(out as unknown as Record<string, unknown>)[k] = value;
	}
	return out;
}

/** Global file in the agent directory, then a project file in <cwd>/.pi/ (project wins). */
export function loadConfig(agentDir: string, cwd: string): { config: ProtocolConfig; warnings: string[] } {
	const warnings: string[] = [];
	let config = { ...DEFAULT_CONFIG };
	for (const file of [join(agentDir, CONFIG_FILE_NAME), join(cwd, ".pi", CONFIG_FILE_NAME)]) {
		if (!existsSync(file)) continue;
		try {
			config = mergeConfig(config, JSON.parse(readFileSync(file, "utf8")), file, warnings);
		} catch (error) {
			warnings.push(`${file}: unreadable (${error instanceof Error ? error.message : String(error)})`);
		}
	}
	return { config, warnings };
}

// ============================================================================
// The block the model writes
// ============================================================================

export interface ProtocolFields {
	result: string[];
	decision: string[];
	files: string[];
	open: string[];
	rule: string[];
	revoke: string[];
	/** One-line summary for the index, written by the model with the turn (absent in older protocols). */
	index?: string[];
	/** Search terms chosen by the model to find the turn again (absent in older protocols). */
	tags?: string[];
	/** Name of the subject the turn worked on, reused across turns (topicFocus; absent otherwise). */
	topic?: string[];
	/** Hinted turns (T42) or loaded topics that did not help this turn (only when something was offered). */
	unhelpful?: string[];
	other: string[];
}

const FIELD_ALIASES: Record<string, Exclude<keyof ProtocolFields, "other">> = {
	result: "result",
	results: "result",
	outcome: "result",
	decision: "decision",
	decisions: "decision",
	file: "files",
	files: "files",
	open: "open",
	todo: "open",
	todos: "open",
	rule: "rule",
	rules: "rule",
	revoke: "revoke",
	revoked: "revoke",
	index: "index",
	summary: "index",
	tags: "tags",
	tag: "tags",
	keywords: "tags",
	topic: "topic",
	topics: "topic",
	subject: "topic",
	unhelpful: "unhelpful",
	useless: "unhelpful",
	"not helpful": "unhelpful",
	"open items": "open",
	"open questions": "open",
	"open points": "open",
	"next steps": "open",
	"key decisions": "decision",
	"files changed": "files",
	"changed files": "files",
	"modified files": "files",
	"files touched": "files",
	"index line": "index",
};

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };

/**
 * Undoes the escaping models sometimes apply to a protocol line (used when a line read as written
 * has no key): Markdown backslash escapes before
 * punctuation (`result\|`, `\*\*Result:\*\*`, `\- item`, `foo\_bar`) and HTML entities (`&gt;`,
 * `&#124;`, `&#x7C;`). A backslash before a letter or digit stays (`C:\temp`, `\n` in code).
 */
export function unescapeProtocolText(line: string): string {
	return line
		.replace(/\\([!-/:-@[-`{-~])/g, "$1")
		.replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (m, dec, hex, name) => {
			if (dec) return String.fromCodePoint(Number(dec));
			if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
			return ENTITIES[name.toLowerCase()] ?? m;
		});
}

/**
 * Splits a block body into lines. A block written on one line with literal "\n" sequences (JSON
 * habit) is split at those, but only when it has no real line breaks and a piece starts with a key.
 */
export function blockLines(body: string): string[] {
	const lines = body.split(/\r?\n/);
	if (lines.length !== 1 || !/\\n/.test(body)) return lines;
	const parts = body.split(/\\n/);
	// only when the pieces start with keys: "printf(\"\\n\")" in a value stays one line
	return parts.slice(1).some((part) => matchKeyLine(part) !== undefined) ? parts : lines;
}

/**
 * How far from the documented spelling a key line is. Each block is read at the lowest level at
 * which it has a key, and only with that level's spellings, so a block written correctly never
 * reads `index = 0` in a value as a key (see readBlock):
 * - 0: as documented, `key: value`, optionally after `-`, `*` or `•`;
 * - 1: same separator, other dress: full-width `：`, `**Result:**`, `"result": …`, `## Result`,
 *   numbered lists, multi-word names (`open items`), escaped forms (`\*\*Result:\*\*`, `result\:`);
 * - 2: separators that rarely start a value line: `|`, `->`, `=>`;
 * - 3: separators common in code and prose, only as a last resort: `=` and ` - `.
 */
export type KeyLevel = 0 | 1 | 2 | 3;

export interface KeyLine {
	key: Exclude<keyof ProtocolFields, "other">;
	value: string;
	level: KeyLevel;
	/** how the line deviates, for the notice and the stats: "separator |", "heading", … ("" at level 0) */
	spelling: string;
	/** false for a heading or emphasised key alone on its line */
	separator: boolean;
}

/**
 * Reads one "key: value" line of a protocol block. A known key is always required, so prose does
 * not count. `maxLevel` limits the spellings accepted (see KeyLevel). The line is read as written
 * first, so values keep their backslashes; escaped forms are tried only when that finds no key.
 */
export function matchKeyLine(line: string, maxLevel: KeyLevel = 3): KeyLine | undefined {
	const strict = /^[-*•]?\s*([A-Za-z]+)\s*:\s*(.*)$/.exec(line.trim());
	const strictKey = strict ? FIELD_ALIASES[strict[1].toLowerCase()] : undefined;
	if (strict && strictKey) return { key: strictKey, value: strict[2].trim(), level: 0, spelling: "", separator: true };
	if (maxLevel < 1) return undefined;
	const plain = readLenientKeyLine(line, maxLevel);
	if (plain) return plain;
	const unescaped = unescapeProtocolText(line);
	if (unescaped === line) return undefined;
	const r = matchKeyLine(unescaped, maxLevel);
	return r ? { ...r, level: Math.max(1, r.level) as KeyLevel, spelling: r.spelling || "escaped" } : undefined;
}

function readLenientKeyLine(line: string, maxLevel: KeyLevel): KeyLine | undefined {
	let s = line.trim();
	const heading = /^#{1,6}\s+/.test(s);
	const numbered = /^(?:\d{1,3}[.)]|\+)\s+/.test(s);
	s = s.replace(/^(?:#{1,6}\s+|[-*•+]\s+|\d{1,3}[.)]\s+)/, "");
	const m =
		/^(\*\*|__|\*|_|")?\s*([A-Za-z][A-Za-z ]{0,24}?)\s*(\*\*|__|\*|_|")?\s*(?:(:|：|\||=>|->|=|\s-\s)\s*(\*\*|__)?\s*(.*)|$)/.exec(
			s,
		);
	if (!m) return undefined;
	const name = m[2].toLowerCase().replace(/\s+/g, " ");
	const key = FIELD_ALIASES[name];
	if (!key) return undefined;
	const sep = m[4]?.trim();
	let level: KeyLevel;
	let spelling: string;
	if (sep === undefined) {
		// no separator: only a heading or an emphasised key alone on its line opens a key
		if (!heading && !(m[1] && m[3] && m[1] !== '"')) return undefined;
		level = 1;
		spelling = heading ? "heading" : "emphasised key";
	} else if (sep === ":" || sep === "：") {
		level = 1;
		spelling =
			sep === "："
				? "full-width colon"
				: heading
					? "heading"
					: m[1] === '"'
						? "quoted key"
						: m[1] || m[3] || m[5]
							? "emphasised key"
							: numbered
								? "numbered"
								: name.includes(" ")
									? "multi-word key"
									: "other dress";
	} else if (sep === "|" || sep === "->" || sep === "=>") {
		level = 2;
		spelling = `separator ${sep}`;
	} else {
		level = 3;
		spelling = `separator ${sep}`;
	}
	if (level > maxLevel) return undefined;
	if (sep === undefined) return { key, value: "", level, spelling, separator: false };
	let value = (m[6] ?? "").trim();
	if (m[1] === '"')
		value = value
			.replace(/,$/, "")
			.replace(/^"(.*)"$/, "$1")
			.trim();
	return { key, value, level, spelling, separator: true };
}

/**
 * A block as readBlock read it. `level`, `spelling` and `example` are what the stored protocol entry
 * keeps as `lenient` (ProtocolEntryData.lenient) when the level is above 0.
 */
export interface ReadBlock {
	fields: ProtocolFields;
	/** level the block was read at (0 = as documented) */
	level: KeyLevel;
	/** with level > 0: how it deviated and the first line that did */
	spelling?: string;
	example?: string;
}

/**
 * Reads a block body with the separators of its most regular key line, and never with riskier ones:
 * the lowest separator level any line reaches decides (dress like headings or bold, level 1, is
 * always allowed). A block with one documented `key:` line is therefore read without `|`, `=` or
 * ` - `, so `index = 0` or `files - see above` in a value stay values; a block written only with
 * `|` gets `|` (and headings), but not `=`. Lines without a key continue the previous key.
 */
export function readBlock(body: string): ReadBlock | undefined {
	const lines = blockLines(body);
	let sepLevel: KeyLevel | undefined;
	for (const line of lines) {
		const m = matchKeyLine(line);
		if (m?.separator && (sepLevel === undefined || m.level < sepLevel)) sepLevel = m.level;
	}
	const maxLevel = Math.max(1, sepLevel ?? 1) as KeyLevel;
	const fields = emptyFields();
	let current: keyof ProtocolFields | undefined;
	let any = false;
	let deviation: { spelling: string; example: string; level: KeyLevel } | undefined;
	const push = (k: keyof ProtocolFields, v: string) => {
		fields[k] = [...(fields[k] ?? []), v];
	};
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line) continue;
		const m = matchKeyLine(line, maxLevel);
		if (m) {
			if (m.level > 0 && (!deviation || m.level > deviation.level))
				deviation = { spelling: m.spelling, example: line.slice(0, 60), level: m.level };
			current = m.key;
			if (m.value) {
				push(m.key, m.value);
				any = true;
			}
			continue;
		}
		const value = line.replace(/^[-*•]\s*/, "");
		if (current) push(current, value);
		else fields.other.push(value);
		any = true;
	}
	if (!any) return undefined;
	// "open: none" stays in the list: it marks an explicitly empty list (see currentOpenItems)
	return deviation ? { fields, ...deviation } : { fields, level: 0 };
}

/** A turn that ended early: its last answer was aborted, failed or hit the output limit. */
export function stoppedEarly(turn: { entries: { message?: { role?: string; stopReason?: string } }[] }): boolean {
	const last = [...turn.entries].reverse().find((e) => e.message?.role === "assistant")?.message;
	return ["aborted", "error", "length"].includes(last?.stopReason ?? "");
}

export function isNoneItem(value: string): boolean {
	return /^(none|nothing|-|n\/a|keine|nichts)(\s+(new|further|more|neu|neue|neuen|weitere|weiteren))?(\s+(rules?|items?|vorgaben|punkte))?\.?$/i.test(
		value.trim(),
	);
}

export function emptyFields(): ProtocolFields {
	return {
		result: [],
		decision: [],
		files: [],
		open: [],
		rule: [],
		revoke: [],
		index: [],
		tags: [],
		topic: [],
		unhelpful: [],
		other: [],
	};
}

const TOPIC_FORMAT_LINE =
	"topic: the subject this turn worked on in 1-4 words, a name you reuse for every turn on the same subject (e.g. leaf palette, terrain shader); one per line if it worked on several";

/** The block with its keys and the closing rules; shared by the system prompt section and the requests that carry the format themselves. */
function blockFormatLines(config: ProtocolConfig): string[] {
	const t = config.tag;
	return [
		`<${t}>`,
		"result: what this turn produced or answered, 1-3 sentences",
		"decision: one decision or agreement per line, repeat the key for more",
		"files: paths of files created or changed, comma separated, nothing else (no comments or commit ids)",
		'open: the complete list of items still open after this turn, one per line; write "open: none" when nothing is open',
		"rule: a standing instruction from the user about HOW to work that applies from now on, only if the user gave it IN THIS TURN, one per line; not a decision about the code, not a finding, not a plan; earlier rules are kept automatically, so never repeat them and leave the key out when there is no new one",
		"revoke: an earlier rule the user withdrew",
		"index: one line of at most 20 words that will stand for this turn among hundreds of others once the details are gone; name the subject and the outcome (what is now true, decided or known), not the activity",
		"tags: 3-6 search terms, comma separated, that you would type into protocol_search to find this turn again: the specific names of what it was about (identifiers, files, parameters, effects, and the user's own words for the topic in their language); no words that fit almost every turn of this session",
		...(config.topicFocus ? [TOPIC_FORMAT_LINE] : []),
		`</${t}>`,
		"",
		`Leave out keys with nothing to report, except open. Stay under ${config.maxWords} words. Write the block in English, whatever language the conversation uses. Copy names, numbers, paths and identifiers exactly. Do not mention the block in your answer.`,
	];
}

export function systemPromptSection(config: ProtocolConfig): string {
	return [
		"At the very end of every final answer to the user (not in intermediate messages that call tools), append a protocol block.",
		"The harness removes it from the visible answer and uses it to keep long sessions within the context window, so it must stand on its own without the rest of the conversation.",
		"The block is plain text written at the end of your answer; it is not a tool, so never call a tool to write it.",
		"",
		...blockFormatLines(config),
	].join("\n");
}

/**
 * Fixed section about how this session works, in the chat's system prompt in both modes (`inline` or
 * not) while the extension is on:
 * - the model has no readout of its context fill level and invents one now and then, which leads to
 *   advice to start a fresh chat; the note states the facts and the allowed behaviour instead;
 * - older turns are compacted into a session protocol, and the lookup tools exist from then on; the
 *   model rarely looks anything up on its own (5 calls in 224 turns in one long session), so the note
 *   says when to: for a value, decision, rule or wording that is no longer visible in full.
 * Worded conditionally ("once older turns have been compacted"), because the tools are declared only
 * after the first compaction and the text must never change within a session (prefix cache).
 * Requests that only ask for a block leave it out.
 */
export const LONG_CHAT_NOTE = [
	"Session context: This session is compacted automatically from per-turn protocols,",
	"so it can run almost indefinitely. Unless this turn explicitly gives you a fill",
	"level or a session recommendation from the harness or an extension, you have no",
	"information about how full your context is: never state or estimate a fill level,",
	"never claim you were told to start a new session, and never stop work for that",
	"reason. Suggest a fresh session only if the user asks or you can name a concrete,",
	"verifiable reason (e.g. the same error recurring after repeated corrections) — the",
	"user decides.",
	"",
	"Once older turns have been compacted, they appear as a session protocol: the state",
	"of work, an index of older turns and the latest turns in detail. Details are left",
	"out there. From then on the tools protocol_search, protocol_read and protocol_turn",
	"are available. When you need a value, a decision, a rule or the exact wording from",
	"a turn that is no longer visible in full, look it up instead of guessing or",
	"inferring it from the summary. Whatever is still visible in the conversation needs",
	"no lookup.",
].join("\n");

export const FOLLOW_UP_PROMPT = (tag: string) =>
	`Your previous answer did not end with the <${tag}> block. Write only that block for the turn above, exactly as the system prompt describes. Output nothing else.`;

/** The last turn stopped early (aborted, error, output limit); asked when the session continues or compacts. */
export const INTERRUPTED_PROMPT = (tag: string) =>
	`Your work on the turn above was interrupted before it finished. Do not continue it and do not call tools. Write only the <${tag}> block for that turn as the system prompt describes it: what was actually done so far, decisions taken, files changed, and under open what is still unfinished. Output nothing else.`;

/** The context is condensed while the turn is still running. */
export const PROGRESS_PROMPT = (tag: string) =>
	`The context is about to be condensed while you are still working on the turn above; you will continue afterwards. Do not call tools now. Write only the <${tag}> block for the work so far as the system prompt describes it, with everything still to do for this turn under open. Output nothing else.`;

/**
 * With `inline: false` the system prompt says nothing about the block, so the request that asks for
 * it has to carry the format. The three requests below replace FOLLOW_UP_PROMPT, INTERRUPTED_PROMPT
 * and PROGRESS_PROMPT in that mode; with `inline: true` they return those unchanged. The format
 * stands at the very end, after the unchanged chat context, so a prefix cache still reads only
 * the new tokens.
 */
function withFormat(config: ProtocolConfig, request: string): string {
	return [request, "", ...blockFormatLines(config)].join("\n");
}

export function followUpRequest(config: ProtocolConfig): string {
	if (config.inline) return FOLLOW_UP_PROMPT(config.tag);
	return withFormat(
		config,
		`The turn above is finished. Write its session protocol now: a short record of what the turn produced, what was decided and what is still open, which stands in for the turn once the conversation is condensed. Do not continue the task and do not call tools. Output only the <${config.tag}> block, in this format:`,
	);
}

export function interruptedRequest(config: ProtocolConfig): string {
	if (config.inline) return INTERRUPTED_PROMPT(config.tag);
	return withFormat(
		config,
		`Your work on the turn above was interrupted before it finished. Do not continue it and do not call tools. Write its session protocol: what was actually done so far, decisions taken, files changed, and under open what is still unfinished. Output only the <${config.tag}> block, in this format:`,
	);
}

export function progressRequest(config: ProtocolConfig): string {
	if (config.inline) return PROGRESS_PROMPT(config.tag);
	return withFormat(
		config,
		`The context is about to be condensed while you are still working on the turn above; you will continue afterwards. Do not call tools now. Write the session protocol for the work so far, with everything still to do for this turn under open. Output only the <${config.tag}> block, in this format:`,
	);
}

/** index and tags for stored protocols that have none, several turns per request (/protokoll repair). */
export function supplementPrompt(items: { number: number; user: string; fields: ProtocolFields }[]): string {
	const blocks = items.map(({ number, user, fields }) =>
		[
			`### T${number}`,
			`User: ${user}`,
			...fields.result.map((r) => `Result: ${r}`),
			...fields.decision.map((d) => `Decision: ${d}`),
			...(fields.files.length ? [`Files: ${fields.files.join(", ")}`] : []),
		].join("\n"),
	);
	return [
		"Below are stored protocols of earlier turns of one long working session. Each lacks two lines that are needed for its index. Write them for every turn, based only on what is given:",
		"",
		"index: one line of at most 20 words that will stand for this turn among hundreds of others once the details are gone; name the subject and the outcome (what is now true, decided or known), not the activity",
		"tags: 3-6 search terms, comma separated, that you would type into a keyword search to find this turn again: the specific names of what it was about (identifiers, files, parameters, effects, and the user's own words for the topic in their language); no words that fit almost every turn of this session, and choose them so that these turns can be told apart",
		"",
		"Answer in English (the user's own words may stay in their language), in exactly this form and nothing else:",
		"T<number>",
		"index: ...",
		"tags: ...",
		"",
		...blocks,
	].join("\n");
}

/** Turn number -> index/tags from the answer to supplementPrompt; incomplete entries are left out. */
export function parseSupplement(text: string): Map<number, { index: string[]; tags: string[] }> {
	const out = new Map<number, { index: string[]; tags: string[] }>();
	let current: { index: string[]; tags: string[] } | undefined;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim().replace(/^[-*•#\s]+/, "");
		const head = /^\[?T(\d+)\]?:?$/i.exec(line);
		if (head) {
			current = { index: [], tags: [] };
			out.set(Number(head[1]), current);
			continue;
		}
		const m = /^(index|tags)\s*:\s*(.+)$/i.exec(line);
		if (m && current) current[m[1].toLowerCase() as "index" | "tags"].push(m[2].trim());
	}
	for (const [n, v] of out) if (!v.index.length || !v.tags.length) out.delete(n);
	return out;
}

/** Protocol of an earlier turn written from its transcript (no conversation context). */
export function backfillPrompt(config: ProtocolConfig, turnNumber: number, transcript: string): string {
	return [
		`Below is the transcript of turn ${turnNumber} of a long working session between a user and an assistant with tools. No protocol was written for it.`,
		"Write the protocol block for this turn in the following format. Base it only on the transcript; when the turn was interrupted, describe what was done so far and put unfinished work under open.",
		"",
		systemPromptSection(config),
		"",
		"<transcript>",
		transcript,
		"</transcript>",
		"",
		`Output only the <${config.tag}> block.`,
	].join("\n");
}

/**
 * Ranges of fenced code blocks and inline code spans. A tag quoted inside them is an example, not
 * protocol, so neither extraction nor display may touch it.
 */
export function codeRanges(text: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	const fence = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g;
	for (let m = fence.exec(text); m; m = fence.exec(text)) {
		const start = m[1] === "\n" ? m.index + 1 : m.index;
		ranges.push([start, start + m[0].length - m[1].length]);
	}
	const span = /`[^`\n]+`/g;
	for (let m = span.exec(text); m; m = span.exec(text)) ranges.push([m.index, m.index + m[0].length]);
	// the other two ways Markdown quotes: blockquote lines ("> …") and indented code blocks (lines
	// with four spaces or a tab after a blank line or the start, outside fences)
	let pos = 0;
	let previousBlank = true;
	let inIndented = false;
	for (const line of text.split("\n")) {
		const start = pos;
		const end = pos + line.length;
		pos = end + 1;
		const fenced = insideRanges(ranges, start);
		const blank = line.trim() === "";
		if (!fenced && /^ {0,3}>/.test(line)) ranges.push([start, end]);
		inIndented = !fenced && !blank && /^(?: {4}|\t)/.test(line) && (inIndented || previousBlank);
		if (inIndented) ranges.push([start, end]);
		previousBlank = blank;
	}
	return ranges;
}

function insideRanges(ranges: Array<[number, number]>, pos: number): boolean {
	return ranges.some(([a, b]) => pos >= a && pos < b);
}

function atLineStart(text: string, pos: number): boolean {
	return /^[ \t]*$/.test(text.slice(0, pos).split("\n").pop() ?? "");
}

/** True when the text carries at least one known protocol key on a line of its own. */
export function hasProtocolKeys(text: string): boolean {
	return blockLines(text).some((line) => matchKeyLine(line) !== undefined);
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Turns escaped forms of the block the model sometimes writes back into plain tags, so that
 * extraction and hiding see the same block:
 * - `&lt;protocol&gt;`, `\<protocol\>`, `<\/protocol>` outside code become `<protocol>` / `</protocol>`;
 * - a fenced code block that ends the answer and holds nothing but the block loses its fence,
 *   unless the line before it ends with a colon ("Example:"), which marks a quoted example.
 * Everything else, including examples quoted in code, stays as it is.
 */
export function normalizeBlockMarkup(text: string, tag: string): string {
	const t = escapeRegExp(tag);
	const fence = /(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n[ \t]*\3[ \t]*\s*$/;
	const f = fence.exec(text);
	if (f) {
		const start = f.index + f[1].length;
		const before = text.slice(0, start).trimEnd();
		const inner = f[4].trim();
		const opens = new RegExp(`^(?:<|&lt;|\\\\<)\\\\?${t}(?:\\\\?>|&gt;)`, "i");
		if (opens.test(inner) && hasProtocolKeys(inner) && !before.endsWith(":")) {
			text = `${text.slice(0, start)}${inner}\n`;
		}
	}
	const escaped = new RegExp(`(?:&lt;|\\\\?<)(\\\\?/)?\\\\?(${t})(?:\\\\?>|&gt;)`, "gi");
	const ranges = codeRanges(text);
	return text.replace(escaped, (m: string, slash: string | undefined, name: string, offset: number) =>
		insideRanges(ranges, offset) ? m : `<${slash ? "/" : ""}${name}>`,
	);
}

/**
 * Finds the protocol block and returns the answer without it. Escaped tags and a fence around the
 * whole block are undone first (normalizeBlockMarkup). Tags inside code are skipped. A block
 * that closes the answer wins; otherwise the last closed block is used and the text after it stays
 * in the answer. An unclosed tag counts only when it opens a line and is followed by protocol keys
 * (the model stopped early); a tag quoted inside a sentence is left alone.
 */
export function extractBlock(original: string, tag: string): { body: string | undefined; rest: string } {
	const text = normalizeBlockMarkup(original, tag);
	const ranges = codeRanges(text);
	const closeLen = tag.length + 3;
	const openRe = new RegExp(`<${tag}>`, "gi");
	const closeRe = new RegExp(`</${tag}>`, "i");
	const closed: Array<{ open: number; openLen: number; end: number }> = [];
	const unclosed: Array<{ open: number; openLen: number }> = [];
	for (let m = openRe.exec(text); m; m = openRe.exec(text)) {
		if (insideRanges(ranges, m.index)) continue;
		const after = text.slice(m.index + m[0].length);
		const close = closeRe.exec(after);
		if (close)
			closed.push({ open: m.index, openLen: m[0].length, end: m.index + m[0].length + close.index + closeLen });
		else unclosed.push({ open: m.index, openLen: m[0].length });
	}
	let chosen: { open: number; openLen: number; end?: number } | undefined;
	for (let i = closed.length - 1; i >= 0 && !chosen; i--) {
		if (text.slice(closed[i].end).trim() === "") chosen = closed[i];
	}
	if (!chosen && closed.length) chosen = closed[closed.length - 1];
	if (!chosen) {
		for (let i = unclosed.length - 1; i >= 0; i--) {
			const u = unclosed[i];
			if (atLineStart(text, u.open) && hasProtocolKeys(text.slice(u.open + u.openLen))) {
				chosen = u;
				break;
			}
		}
	}
	if (!chosen) return { body: undefined, rest: original };
	const end = chosen.end ?? text.length;
	const body = text.slice(chosen.open + chosen.openLen, end - (chosen.end ? closeLen : 0));
	const tail = chosen.end ? text.slice(end) : "";
	const rest = (text.slice(0, chosen.open).replace(/\s+$/, "") + (tail.trim() ? `\n\n${tail.trim()}` : "")).trimEnd();
	return { body: body.trim(), rest };
}

/**
 * Hides complete blocks and, while streaming, a block that has started but not finished. Escaped
 * tags and a fence around the whole block are undone first, as in extractBlock. Blocks
 * quoted in code stay visible, and a tag that does not open a line counts as prose.
 */
export function hideBlocks(original: string, tag: string, streaming: boolean): string {
	const markdown = normalizeBlockMarkup(original, tag);
	const ranges = codeRanges(markdown);
	const full = new RegExp(`\\s*<${tag}>[\\s\\S]*?</${tag}>\\s*`, "gi");
	let out = "";
	let from = 0;
	for (let m = full.exec(markdown); m; m = full.exec(markdown)) {
		// the match starts with the whitespace before the tag; the tag itself decides whether it is quoted
		if (insideRanges(ranges, m.index + m[0].indexOf("<"))) continue;
		out += `${markdown.slice(from, m.index)}\n`;
		from = m.index + m[0].length;
	}
	out += markdown.slice(from);
	if (streaming) {
		const code = codeRanges(out);
		const openRe = new RegExp(`<${tag}>`, "gi");
		for (let m = openRe.exec(out); m; m = openRe.exec(out)) {
			if (insideRanges(code, m.index) || !atLineStart(out, m.index)) continue;
			out = out.slice(0, m.index);
			break;
		}
		// an opening tag that is still being typed: "<pro", "<protoc"…
		const lt = out.lastIndexOf("<");
		if (
			lt >= 0 &&
			out.length - lt <= tag.length + 1 &&
			`<${tag}>`.toLowerCase().startsWith(out.slice(lt).toLowerCase()) &&
			atLineStart(out, lt)
		) {
			out = out.slice(0, lt);
		}
	}
	// nothing hidden: show the answer as written, escapes included
	return out === markdown ? original.trimEnd() : out.trimEnd();
}

/** The fields of a block body (see readBlock for how it is read). */
export function parseBlock(body: string): ProtocolFields | undefined {
	return readBlock(body)?.fields;
}

// ============================================================================
// Session data in plain form
// ============================================================================

/** The parts of Pi's session entries this module reads. */
export interface PlainEntry {
	id: string;
	type: string;
	customType?: string;
	data?: unknown;
	message?: PlainMessage;
	summary?: string;
	firstKeptEntryId?: string | null;
	tokensBefore?: number;
	timestamp?: string;
	details?: unknown;
	/** custom_message: the text the model sees. */
	content?: unknown;
	/** context_edit: the entry it rewrites, and the new content (null omits the target from the context). */
	targetId?: string;
	replacement?: unknown;
	/** compaction: the system message Pi carries over, so the prompt outlives the cut. */
	systemMessage?: PlainMessage;
}

export interface PlainMessage {
	role: string;
	content?: unknown;
	toolName?: string;
	stopReason?: string;
	errorMessage?: string;
	/** system message: single sections the prompt was patched with (null removes one) */
	sections?: Record<string, string | null>;
}

export const PROTOCOL_ENTRY = "protokoll";
export const PIN_ENTRY = "protokoll-pin";
export const STATE_ENTRY = "protokoll-state";
/** Marker: rebuild the state of work at the next compaction (/protokoll rebuild). */
export const REBUILD_ENTRY = "protokoll-rebuild";
/** index/tags written later for a protocol that has none (/protokoll repair). The German name is stored in sessions and stays. */
export const SUPPLEMENT_ENTRY = "protokoll-ergaenzung";
/** How the last compaction pass went, with the time of every step. Written by the extension itself. */
export const COMPACT_ENTRY = "protokoll-compact";

export interface SupplementEntryData {
	userEntryId: string;
	turn: number;
	index: string[];
	tags: string[];
}

export interface CompactStepData {
	label: string;
	/** wait becomes skipped: the pass ended before this step ran. */
	state: "ok" | "fail" | "skipped";
	/** wall time of the step in ms, 0 when it never ran */
	ms: number;
	note?: string;
	/** characters the model sent in this step: answer text and thinking apart (absent in older entries) */
	textChars?: number;
	thinkingChars?: number;
}

/** What the compaction pass did – the numbers, shared by the entry and the export. */
export interface CompactCounts {
	tokensBefore?: number;
	condensedTurns?: number;
	detailTurns?: number;
	keptTurns?: number;
	missingTurns?: number;
	backfilled?: number;
	newlyFolded?: number;
	pending?: number;
	dropped?: string[];
	error?: string;
}

export interface CompactEntryData extends CompactCounts {
	version: 1;
	/** protocol: this extension wrote the summary; no_room or failed: Pi summarizes instead. */
	outcome: "protocol" | "no_room" | "failed";
	/** when the pass started and how long it took */
	startedAt: string;
	durationMs: number;
	/** the steps of the progress widget, with their times */
	steps: CompactStepData[];
	/** the lines the user saw as notifications during the pass */
	notes: string[];
}

/**
 * What the context looked like right after a compaction. The numbers exist only here: a session
 * written by an older version has none of them, and `/protokoll stats` shows "–" for those instead
 * of guessing. Custom entry, so nothing in here is ever sent to the model.
 */
export const COMPACT_AFTER_ENTRY = "protokoll-compact-after";

export interface CompactAfterData {
	version: 1;
	/** the compaction entry these numbers describe */
	compactionEntryId: string;
	/** true: this extension wrote the summary, false: Pi's own compaction */
	fromExtension: boolean;
	/** tokens in the context when the cut was triggered, as Pi counted them */
	tokensBefore?: number;
	/** everything the model sees after the cut: system prompt + summary + kept turns */
	totalAfter: number;
	/** the system prompt part of totalAfter */
	systemPrompt: number;
	/** only the text the compaction wrote */
	summary: number;
	/** turns still in the context word for word */
	keptVerbatim: number;
	contextWindow?: number;
}

/**
 * Live line of a running pass on the shared extension bus (`pi.events`). Nothing is stored in the
 * session here: the durable record stays the single COMPACT_ENTRY above. pi-webapp shows these
 * lines in the browser, the console shows them as its widget.
 */
export const PROGRESS_CHANNEL = "pi-protokoll:progress";

export interface ProgressStep {
	version: 1;
	/** session of the run, so a listener can ignore other sessions */
	session: string;
	/** heading of the progress bar as the user sees it */
	title: string;
	/** 1-based index of the current step */
	step: number;
	/** total number of steps of the run */
	steps: number;
	/** label of the current step */
	label: string;
	state: "wait" | "run" | "ok" | "fail";
	/** wall time of the whole run so far */
	ms: number;
	/** every step of the run, in order, exactly as the console widget shows them */
	lines: ProgressStepLine[];
	/** last line of the run: the durable entry follows right after it */
	closed: boolean;
}

/** One step of a running pass: how far the model is, and how long the step already took. */
export interface ProgressStepLine {
	label: string;
	state: "wait" | "run" | "ok" | "fail";
	/** wall time of this step so far, null while it has not started */
	ms: number | null;
	/** characters the model has sent for this step so far, thinking included */
	chars: number;
	/** true while those characters are thinking instead of answer text */
	thinking: boolean;
	note?: string;
}

export interface ProgressEvent extends ProgressStep {
	/** which kind of run reports: compaction, repair, ... */
	run: string;
}

/** Seconds and minutes as a user reads them. */
export function compactDuration(ms: number): string {
	if (ms < 1000) return `${ms} ms`;
	if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`;
	if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
	return `${Math.floor(ms / 60_000)} m ${Math.round((ms % 60_000) / 1000)} s`;
}

/** One line for the console and for /protokoll export: what the pass did and how long it took. */
export function compactStatusLine(d: CompactEntryData): string {
	const head = `compaction in ${compactDuration(d.durationMs)}`;
	if (d.outcome === "no_room") return `${head}: no room – Pi summarizes`;
	if (d.outcome === "failed") return `${head}: failed – Pi summarizes`;
	const parts = [
		`${d.condensedTurns ?? 0} turns condensed`,
		`${d.detailTurns ?? 0} in detail`,
		`${d.keptTurns ?? 0} kept in full`,
	];
	if (d.missingTurns) parts.push(`${d.missingTurns} without protocol`);
	if (d.backfilled) parts.push(`${d.backfilled} written afterwards`);
	if (d.newlyFolded) parts.push(`${d.newlyFolded} newly folded`);
	if (d.pending) parts.push(`${d.pending} not folded yet`);
	if (d.dropped?.length) parts.push(`limit reached: ${d.dropped.join(", ")}`);
	return `${head}: ${parts.join(", ")}`;
}

/** True when /protokoll rebuild was given after the last compaction written by this extension. */
export function rebuildRequested(branch: PlainEntry[]): boolean {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e.type === "custom" && e.customType === REBUILD_ENTRY) return true;
		if (e.type === "compaction" && (e.details as { protokoll?: boolean } | undefined)?.protokoll === true)
			return false;
	}
	return false;
}

export interface ProtocolEntryData {
	version: 1;
	userEntryId: string;
	turn: number;
	/** inline: in the answer; followup: asked right after it; backfill: written later for an interrupted or missing turn. */
	source: "inline" | "followup" | "backfill" | "missing";
	fields?: ProtocolFields;
	raw?: string;
	/** set when the block deviated from the documented spelling and was read leniently */
	lenient?: { level: KeyLevel; spelling: string; example: string };
}

export interface PinEntryData {
	userEntryId: string;
	pinned: boolean;
}

export interface StateEntryData {
	enabled: boolean;
	/**
	 * Hard off (`/protokoll off --strip`): the section really leaves the system prompt and the
	 * tools are unregistered. Without it the prompt and the tool list stay exactly as they are and
	 * a note in the transcript withdraws the rules, which keeps the prefix cache valid.
	 */
	strip?: boolean;
}

/**
 * A turn is one run of the agent: the user message that started it, every message the user sent
 * while the agent was still working (steering), and all answers and tool calls up to the end.
 */
export interface Turn {
	/** 1-based, counted over runs on the current branch. */
	number: number;
	/** Id of the user message that started the run; protocols and pins are keyed by it. */
	userEntryId: string;
	/** Ids of all user messages in the run, the starting one first. */
	userEntryIds: string[];
	/** Position of the starting user message in the branch array. */
	index: number;
	/** Entries from the starting user message up to (excluding) the next run. */
	entries: PlainEntry[];
}

/**
 * Custom messages that carry the user's own input through a package (the answers to a web
 * question tool). Pi stores them as `custom_message` with the text at the top level, so they look
 * like notes from the harness and are not counted as user input. Their text is the user's decision
 * and the only record of it, so it must survive a condensation.
 */
const USER_INPUT_CUSTOM_TYPES = new Set(["pi-web.ask.answers"]);

export function isUserInput(e: PlainEntry): boolean {
	return e.type === "custom_message" && USER_INPUT_CUSTOM_TYPES.has(e.customType ?? "");
}

export function isUserMessage(e: PlainEntry): boolean {
	return (e.type === "message" && e.message?.role === "user") || isUserInput(e);
}

/**
 * True when a user message arrived while the agent was working: the message before it is a tool
 * result or an answer that asked for tools. Such a message continues the running turn.
 */
export function isSteering(branch: PlainEntry[], index: number): boolean {
	for (let i = index - 1; i >= 0; i--) {
		const e = branch[i];
		if (e.type !== "message" || !e.message) continue;
		const m = e.message;
		if (m.role === "toolResult") return true;
		if (m.role === "assistant") return m.stopReason === "toolUse";
		return false;
	}
	return false;
}

/** Entries Pi removed from the model's context (context_edit with replacement null, latest edit wins). */
export function omittedEntries(branch: PlainEntry[]): Set<string> {
	const latest = new Map<string, boolean>();
	for (const e of branch) {
		const edit = e as PlainEntry & { targetId?: string; replacement?: unknown };
		if (e.type === "context_edit" && typeof edit.targetId === "string")
			latest.set(edit.targetId, edit.replacement === null);
	}
	return new Set([...latest].filter(([, omitted]) => omitted).map(([id]) => id));
}

export function collectTurns(branch: PlainEntry[]): Turn[] {
	const turns: Turn[] = [];
	// answers Pi took back out of the context (e.g. a failed overflow recovery) are not part of a turn
	const omitted = omittedEntries(branch);
	for (let i = 0; i < branch.length; i++) {
		const e = branch[i];
		const current = turns[turns.length - 1];
		if (omitted.has(e.id) && !isUserMessage(e)) continue;
		// answers to a question tool arrive after that run ended, so the tool result before them is
		// not steering: the answers start the turn that works with them
		if (isUserInput(e) || (isUserMessage(e) && !(current && isSteering(branch, i)))) {
			turns.push({ number: turns.length + 1, userEntryId: e.id, userEntryIds: [e.id], index: i, entries: [e] });
		} else if (current) {
			current.entries.push(e);
			if (isUserMessage(e)) current.userEntryIds.push(e.id);
		}
	}
	return turns;
}

/** Maps every user message id to the id of the message that started its turn. */
function turnStarts(branch: PlainEntry[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const t of collectTurns(branch)) for (const id of t.userEntryIds) map.set(id, t.userEntryId);
	return map;
}

/** Position of every user message inside its turn (0 = the message that started it). */
function positionsInTurn(branch: PlainEntry[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const t of collectTurns(branch)) for (let i = 0; i < t.userEntryIds.length; i++) map.set(t.userEntryIds[i], i);
	return map;
}

/**
 * Protocol per turn, keyed by the turn's starting message. Several entries can belong to one turn
 * when older versions stored protocols under messages sent while the agent worked. The entry for
 * the LATEST of those messages wins, because it was written with the most of the run in view; among
 * entries for the same message the later one wins. A "missing" marker never replaces a written
 * protocol.
 */
export function collectProtocols(branch: PlainEntry[]): Map<string, ProtocolEntryData> {
	const starts = turnStarts(branch);
	const positions = positionsInTurn(branch);
	const map = new Map<string, { data: ProtocolEntryData; rank: number }>();
	for (const e of branch) {
		if (e.type === "custom" && e.customType === PROTOCOL_ENTRY && e.data && typeof e.data === "object") {
			const d = e.data as ProtocolEntryData;
			if (typeof d.userEntryId !== "string") continue;
			const key = starts.get(d.userEntryId) ?? d.userEntryId;
			const rank = positions.get(d.userEntryId) ?? 0;
			const prev = map.get(key);
			if (prev) {
				if (!d.fields && prev.data.fields) continue;
				if (d.fields && prev.data.fields && rank < prev.rank) continue;
			}
			map.set(key, { data: d, rank });
		}
	}
	// index and tags added later fill in what a protocol lacks; they never replace the model's own
	for (const e of branch) {
		if (e.type !== "custom" || e.customType !== SUPPLEMENT_ENTRY || !e.data || typeof e.data !== "object") continue;
		const s = e.data as SupplementEntryData;
		const prev = map.get(starts.get(s.userEntryId) ?? s.userEntryId);
		const f = prev?.data.fields;
		if (!prev || !f) continue;
		prev.data = {
			...prev.data,
			fields: {
				...f,
				index: f.index?.length ? f.index : s.index,
				tags: f.tags?.length ? f.tags : s.tags,
			},
		};
	}
	return new Map([...map].map(([k, v]) => [k, v.data]));
}

export function collectPins(branch: PlainEntry[]): Set<string> {
	const starts = turnStarts(branch);
	const pins = new Set<string>();
	for (const e of branch) {
		if (e.type === "custom" && e.customType === PIN_ENTRY && e.data && typeof e.data === "object") {
			const d = e.data as PinEntryData;
			const key = starts.get(d.userEntryId) ?? d.userEntryId;
			if (d.pinned) pins.add(key);
			else pins.delete(key);
		}
	}
	return pins;
}

/** All user messages of a turn; messages sent while the agent worked are marked. */
export function turnUserText(entries: PlainEntry[], maxChars = Infinity, note = "shortened"): string {
	const parts: string[] = [];
	for (const e of entries) {
		if (!isUserMessage(e)) continue;
		const text = clip(contentText(e.type === "custom_message" ? e.content : e.message?.content), maxChars, note);
		parts.push(parts.length ? `[while the assistant worked] ${text}` : text);
	}
	return parts.join("\n");
}

export function sessionEnabled(branch: PlainEntry[], fallback: boolean): boolean {
	return sessionState(branch, fallback).enabled;
}

/** How the last `/protokoll on|off` on this branch left the session. */
export function sessionState(branch: PlainEntry[], fallback: boolean): { enabled: boolean; strip: boolean } {
	let enabled = fallback;
	let strip = false;
	for (const e of branch) {
		if (e.type === "custom" && e.customType === STATE_ENTRY && e.data && typeof e.data === "object") {
			const d = e.data as StateEntryData;
			enabled = d.enabled !== false;
			strip = d.strip === true && !enabled;
		}
	}
	return { enabled, strip };
}

// ----------------------------------------------------------------------------
// Switching on and off inside a session
// ----------------------------------------------------------------------------

/** Custom message type of the notes inserted when the protocol is switched on or off. */
export const SWITCH_MESSAGE = "protokoll-switch";

/** Withdraws the protocol rules where the system prompt keeps them (soft off). */
export const DISABLED_NOTE =
	"[pi-protokoll disabled] Ignore the protocol section of the system prompt from here on: " +
	"do not write protocol blocks; the protocol tools are unavailable; older turns are no longer compacted from protocols.";

/** Refers back to the section, which is still in the system prompt. */
export const ENABLED_NOTE = "[pi-protokoll enabled] The protocol section of the system prompt applies again.";

/** The session ran without the section, so the rules come as a message instead of into the prefix. */
export const enabledRulesNote = (section: string): string =>
	`[pi-protokoll enabled] The following protocol rules apply from here on:\n${section}`;

/** The system messages the model currently has, with their sections applied in order. */
export interface ProjectedMessage {
	role: string;
	customType?: string;
	content?: unknown;
	details?: unknown;
	sections?: Record<string, string | null> | null;
}

/**
 * Sections the model currently has: every later system message patches single sections, and a null
 * value removes one. That is how Pi keeps the prompt a transcript delta instead of a new head.
 */
export function currentSections(messages: ProjectedMessage[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const m of messages) {
		if (m.role !== "system" || !m.sections) continue;
		for (const [name, value] of Object.entries(m.sections)) {
			if (value === null) delete out[name];
			else out[name] = value;
		}
	}
	return out;
}

/** Whether the context the model has carries a system message at all (false right after a compaction). */
export function hasSystemMessage(messages: ProjectedMessage[]): boolean {
	return messages.some((m) => m.role === "system");
}

/** A switch note the model still sees: true for an enabling note, false for a withdrawing one. */
export function switchNoteSeen(messages: ProjectedMessage[], on: boolean): boolean {
	return messages.some(
		(m) =>
			m.role === "custom" && m.customType === SWITCH_MESSAGE && (m.details as { enabled?: boolean })?.enabled === on,
	);
}

/** Notes about switching in the branch, with their position and the state they announce. */
export function switchEntries(branch: PlainEntry[]): { id: string; index: number; on: boolean }[] {
	const out: { id: string; index: number; on: boolean }[] = [];
	for (let i = 0; i < branch.length; i++) {
		const e = branch[i];
		if (e.type !== "custom_message" || e.customType !== SWITCH_MESSAGE) continue;
		out.push({ id: e.id, index: i, on: (e.details as { enabled?: boolean })?.enabled === true });
	}
	return out;
}

/** Entries a `context_edit` with a null replacement took out of the model context. */
export function editedAway(branch: PlainEntry[]): Set<string> {
	const gone = new Set<string>();
	for (const e of branch) {
		if (e.type === "context_edit" && e.replacement === null && typeof e.targetId === "string") gone.add(e.targetId);
	}
	return gone;
}

/** Whether a system message of this branch once put this section into the prompt (so it was only removed temporarily). */
export function sectionKnownToBranch(branch: PlainEntry[], name: string): boolean {
	for (const e of branch) {
		if (e.type !== "message" || e.message?.role !== "system") continue;
		const value = (e.message as { sections?: Record<string, string | null> }).sections?.[name];
		if (value !== undefined && value !== null) return true;
	}
	return false;
}

/**
 * Switch notes that contradict the state after a compaction. Pi copies the system message of the
 * branch onto the compaction entry, so the prompt (section included) survives a compaction while a
 * note can be cut away by it. Notes that still describe the state stay; ones that contradict it are
 * taken out of the context with an edit – the compaction broke the cache anyway.
 */
export function staleSwitchEntries(branch: PlainEntry[], state: { enabled: boolean; strip: boolean }): string[] {
	let compaction = -1;
	for (let i = 0; i < branch.length; i++) if (branch[i].type === "compaction") compaction = i;
	if (compaction < 0) return [];
	const gone = editedAway(branch);
	return (
		switchEntries(branch)
			.filter((s) => s.index < compaction && !gone.has(s.id))
			// hard off needs no note at all; otherwise keep the one that matches the state, drop its opposite
			.filter((s) => (state.strip ? true : state.enabled ? !s.on : s.on))
			.map((s) => s.id)
	);
}

// ============================================================================
// Text helpers
// ============================================================================

export function contentText(content: unknown, imageMarker = "[image]"): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		else if (b.type === "image") parts.push(imageMarker);
	}
	return parts.join("\n");
}

export function clip(text: string, maxChars: number, note: string): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars)).trimEnd()}\n[… ${text.length - maxChars} characters cut – ${note}]`;
}

function toolCallText(block: Record<string, unknown>, maxArgChars: number): string {
	const args =
		block.arguments && typeof block.arguments === "object" ? (block.arguments as Record<string, unknown>) : {};
	const argText = Object.entries(args)
		.map(([k, v]) => `${k}=${JSON.stringify(v)}`)
		.join(", ");
	return `${String(block.name)}(${argText.length > maxArgChars ? `${argText.slice(0, maxArgChars)}…` : argText})`;
}

/**
 * Text form of a turn. Thinking is left out; tool results are cut to `toolResultChars`
 * (0 = names only).
 */
export function serializeTurn(entries: PlainEntry[], toolResultChars: number, assistantChars = Infinity): string {
	const parts: string[] = [];
	for (const e of entries) {
		if (e.type === "branch_summary" && e.summary) {
			parts.push(`[Summary of a side branch the user left]: ${e.summary}`);
			continue;
		}
		if (isUserInput(e)) {
			const text = contentText(e.content);
			if (text) parts.push(`[User answered]: ${clip(text, 1200, "shortened")}`);
			continue;
		}
		if (e.type !== "message" || !e.message) continue;
		const m = e.message;
		if (m.role === "user") {
			parts.push(`[User]: ${contentText(m.content)}`);
		} else if (m.role === "assistant" && Array.isArray(m.content)) {
			const texts: string[] = [];
			const calls: string[] = [];
			for (const block of m.content as Record<string, unknown>[]) {
				if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
				else if (block?.type === "toolCall") calls.push(toolCallText(block, toolResultChars > 0 ? 400 : 120));
			}
			const text = texts.join("\n").trim();
			if (text)
				parts.push(`[Assistant]: ${assistantChars < text.length ? clip(text, assistantChars, "shortened") : text}`);
			if (calls.length) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
		} else if (m.role === "toolResult") {
			if (toolResultChars <= 0) continue;
			const text = contentText(m.content);
			if (text) parts.push(`[Tool result ${m.toolName ?? ""}]: ${clip(text, toolResultChars, "shortened")}`);
		} else if (m.role === "bashExecution") {
			const b = m as PlainMessage & { command?: string; output?: string; excludeFromContext?: boolean };
			if (!b.excludeFromContext && b.command)
				parts.push(`[User ran in the shell]: ${b.command}\n${clip(b.output ?? "", 1200, "output shortened")}`);
		} else if (m.role === "custom") {
			const text = contentText(m.content);
			if (text) parts.push(`[Note]: ${clip(text, 600, "shortened")}`);
		}
	}
	return parts.join("\n\n");
}

// ============================================================================
// Cut selection
// ============================================================================

export interface CutChoice {
	/** Entry id of the user message the kept part starts with. */
	firstKeptEntryId: string;
	/** Turns kept in full. */
	keptTurns: number;
	keptTokens: number;
}

/**
 * Keeps the latest whole turns: at most `keepTurns`, at most `budgetTokens`, and never all of them.
 * Returns undefined when not even the last turn fits; the caller then uses Pi's own cut,
 * which may land inside that turn.
 */
export function chooseCut(
	branch: PlainEntry[],
	turns: Turn[],
	keepTurns: number,
	budgetTokens: number,
	estimate: (e: PlainEntry) => number,
): CutChoice | undefined {
	if (turns.length < 2) return undefined;
	const maxKeep = Math.min(Math.max(1, Math.floor(keepTurns)), turns.length - 1);
	const suffix: number[] = new Array(branch.length + 1).fill(0);
	for (let i = branch.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + estimate(branch[i]);
	for (let k = maxKeep; k >= 1; k--) {
		const turn = turns[turns.length - k];
		const tokens = suffix[turn.index];
		if (tokens <= budgetTokens) return { firstKeptEntryId: turn.userEntryId, keptTurns: k, keptTokens: tokens };
	}
	return undefined;
}

// ============================================================================
// Sizes
// ============================================================================

/** One line of at most n characters. */
export function short(text: string, n: number): string {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length <= n ? one : `${one.slice(0, Math.max(0, n - 1))}…`;
}

/** Conservative token estimate for limits (English text ≈ 4 characters per token). */
export function tok(text: string): number {
	return Math.ceil(text.length / 3.5);
}

/** Cuts text to a token budget, preferably at a sentence or line end. */
export function clipToTokens(text: string, maxTokens: number, note = "cut at the size limit"): string {
	if (tok(text) <= maxTokens) return text;
	const marker = ` […${note}]`;
	const maxChars = Math.max(0, Math.floor(maxTokens * 3.5) - marker.length);
	let cut = text.slice(0, maxChars);
	const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
	if (end > maxChars * 0.6) cut = cut.slice(0, end + 1);
	return `${cut.trimEnd()}${marker}`;
}

/** Cuts text to a token budget keeping its start and (the larger part) its end; the middle is dropped. */
export function clipMiddle(text: string, maxTokens: number, note = "middle cut"): string {
	if (tok(text) <= maxTokens) return text;
	const marker = `\n[… ${note} …]\n`;
	const chars = Math.max(0, Math.floor(maxTokens * 3.5) - marker.length);
	const head = Math.floor(chars * 0.35);
	const tail = chars - head;
	let a = text.slice(0, head);
	const ae = a.lastIndexOf("\n");
	if (ae > head * 0.6) a = a.slice(0, ae);
	let b = text.slice(text.length - tail);
	const bs = b.indexOf("\n");
	if (bs >= 0 && bs < tail * 0.4) b = b.slice(bs + 1);
	return `${a.trimEnd()}${marker}${b.trimStart()}`;
}

/** Keeps items from the front while they fit; reports how many were left out. */
export function fitList(
	items: string[],
	maxTokens: number,
	render: (s: string) => string,
): { kept: string[]; dropped: number } {
	const kept: string[] = [];
	let used = 0;
	for (const item of items) {
		const t = tok(render(item)) + 1;
		if (used + t > maxTokens) break;
		kept.push(item);
		used += t;
	}
	return { kept, dropped: items.length - kept.length };
}

// ============================================================================
// Rules, open items, files
// ============================================================================

const norm = (s: string) =>
	s
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

/** Rules in order of appearance; a revoke removes every rule that contains it (or is contained by it). */
export function activeRules(protocols: ProtocolEntryData[], initial: string[] = []): string[] {
	let rules: string[] = [...initial];
	for (const p of protocols) {
		if (!p.fields) continue;
		for (const r of p.fields.revoke) {
			const nr = norm(r);
			if (nr) rules = rules.filter((x) => !norm(x).includes(nr) && !nr.includes(norm(x)));
		}
		for (const r of p.fields.rule) {
			if (isNoneItem(r)) continue;
			// the same rule restated in other words replaces the older wording
			rules = rules.filter((x) => similarity(x, r) < 0.6);
			rules.push(r);
		}
	}
	return rules;
}

const STOPWORDS = new Set(
	"a an the and or of to in on for with by is are be as at it its this that from not no only also when then than so if into per".split(
		" ",
	),
);

/** Content words of a text (lower case, no stop words). */
function contentWords(text: string): Set<string> {
	return new Set(
		norm(text)
			.split(" ")
			.filter((w) => w && !STOPWORDS.has(w)),
	);
}

/** Jaccard similarity of the content words of two texts (0..1). */
export function similarity(a: string, b: string): number {
	const x = contentWords(a);
	const y = contentWords(b);
	if (!x.size || !y.size) return norm(a) === norm(b) ? 1 : 0;
	let common = 0;
	for (const w of x) if (y.has(w)) common++;
	return common / (x.size + y.size - common);
}

/**
 * A file entry as the model wrote it, reduced to the path: comments in brackets and after a dash
 * are removed; entries that are no path at all ("earlier commit 9151618 …") are dropped.
 */
export function cleanFileEntry(entry: string): string | undefined {
	let f = entry.trim().replace(/^[`'"]+|[`'"]+$/g, "");
	f = f
		.replace(/\s+\([^)]*\)\s*$/, "")
		.replace(/\s+[—–-]\s.*$/, "")
		.trim();
	if (!f || /\s/.test(f) || isNoneItem(f)) return undefined;
	return f;
}

/** The latest protocol that states open items at all (an explicit "none" counts) is authoritative. */
export function currentOpenItems(protocols: ProtocolEntryData[]): string[] {
	const last = [...protocols].reverse().find((p) => (p.fields?.open.length ?? 0) > 0);
	return (last?.fields?.open ?? []).filter((o) => !isNoneItem(o));
}

/** Splits at commas that are not inside (), [] or {} – "a/{1,2}.ppm, b.c" gives two items. */
export function splitList(text: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let cur = "";
	for (const ch of text) {
		if ("([{".includes(ch)) depth++;
		else if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
		if ((ch === "," || ch === ";") && depth === 0) {
			out.push(cur);
			cur = "";
		} else cur += ch;
	}
	out.push(cur);
	return out.map((x) => x.trim()).filter(Boolean);
}

/** Tools whose calls change a file, with the argument names that hold its path. */
const WRITING_TOOLS = new Set(["edit", "write", "multiedit", "multi_edit", "str_replace", "create"]);
const PATH_ARGS = ["path", "file_path", "filePath", "file"];

/** Files changed by edit/write tool calls of a turn (relative to cwd when below it). */
export function toolCallFiles(entries: PlainEntry[], cwd?: string): string[] {
	const out: string[] = [];
	const base = cwd ? `${cwd.replace(/\/+$/, "")}/` : undefined;
	for (const e of entries) {
		const m = e.message;
		if (e.type !== "message" || m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const block of m.content as Record<string, unknown>[]) {
			if (block?.type !== "toolCall" || !WRITING_TOOLS.has(String(block.name).toLowerCase())) continue;
			const args = (block.arguments ?? {}) as Record<string, unknown>;
			const key = PATH_ARGS.find((k) => typeof args[k] === "string" && (args[k] as string).trim());
			if (!key) continue;
			let path = (args[key] as string).trim();
			if (base && path.startsWith(base)) path = path.slice(base.length);
			if (!out.includes(path)) out.push(path);
		}
	}
	return out;
}

/**
 * Files named in protocols and changed by tool calls, most recently touched first, with the turn
 * that touched them last.
 */
export function touchedFiles(
	protocols: ProtocolEntryData[],
	turns: Turn[] = [],
	cwd?: string,
): { path: string; turn: number }[] {
	const last = new Map<string, number>();
	const base = cwd ? `${cwd.replace(/\/+$/, "")}/` : undefined;
	const note = (path: string, turn: number) => {
		const cleaned = cleanFileEntry(path);
		if (!cleaned) return;
		let f = cleaned.replace(/^\.\//, "");
		// protocols name files absolute or relative; one spelling per file
		if (base && f.startsWith(base)) f = f.slice(base.length);
		if (f && !isNoneItem(f) && (last.get(f) ?? 0) <= turn) last.set(f, turn);
	};
	for (const p of protocols)
		for (const entry of p.fields?.files ?? []) for (const f of splitList(entry)) note(f, p.turn);
	for (const t of turns) for (const f of toolCallFiles(t.entries, cwd)) note(f, t.number);
	return [...last.entries()].map(([path, turn]) => ({ path, turn })).sort((a, b) => b.turn - a.turn);
}

/**
 * Summaries Pi wrote for side branches the user left (/tree with summary). They are part of the
 * model's context and sit inside the turn after which the user switched branches.
 */
export function branchSummaries(entries: PlainEntry[]): string[] {
	return entries
		.filter((e) => e.type === "branch_summary" && typeof e.summary === "string" && e.summary.trim())
		.map((e) => (e.summary as string).trim());
}

/**
 * Shell commands the user ran himself with "!" (not "!!", which stays out of the model's context).
 * Their output reached the model like a user message, so it is kept in the condensed turn too.
 */
export function userShellRuns(entries: PlainEntry[], maxChars: number): string[] {
	const out: string[] = [];
	for (const e of entries) {
		const m = e.message as
			| (PlainMessage & { command?: string; output?: string; excludeFromContext?: boolean })
			| undefined;
		if (e.type !== "message" || m?.role !== "bashExecution" || m.excludeFromContext || !m.command) continue;
		out.push(`User ran in the shell: ${m.command}\n${clip((m.output ?? "").trim(), maxChars, "output shortened")}`);
	}
	return out;
}

/** True when the turn has any assistant output or tool activity (worth a protocol). */
export function turnHasWork(turn: Turn): boolean {
	return turn.entries.some(
		(e) =>
			e.type === "message" &&
			e.message?.role === "assistant" &&
			Array.isArray(e.message.content) &&
			(e.message.content as Record<string, unknown>[]).some(
				(b) => (b?.type === "text" && String(b.text ?? "").trim()) || b?.type === "toolCall",
			),
	);
}

/** The protocol entries of the branch, with protocols written during this compaction laid over them. */
export function protocolsWith(
	branch: PlainEntry[],
	extra?: Map<string, ProtocolEntryData>,
): Map<string, ProtocolEntryData> {
	const map = collectProtocols(branch);
	for (const [id, p] of extra ?? []) if (p.fields) map.set(id, p);
	return map;
}

// ============================================================================
// Fold state: which turns the model-written "state of work" covers
// ============================================================================

export interface FoldState {
	/** 2: turn numbers counted per user message (before steering was merged); 3: per run. */
	version: 2 | 3;
	/** Model-written description of where the work stands, covering the folded turns. */
	narrative: string;
	/** Folded turn numbers as ranges, e.g. "1-40,45". */
	folded: string;
	/** Ids of compactions written by Pi (or older versions) already merged into the narrative. */
	foreignConsumed: string[];
	/** Rule list after the last review; later compactions start from it instead of all protocols. */
	rules?: string[];
	/** Turns up to this number are already contained in `rules`. */
	rulesThrough?: number;
	/** topicFocus: headings of the sections shown as one line in the summary of this compaction. */
	cold?: string[];
	/**
	 * How much longer than asked this model writes the state of work (measured tokens / target
	 * tokens, smoothed over the folds). Sets the next target so the answer lands under the limit
	 * without shortening. Absent until the first fold of a version that measures it.
	 */
	overshoot?: number;
}

/** Assumed before anything was measured: generous, so the first folds do not overrun the limit. */
export const INITIAL_OVERSHOOT = 1.5;
/** The answer should land at this share of the limit. */
export const FOLD_AIM = 0.9;
/** Words per token in the length target the model gets. */
export const WORDS_PER_TOKEN = 0.7;

/** Target length of a fold in tokens: the aim divided by how much the model overshoots. */
export function foldTargetTokens(limitTokens: number, overshoot: number | undefined): number {
	const o = Math.min(2.5, Math.max(0.7, overshoot ?? INITIAL_OVERSHOOT));
	return Math.floor(limitTokens * Math.min(FOLD_AIM, FOLD_AIM / o));
}

/**
 * The overshoot after one more measurement: half the old value, half the new one, so one odd
 * answer does not swing the target. A model writing shorter than asked lowers it, which relaxes the
 * target again up to the aim.
 */
export function nextOvershoot(previous: number | undefined, answerTokens: number, targetTokens: number): number {
	if (targetTokens <= 0 || answerTokens <= 0) return previous ?? INITIAL_OVERSHOOT;
	const measured = Math.min(2.5, Math.max(0.5, answerTokens / targetTokens));
	return previous === undefined ? measured : (previous + measured) / 2;
}

export function encodeRanges(numbers: Iterable<number>): string {
	const sorted = [...new Set(numbers)].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
	const parts: string[] = [];
	for (let i = 0; i < sorted.length; ) {
		let j = i;
		while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
		parts.push(i === j ? `${sorted[i]}` : `${sorted[i]}-${sorted[j]}`);
		i = j + 1;
	}
	return parts.join(",");
}

export function decodeRanges(text: string | undefined): Set<number> {
	const out = new Set<number>();
	for (const part of (text ?? "").split(",")) {
		const m = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
		if (!m) continue;
		const a = Number(m[1]);
		const b = m[2] ? Number(m[2]) : a;
		for (let n = a; n <= b && n - a < 100_000; n++) out.add(n);
	}
	return out;
}

export function isOwnCompaction(e: PlainEntry): boolean {
	const d = e.details as Record<string, unknown> | undefined;
	return e.type === "compaction" && !!d && d.protokoll === true;
}

/** The fold state of the latest compaction this extension wrote before `before`. */
export function latestFoldState(branch: PlainEntry[], before: number): FoldState | undefined {
	for (let i = Math.min(before, branch.length) - 1; i >= 0; i--) {
		const e = branch[i];
		if (!isOwnCompaction(e)) continue;
		const status = (e.details as { status?: FoldState }).status;
		if (!status || typeof status.narrative !== "string") continue;
		if (status.version === 3) return status;
		if (status.version === 2) return renumberLegacyState(branch, status);
	}
	return undefined;
}

/** Converts a state written when every user message counted as a turn to the run numbering. */
export function renumberLegacyState(branch: PlainEntry[], state: FoldState): FoldState {
	// a version-2 state was written when only plain user messages counted, so its numbers are read
	// with that rule: answers from a question tool (isUserInput) did not count then
	const userIds = branch.filter((e) => e.type === "message" && e.message?.role === "user").map((e) => e.id);
	const numberOf = new Map<string, number>();
	for (const t of collectTurns(branch)) for (const id of t.userEntryIds) numberOf.set(id, t.number);
	const map = (old: number) => numberOf.get(userIds[old - 1] ?? "") ?? old;
	const folded = [...decodeRanges(state.folded)].map(map);
	return {
		...state,
		version: 3,
		folded: encodeRanges(folded),
		narrative: state.narrative.replace(/\[T(\d+)\]/g, (_m, n: string) => `[T${map(Number(n))}]`),
	};
}

// ============================================================================
// The tiered summary
// ============================================================================

export interface SummaryInput {
	config: ProtocolConfig;
	branch: PlainEntry[];
	/** Index in `branch` where the kept part starts; everything before it is condensed. */
	cutIndex: number;
	/** True when the cut lies inside a turn (that turn's start is condensed as "in progress"). */
	splitTurn: boolean;
	/** Protocols written during this compaction (backfilled, or the progress of the turn in progress). */
	extraProtocols?: Map<string, ProtocolEntryData>;
	/** Rebuild the state of work from the protocols of all older turns instead of updating it. */
	rebuildState?: boolean;
}

export interface TurnBlock {
	turn: Turn;
	text: string;
	pinned: boolean;
	inProgress: boolean;
	missing: boolean;
}

export interface CompactionPlan {
	condensed: Turn[];
	/** Newest condensed turns (plus pinned ones) shown in detail, oldest first. */
	detail: TurnBlock[];
	/** Condensed turns not shown in detail. */
	older: Turn[];
	/** Older turns whose content is not yet in the state of work. */
	toFold: Turn[];
	/** Pi summaries (or ones from earlier versions) not yet merged into the state of work. */
	foreign: PlainEntry[];
	previous?: FoldState;
	/** Pinned turns that did not fit the detail budget. */
	pinnedDropped: number[];
	missingTurns: number;
}

function protocolLines(f: ProtocolFields): string[] {
	const lines: string[] = [];
	const topics = (f.topic ?? []).filter((x) => x.trim());
	if (topics.length) lines.push(`Topic: ${topics.join("; ")}`);
	for (const r of f.result) lines.push(`Result: ${r}`);
	for (const d of f.decision) lines.push(`Decision: ${d}`);
	if (f.files.length) lines.push(`Files: ${f.files.join(", ")}`);
	for (const o of f.other) lines.push(`Note: ${o}`);
	return lines;
}

function lastAssistantText(entries: PlainEntry[]): string {
	for (let i = entries.length - 1; i >= 0; i--) {
		const m = entries[i].message;
		if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		const text = (m.content as Record<string, unknown>[])
			.filter((b) => b?.type === "text" && typeof b.text === "string")
			.map((b) => b.text as string)
			.join("\n")
			.trim();
		if (text) return text;
	}
	return "";
}

export function renderDetailBlock(
	turn: Turn,
	protocol: ProtocolEntryData | undefined,
	opts: { config: ProtocolConfig; pinned: boolean; inProgress: boolean; entries: PlainEntry[] },
): string {
	const { config, pinned, inProgress, entries } = opts;
	const n = turn.number;
	const lines = [`### Turn ${n}${pinned ? " (pinned, full text)" : ""}${inProgress ? " (in progress)" : ""}`];
	if (pinned) {
		lines.push(
			clipToTokens(serializeTurn(entries, 4000), config.pinnedMaxTokens, `call protocol_turn(${n}) for the rest`),
		);
		return lines.join("\n");
	}
	if (config.keepUserMessages) {
		lines.push(`User: ${turnUserText(entries, config.userMessageMaxChars, `full text via protocol_turn(${n})`)}`);
	}
	if (protocol?.fields) {
		if (inProgress) lines.push("Progress so far (the turn continues after the condensed part):");
		lines.push(...protocolLines(protocol.fields));
		for (const b of branchSummaries(entries))
			lines.push(`Side branch explored and left: ${clip(b.replace(/\s+/g, " "), 1500, `see protocol_turn(${n})`)}`);
		if (config.keepUserMessages) lines.push(...userShellRuns(entries, 1200));
		if (inProgress)
			for (const o of protocol.fields.open.filter((x) => !isNoneItem(x))) lines.push(`Still to do: ${o}`);
	} else {
		const digest = serializeTurn(
			config.keepUserMessages ? entries.filter((e) => !isUserMessage(e)) : entries,
			300,
			1500,
		);
		if (!digest.trim()) {
			lines.push("(no answer recorded: the run was interrupted or failed before any output)");
		} else {
			lines.push(
				inProgress
					? "Steps so far (condensed, tool output shortened; start and end kept):"
					: "No protocol was written for this turn; condensed transcript (start and end kept):",
			);
			lines.push(clipMiddle(digest, config.digestMaxTokens, `middle cut – call protocol_turn(${n})`));
		}
	}
	return lines.join("\n");
}

/** Decides which condensed turns are shown in detail and which go into the state of work. */
export function planCompaction(input: SummaryInput): CompactionPlan {
	const { config, branch, cutIndex } = input;
	const turns = collectTurns(branch);
	const protocols = protocolsWith(branch, input.extraProtocols);
	const pins = collectPins(branch);
	// compaction entries are appended after the turns they keep, so look at the whole branch
	const previous = latestFoldState(branch, branch.length);
	const condensed = turns.filter((t) => t.index < cutIndex);
	const inProgressTurn = input.splitTurn ? condensed[condensed.length - 1] : undefined;

	const block = (turn: Turn, pinned: boolean): TurnBlock => {
		const inProgress = turn === inProgressTurn;
		const entries = inProgress ? turn.entries.filter((e) => branch.indexOf(e) < cutIndex) : turn.entries;
		const p = protocols.get(turn.userEntryId);
		return {
			turn,
			pinned,
			inProgress,
			missing: !p?.fields,
			text: renderDetailBlock(turn, p, { config, pinned, inProgress, entries }),
		};
	};

	// fill the detail budget: the turn in progress, pinned turns (newest first), then the newest turns
	const chosen = new Map<Turn, TurnBlock>();
	let used = 0;
	const tryAdd = (b: TurnBlock): boolean => {
		const t = tok(b.text) + 1;
		if (used + t > config.detailMaxTokens) return false;
		chosen.set(b.turn, b);
		used += t;
		return true;
	};
	if (inProgressTurn) {
		const b = block(inProgressTurn, false);
		if (!tryAdd(b) && config.detailMaxTokens > 200) {
			const clipped = { ...b, text: clipToTokens(b.text, config.detailMaxTokens - used - 1) };
			tryAdd(clipped);
		}
	}
	const pinnedDropped: number[] = [];
	for (const turn of [...condensed].reverse()) {
		if (turn === inProgressTurn || !pins.has(turn.userEntryId)) continue;
		if (!tryAdd(block(turn, true))) pinnedDropped.push(turn.number);
	}
	for (const turn of [...condensed].reverse()) {
		if (chosen.has(turn) || turn === inProgressTurn || pins.has(turn.userEntryId)) continue;
		if (!tryAdd(block(turn, false))) break;
	}

	const detail = condensed.filter((t) => chosen.has(t)).map((t) => chosen.get(t) as TurnBlock);
	const older = condensed.filter((t) => !chosen.has(t));

	// earlier summaries not written by this version
	const consumed = new Set(previous?.foreignConsumed ?? []);
	const foreign = branch.filter(
		(e) => e.type === "compaction" && !isOwnCompaction(e) && !consumed.has(e.id) && (e.summary ?? "").trim(),
	);
	// turns without protocol that such a summary already covers need no raw digest
	const coveredIndex = Math.max(
		-1,
		...branch
			.filter((e) => e.type === "compaction" && !isOwnCompaction(e))
			.map((e) =>
				typeof e.firstKeptEntryId === "string" ? branch.findIndex((x) => x.id === e.firstKeptEntryId) : -1,
			),
	);
	const folded = input.rebuildState ? new Set<number>() : decodeRanges(previous?.folded);
	const toFold = older.filter(
		(t) => !folded.has(t.number) && !(t.index < coveredIndex && !protocols.get(t.userEntryId)?.fields),
	);

	return {
		condensed,
		detail,
		older,
		toFold,
		foreign,
		previous,
		pinnedDropped,
		missingTurns: detail.filter((b) => b.missing).length,
	};
}

/** Compact text of turns for the fold call (protocol lines, or a short digest without protocol). */
export interface FoldChunk {
	text: string;
	turns: number[];
	foreignIds: string[];
}

/** Compact text of turns for the fold calls (protocol lines, or a short digest without protocol), in chunks. */
export function foldInputs(
	plan: CompactionPlan,
	branch: PlainEntry[],
	config: ProtocolConfig,
	extra?: Map<string, ProtocolEntryData>,
): FoldChunk[] {
	const protocols = protocolsWith(branch, extra);
	const chunks: FoldChunk[] = [];
	let current: FoldChunk = { text: "", turns: [], foreignIds: [] };
	let size = 0;
	const push = (text: string, turn?: number, foreignId?: string) => {
		const piece = clipToTokens(text, config.foldChunkTokens);
		const t = tok(piece);
		if (size + t > config.foldChunkTokens && size > 0) {
			chunks.push(current);
			current = { text: "", turns: [], foreignIds: [] };
			size = 0;
		}
		current.text += (current.text ? "\n\n" : "") + piece;
		if (turn !== undefined) current.turns.push(turn);
		if (foreignId !== undefined) current.foreignIds.push(foreignId);
		size += t;
	};
	for (const f of plan.foreign)
		push(`Earlier summary written before the protocol existed:\n${f.summary ?? ""}`, undefined, f.id);
	for (const turn of plan.toFold) {
		const p = protocols.get(turn.userEntryId);
		const user = clip(turnUserText(turn.entries, 300), 600, "shortened");
		const side = branchSummaries(turn.entries).map(
			(b) => `Side branch explored and left: ${clip(b, 800, "shortened")}`,
		);
		const body = p?.fields
			? [...protocolLines(p.fields), ...side].join("\n")
			: `Assistant (no protocol, shortened): ${clip(lastAssistantText(turn.entries), 600, "shortened")}` +
				(toolCallFiles(turn.entries).length ? `\nFiles: ${toolCallFiles(turn.entries).join(", ")}` : "");
		push(`[T${turn.number}] User: ${user}\n${body}`, turn.number);
	}
	if (size > 0) chunks.push(current);
	return chunks;
}

/** One line per older turn that is not in the state of work (used when no model call is possible). */
export function pendingLine(turn: Turn, protocol: ProtocolEntryData | undefined): string {
	const head = protocol?.fields?.result[0] ?? protocol?.fields?.decision[0];
	const text = head ?? `user asked: ${turnUserText(turn.entries)}`;
	return `[T${turn.number}] ${short(text, 160)}`;
}

/**
 * Room for the narrative in tokens: the status budget minus what index, rules, open items and
 * files will take (each at most its own share), but never less than a fifth of the budget.
 */
export function narrativeBudget(
	config: ProtocolConfig,
	parts: { index: string[]; rules: string[]; open: string[]; files: { path: string; turn: number }[] },
): number {
	const budget = config.statusMaxTokens;
	const cost = (lines: string[], share: number) =>
		Math.min(
			Math.floor(budget * share),
			lines.reduce((sum, l) => sum + tok(l) + 1, 0),
		);
	const used =
		cost(parts.index, 0.35) +
		cost(
			parts.rules.map((r) => `- ${r}`),
			0.25,
		) +
		cost(
			parts.open.map((o) => `- ${o}`),
			0.15,
		) +
		cost(
			parts.files.map((f) => `${f.path} [T${f.turn}]`),
			0.05,
		) +
		300; // headings and notes
	return Math.max(Math.floor(budget * 0.2), budget - used);
}

/**
 * Room for the index in tokens. With the state of work it keeps its share of 35 %. Without it the
 * index takes what rules, open items and files leave of the status budget (each at most its own
 * share), so it can keep single lines for more turns before older ones are grouped.
 */
export function indexBudget(
	config: ProtocolConfig,
	parts: { rules: string[]; open: string[]; files: { path: string; turn: number }[] },
): number {
	const budget = config.statusMaxTokens;
	const share = Math.floor(budget * 0.35);
	if (config.stateOfWork) return share;
	const cost = (lines: string[], part: number) =>
		Math.min(
			Math.floor(budget * part),
			lines.reduce((sum, l) => sum + tok(l) + 1, 0),
		);
	const used =
		cost(
			parts.rules.map((r) => `- ${r}`),
			0.25,
		) +
		cost(
			parts.open.map((o) => `- ${o}`),
			0.15,
		) +
		cost(
			parts.files.map((f) => `${f.path} [T${f.turn}]`),
			0.05,
		) +
		300; // headings and notes
	return Math.max(share, budget - used);
}

export function shortenPrompt(text: string, maxWords: number): string {
	const words = text.split(/\s+/).filter(Boolean).length;
	return [
		`The following text has ${words} words and must be shortened to at most ${maxWords} words.`,
		"Shorten every topic evenly: keep every heading exactly as written and every topic, the last topics and the known problems as well. Keep facts, names, numbers, paths and the [T..] references; drop details and explanations first, never add anything. Output only the shortened text.",
		"",
		text,
	].join("\n");
}

export function foldPrompt(previousNarrative: string, turnsText: string, maxWords: number, topics = false): string {
	return [
		"You keep the STATE OF WORK of a long working session up to date. It replaces older turns that no longer fit into the context.",
		"Below are the current state and the protocols of turns that now leave the detailed log. Rewrite the state so that it also covers these turns.",
		"Newer turns follow in the context separately, so this state is a record of the OLDER part only: write no next steps or plans, they would be outdated.",
		topics
			? "Organise it in one section per topic. Every section starts with a heading line of the form `### <topic name>`; for each topic say what exists and works, important decisions with their reasons, approaches that were tried and dropped and why, known problems. Each section must stand on its own, because sections are also shown alone. It is an overview: an index with one line per turn is kept separately, so refer to turns like [T12] instead of repeating every detail."
			: "Organise it by topic (one short heading per topic): the goal, what exists and works, important decisions with their reasons, approaches that were tried and dropped and why, known problems. It is an overview: an index with one line per turn is kept separately, so refer to turns like [T12] instead of repeating every detail.",
		"KEEP EVERY TOPIC of the current state. Shorten its wording if space is needed, but never drop a topic, a decision or a number unless one of the new turns replaced it; then state only the result.",
		topics
			? "Keep the heading of every existing section exactly as it is. Put each new turn into the section named by its Topic line (use that name as the heading), or into the existing section on the same subject; a section for a new topic goes at the end. Text that belongs to no topic (the overall goal) may stand before the first heading."
			: "Add the new turns to the matching topics or as new topics.",
		"Put the turn number in brackets after facts a reader may want to look up, like [T12].",
		"Leave out rules from the user, open items and file lists: they are kept separately.",
		"Do not invent anything that is not in the input. Copy names, numbers and paths exactly.",
		`Write at most ${maxWords} words of plain prose or short bullet points. Output only the new state.`,
		"",
		"<current_state>",
		previousNarrative.trim() || "(empty: this is the first part of the session)",
		"</current_state>",
		"<turns>",
		turnsText,
		"</turns>",
	].join("\n");
}

export interface StatusParts {
	rules: string[];
	open: string[];
	files: { path: string; turn: number }[];
	narrative: string;
	/** One line per older turn (already fitted to its budget by buildIndex), oldest first. */
	index?: string[];
	/** Older turns not (yet) in the narrative: one line each, used when the model was unavailable. */
	pendingLines: string[];
	notes: string[];
}

// ============================================================================
// Index of older turns (built from the protocols every time, so it cannot drift)
// ============================================================================

/** One index line: what the turn produced, from its protocol, or what the user asked. */
export function indexLine(turn: Turn, protocol: ProtocolEntryData | undefined, maxChars = 160): string {
	const f = protocol?.fields;
	const own = f?.index?.find((x) => x.trim());
	const parts = own ? [own] : f ? [f.result[0], f.decision[0]].filter((x): x is string => !!x) : [];
	const text = parts.length ? parts.join(" — ") : `user: ${turnUserText(turn.entries)}`;
	return `[T${turn.number}] ${short(text, maxChars)}`;
}

/** The model's search terms of a turn; older protocols without them fall back to the start of their index line. */
export function turnTags(turn: Turn, protocol: ProtocolEntryData | undefined): string[] {
	const f = protocol?.fields;
	const tags = (f?.tags ?? [])
		.flatMap(splitList)
		.map((x) => x.trim().replace(/\.$/, ""))
		.filter(Boolean);
	if (tags.length) return tags;
	const head = f?.index?.[0] ?? f?.result[0] ?? turnUserText(turn.entries);
	const words = head.replace(/\s+/g, " ").trim().split(" ").slice(0, 6).join(" ");
	return words ? [`${words}…`] : [];
}

/** "T3, T5–T7" */
function turnList(numbers: number[]): string {
	const out: string[] = [];
	for (let i = 0; i < numbers.length; i++) {
		let j = i;
		while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j++;
		out.push(j > i ? `T${numbers[i]}–T${numbers[j]}` : `T${numbers[i]}`);
		i = j;
	}
	return out.join(", ");
}

/**
 * A line for a range of turns that no longer fit one by one: the search terms the model gave
 * those turns, each with the turns it belongs to. Terms shared by several turns come first when
 * not all fit; the line lists them in order of first appearance.
 */
export function indexGroupLine(turns: Turn[], protocols: Map<string, ProtocolEntryData>, maxTerms = 12): string {
	const terms = new Map<string, { label: string; turns: number[]; first: number }>();
	let order = 0;
	for (const t of turns)
		for (const tag of turnTags(t, protocols.get(t.userEntryId))) {
			const key = tag.toLowerCase();
			const e = terms.get(key) ?? { label: tag, turns: [], first: order++ };
			if (!e.turns.includes(t.number)) e.turns.push(t.number);
			terms.set(key, e);
		}
	const chosen = [...terms.values()]
		.sort((a, b) => b.turns.length - a.turns.length || a.first - b.first)
		.slice(0, maxTerms)
		.sort((a, b) => a.first - b.first);
	const first = turns[0].number;
	const last = turns[turns.length - 1].number;
	const body = chosen.map((e) => `${e.label} (${turnList(e.turns)})`).join("; ");
	const more = terms.size > chosen.length ? ` (+${terms.size - chosen.length} more terms)` : "";
	return `[T${first}–T${last}] ${body || "(no protocols)"}${more} — protocol_read or protocol_search for details`;
}

/**
 * Index lines for the older turns within a token budget: the newest turns one line each, the
 * oldest grouped into range lines when the budget is short. Oldest first.
 */
export function buildIndex(turns: Turn[], protocols: Map<string, ProtocolEntryData>, budget: number): string[] {
	if (!turns.length || budget <= 0) return [];
	const lines = turns.map((t) => indexLine(t, protocols.get(t.userEntryId)));
	const cost = (ls: string[]) => ls.reduce((sum, l) => sum + tok(l) + 1, 0);
	if (cost(lines) <= budget) return lines;
	// newest single lines first, keeping a share of the budget for the grouped rest
	const groupBudget = Math.floor(budget * 0.3);
	let used = 0;
	let firstSingle = turns.length;
	for (let i = turns.length - 1; i >= 0; i--) {
		const c = tok(lines[i]) + 1;
		if (used + c > budget - groupBudget) break;
		used += c;
		firstSingle = i;
	}
	const rest = turns.slice(0, firstSingle);
	const groupSize = Math.max(10, Math.ceil(rest.length / 8));
	const groups: string[] = [];
	for (let i = 0; i < rest.length; i += groupSize)
		groups.push(indexGroupLine(rest.slice(i, i + groupSize), protocols));
	// groups that still do not fit collapse into one line for the oldest range
	const kept: string[] = [];
	let gUsed = 0;
	for (let i = groups.length - 1; i >= 0; i--) {
		const c = tok(groups[i]) + 1;
		if (gUsed + c > groupBudget) {
			// everything older than the groups that fit becomes one line, still with its main terms;
			// to make room for it, the oldest kept groups join that line
			let upto = (i + 1) * groupSize;
			let line = indexGroupLine(rest.slice(0, upto), protocols);
			while (kept.length && gUsed + tok(line) + 1 > groupBudget) {
				gUsed -= tok(kept.shift() as string) + 1;
				upto = Math.min(rest.length, upto + groupSize);
				line = indexGroupLine(rest.slice(0, upto), protocols);
			}
			kept.unshift(line);
			break;
		}
		kept.unshift(groups[i]);
		gUsed += c;
	}
	return [...kept, ...lines.slice(firstSingle)];
}

/** The status section with its hard limit. Narrative gets what the lists leave. */
export function renderStatus(
	parts: StatusParts,
	config: ProtocolConfig,
	coveredTurns: string,
): { text: string; dropped: string[] } {
	const budget = config.statusMaxTokens;
	const dropped: string[] = [];
	const out: string[] = [];

	const rules = fitList(parts.rules, Math.floor(budget * 0.25), (r) => `- ${r}`);
	out.push("## Active rules from the user");
	out.push(rules.kept.length ? rules.kept.map((r) => `- ${r}`).join("\n") : "- (none recorded)");
	if (rules.dropped) {
		out.push(`- […${rules.dropped} later rules did not fit; search them with protocol_search]`);
		dropped.push(`${rules.dropped} Vorgaben`);
	}

	const open = fitList(parts.open, Math.floor(budget * 0.15), (o) => `- ${o}`);
	out.push("", "## Open items");
	out.push(open.kept.length ? open.kept.map((o) => `- ${o}`).join("\n") : "- (none recorded)");
	if (open.dropped) {
		out.push(`- […${open.dropped} more]`);
		dropped.push(`${open.dropped} offene Punkte`);
	}

	const fileItems = parts.files.map((f) => `${f.path} [T${f.turn}]`);
	const files = fitList(fileItems, Math.floor(budget * 0.05), (f) => f);
	if (files.kept.length) {
		out.push("", "## Files touched (most recent first)");
		out.push(files.kept.join(", ") + (files.dropped ? `, …${files.dropped} older` : ""));
	}
	if (parts.index?.length) {
		out.push(
			"",
			"## Index of older turns (protocol_read returns the full protocol of any turn listed here)",
			...parts.index,
		);
	}

	const head = out.join("\n");
	if (!config.stateOfWork) {
		const sections = [head];
		if (parts.notes.length) {
			const notes = fitList(parts.notes, Math.max(0, budget - tok(head) - 10), (n) => `- ${n}`);
			if (notes.kept.length) sections.push("", "## Review notes", notes.kept.map((n) => `- ${n}`).join("\n"));
		}
		return { text: sections.join("\n"), dropped };
	}
	const left = Math.max(0, budget - tok(head) - 40);
	const stateHead = `## State of work${coveredTurns ? ` (covers turns ${coveredTurns})` : ""}`;
	let narrative = parts.narrative.trim();
	if (parts.pendingLines.length) {
		const room = Math.max(0, left - tok(narrative) - 20);
		const pending = fitList([...parts.pendingLines].reverse(), room, (l) => l);
		const lines = [...pending.kept].reverse();
		const omitted = parts.pendingLines.length - lines.length;
		narrative = [
			narrative,
			"Turns not yet merged into the state above (one line each):",
			...(omitted ? [`[…${omitted} older turns omitted; use protocol_search]`] : []),
			...lines,
		]
			.filter(Boolean)
			.join("\n");
		if (omitted) dropped.push(`${omitted} Zugzeilen`);
	}
	if (tok(narrative) > left) dropped.push("state of work shortened");
	narrative = clipToTokens(
		narrative || "(nothing condensed yet)",
		left,
		"state cut at the size limit; use protocol_search for details",
	);

	const sections = [stateHead, narrative, "", head];
	if (parts.notes.length) {
		const notes = fitList(parts.notes, Math.max(0, budget - tok(sections.join("\n")) - 10), (n) => `- ${n}`);
		if (notes.kept.length) sections.push("", "## Review notes", notes.kept.map((n) => `- ${n}`).join("\n"));
	}
	return { text: sections.join("\n"), dropped };
}

// ============================================================================
// Later turns on the same subject, and lookup hints
// ============================================================================

/** customType of the message with topics loaded for a user message (topicAutoload). */
export const TOPIC_MESSAGE = "protokoll-topics";
/** customType of the message with lookup hints for a user message. */
export const HINT_MESSAGE = "protokoll-hints";

function subjectTerms(protocol: ProtocolEntryData | undefined): { topics: string[]; tags: Set<string> } {
	const f = protocol?.fields;
	const topics = (f?.topic ?? [])
		.flatMap((x) => x.split(";"))
		.map((x) => x.trim())
		.filter(Boolean);
	const tags = new Set(
		(f?.tags ?? [])
			.flatMap(splitList)
			.map((x) => norm(x))
			.filter((x) => x.length >= 3),
	);
	return { topics, tags };
}

/**
 * Later turns that worked on the same subject as `turn`: same topic, or at least two shared tags.
 * Newest last, at most `max` (the newest ones).
 */
export function laterOnSameSubject(
	turn: Turn,
	turns: Turn[],
	protocols: Map<string, ProtocolEntryData>,
	max = 5,
): number[] {
	const own = subjectTerms(protocols.get(turn.userEntryId));
	if (!own.topics.length && own.tags.size < 2) return [];
	const out: number[] = [];
	for (const t of turns) {
		if (t.number <= turn.number) continue;
		const other = subjectTerms(protocols.get(t.userEntryId));
		const sameTopic = own.topics.some((a) => other.topics.some((b) => topicMatches(a, b)));
		let shared = 0;
		for (const x of other.tags) if (own.tags.has(x)) shared++;
		if (sameTopic || shared >= 2) out.push(t.number);
	}
	return out.slice(-max);
}

/** The note added to a turn that later turns may have overtaken; "" when there are none. */
export function outdatedNote(later: number[]): string {
	if (!later.length) return "";
	return `Later turns on the same subject: ${later.map((n) => `T${n}`).join(", ")} – this protocol may be outdated; the state of work and those turns take precedence.`;
}

/**
 * Turns a user message may concern, among `eligible` (turn numbers no longer in the context). A turn
 * counts the distinct content words of the message (at least 3 letters) found in its user message,
 * protocol and index line; words found in its tags or topic count once more. It needs at least two
 * distinct words; words found in more than 30 % of the candidates (from 10 candidates on) do not count. Best first, at most `max`; turns in `exclude` are skipped.
 */
export function hintTurns(
	prompt: string,
	turns: Turn[],
	protocols: Map<string, ProtocolEntryData>,
	eligible: Set<number>,
	exclude: Set<number>,
	max: number,
): { turn: Turn; score: number }[] {
	if (max <= 0 || !eligible.size) return [];
	const asked = [...contentWords(prompt)].filter((w) => w.length >= 3);
	if (asked.length < 2) return [];
	const has = (hay: string[], w: string) => hay.some((h) => wordsMatch(w, h));
	const docs = turns
		.filter((t) => eligible.has(t.number))
		.map((t) => {
			const f = protocols.get(t.userEntryId)?.fields;
			const text = [turnUserText(t.entries, 2000), ...(f ? protocolLines(f) : []), ...(f?.index ?? [])].join(" ");
			return {
				turn: t,
				hay: [...contentWords(text)],
				special: [...contentWords([...(f?.tags ?? []), ...(f?.topic ?? [])].join(" "))],
			};
		});
	// words found in more than 30 % of the candidate turns (the project's name, "shader" in a shader
	// project) say nothing about which turn is meant
	const words =
		docs.length >= 10
			? asked.filter((w) => docs.filter((d) => has(d.hay, w) || has(d.special, w)).length <= docs.length * 0.3)
			: asked;
	if (words.length < 2) return [];
	const hits: { turn: Turn; score: number }[] = [];
	for (const d of docs) {
		if (exclude.has(d.turn.number)) continue;
		const found = words.filter((w) => has(d.hay, w) || has(d.special, w));
		if (found.length < 2) continue;
		hits.push({ turn: d.turn, score: found.length + words.filter((w) => has(d.special, w)).length });
	}
	return hits.sort((a, b) => b.score - a.score || b.turn.number - a.turn.number).slice(0, max);
}

const UNHELPFUL_NOTE =
	"When you write the protocol of this turn, list under unhelpful: what named here did not help with it (turn numbers like T42, topic names); leave the key out when everything was useful or you did not need it.";

export interface DeadEnd {
	/** the user message of the turn that marked them */
	prompt: string;
	turns: Set<number>;
	topics: string[];
}

/** What earlier turns marked as unhelpful, with the user message they were offered for. */
export function collectDeadEnds(turns: Turn[], protocols: Map<string, ProtocolEntryData>): DeadEnd[] {
	const out: DeadEnd[] = [];
	for (const t of turns) {
		const items = (protocols.get(t.userEntryId)?.fields?.unhelpful ?? [])
			.flatMap(splitList)
			.filter((x) => !isNoneItem(x));
		if (!items.length) continue;
		const nums = new Set<number>();
		const topics: string[] = [];
		for (const item of items) {
			const m = /^\[?T(\d+)\]?$/i.exec(item.trim());
			if (m) nums.add(Number(m[1]));
			else topics.push(item.trim());
		}
		out.push({ prompt: turnUserText(t.entries, 2000), turns: nums, topics });
	}
	return out;
}

/**
 * What not to offer again for this message: the turns and topics marked unhelpful for a message
 * similar to it (content-word similarity at least `threshold`). A dead end for one question stays
 * open for a different one.
 */
export function suppressedFor(
	prompt: string,
	deadEnds: DeadEnd[],
	threshold = 0.3,
): { turns: Set<number>; topics: string[] } {
	const turns = new Set<number>();
	const topics: string[] = [];
	for (const d of deadEnds) {
		if (similarity(prompt, d.prompt) < threshold) continue;
		for (const n of d.turns) turns.add(n);
		topics.push(...d.topics);
	}
	return { turns, topics };
}

/** The message with lookup hints, one line per turn. */
export function hintMessage(lines: string[]): string {
	return [
		"[pi-protokoll] Earlier turns that may concern this request; they are no longer in the context. protocol_read returns their protocols, protocol_turn the original text. Look only if you need them.",
		UNHELPFUL_NOTE,
		...lines,
	].join("\n");
}

export interface HintStats {
	/** turns suggested by lookup hints */
	hinted: number;
	/** of those, read with protocol_read or protocol_turn in the same turn */
	read: number;
	/** topics loaded by topicAutoload */
	topicsLoaded: number;
	/** turns and topics the model marked as unhelpful */
	unhelpful: number;
}

/** How the hints and loaded topics of this branch were used. */
export function collectHintStats(branch: PlainEntry[]): HintStats {
	let hinted = 0;
	let read = 0;
	let topicsLoaded = 0;
	const turnsAll = collectTurns(branch);
	const unhelpful = collectDeadEnds(turnsAll, collectProtocols(branch)).reduce(
		(sum, d) => sum + d.turns.size + d.topics.length,
		0,
	);
	for (const t of turnsAll) {
		const suggested = new Set<number>();
		const looked = new Set<number>();
		for (const e of t.entries) {
			const d = (e as PlainEntry & { details?: { turns?: unknown; topics?: unknown } }).details;
			if (e.type === "custom_message" && e.customType === HINT_MESSAGE && Array.isArray(d?.turns))
				for (const n of d.turns) if (typeof n === "number") suggested.add(n);
			if (e.type === "custom_message" && e.customType === TOPIC_MESSAGE && Array.isArray(d?.topics))
				topicsLoaded += d.topics.length;
			const m = e.message;
			if (m?.role === "assistant" && Array.isArray(m.content))
				for (const b of m.content as Record<string, unknown>[]) {
					if (b?.type !== "toolCall") continue;
					const args = (b.arguments ?? {}) as Record<string, unknown>;
					if (b.name === "protocol_read") for (const n of decodeRanges(String(args.turns ?? ""))) looked.add(n);
					if (b.name === "protocol_turn" && typeof args.turn === "number") looked.add(args.turn);
				}
		}
		hinted += suggested.size;
		for (const n of suggested) if (looked.has(n)) read++;
	}
	return { hinted, read, topicsLoaded, unhelpful };
}

export function hintLines(h: HintStats): string[] {
	const out: string[] = [];
	if (h.hinted) out.push(`lookup hints: ${h.hinted} turns suggested, ${h.read} of them read in the same turn`);
	if (h.topicsLoaded) out.push(`topics loaded for a message: ${h.topicsLoaded}`);
	if (h.unhelpful) out.push(`marked unhelpful by the model: ${h.unhelpful}`);
	return out;
}

// ============================================================================
// Topic focus: the state of work in sections, hot topics in full, the rest as one line
// ============================================================================

export interface StateSection {
	/** heading text as the model wrote it */
	name: string;
	/** the whole section including its heading line */
	text: string;
	/** turn numbers referenced in the section ([T12], [T12–T14], [T3, T7]) */
	refs: number[];
}

const SECTION_HEADING = /^\s{0,3}(?:#{2,4}\s+(.+?)\s*#*|\*\*([^*]{1,80}?)\*\*:?)\s*$/;

/** Turn numbers in bracketed references: [T12], [T12–T14], [T12-14], [T3, T7]. */
export function sectionRefs(text: string): number[] {
	const out = new Set<number>();
	for (const m of text.matchAll(/\[(T\d[^\]]{0,80})\]/g)) {
		for (const r of m[1].matchAll(/T?(\d+)(?:\s*[–-]\s*T?(\d+))?/g)) {
			const a = Number(r[1]);
			const b = r[2] ? Number(r[2]) : a;
			for (let n = a; n <= b && n - a < 1000; n++) out.add(n);
		}
	}
	return [...out].sort((a, b) => a - b);
}

/** Splits the state of work at its headings. Text before the first heading is the preamble. */
export function stateSections(narrative: string): { preamble: string; sections: StateSection[] } {
	const pre: string[] = [];
	const sections: { name: string; lines: string[] }[] = [];
	for (const line of narrative.split(/\r?\n/)) {
		const m = SECTION_HEADING.exec(line);
		const name = m ? (m[1] ?? m[2] ?? "").trim() : "";
		if (name) sections.push({ name, lines: [line] });
		else if (sections.length) sections[sections.length - 1].lines.push(line);
		else pre.push(line);
	}
	return {
		preamble: pre.join("\n").trim(),
		sections: sections.map((x) => {
			const text = x.lines.join("\n").trimEnd();
			return { name: x.name, text, refs: sectionRefs(text) };
		}),
	};
}

/** True when a section heading and a topic name (or tag) mean the same subject. */
export function topicMatches(heading: string, name: string): boolean {
	const a = norm(heading);
	const b = norm(name);
	if (!a || !b) return false;
	if (a === b) return true;
	// containment only for names long enough not to match everything ("ui" in "build")
	const shorter = a.length < b.length ? a : b;
	const longer = a.length < b.length ? b : a;
	if (shorter.length >= 4 && ` ${longer} `.includes(` ${shorter} `)) return true;
	return similarity(a, b) >= 0.5;
}

/** Topic names of turns (the `topic:` lines; turns without them contribute their tags). */
export function turnTopics(turns: Turn[], protocols: Map<string, ProtocolEntryData>): string[] {
	const out: string[] = [];
	for (const t of turns) {
		const f = protocols.get(t.userEntryId)?.fields;
		const topics = (f?.topic ?? [])
			.flatMap((x) => x.split(";"))
			.map((x) => x.trim())
			.filter(Boolean);
		out.push(...(topics.length ? topics : turnTags(t, protocols.get(t.userEntryId))));
	}
	return out;
}

/**
 * Which sections are hot: those that reference a turn folded in this compaction (just written
 * about), those whose heading names a topic of the recent turns, and in any case the
 * `newest` sections with the latest references, so the state never shows nothing in full.
 */
export function hotSections(
	sections: StateSection[],
	recent: { topics: string[]; folded: Set<number> },
	newest = 2,
): Set<string> {
	const hot = new Set<string>();
	for (const s of sections) {
		if (s.refs.some((n) => recent.folded.has(n))) hot.add(s.name);
		else if (recent.topics.some((t) => topicMatches(s.name, t))) hot.add(s.name);
	}
	const byLatest = [...sections]
		.map((s, i) => ({ s, i, last: s.refs.length ? s.refs[s.refs.length - 1] : 0 }))
		.sort((x, y) => y.last - x.last || y.i - x.i);
	for (const { s } of byLatest.slice(0, newest)) hot.add(s.name);
	return hot;
}

function rangeLabel(refs: number[]): string {
	if (!refs.length) return "";
	const a = refs[0];
	const b = refs[refs.length - 1];
	return a === b ? ` [T${a}]` : ` [T${a}–T${b}]`;
}

/** First line of real content of a section (bullets and emphasis removed). */
function sectionGist(section: StateSection, maxChars: number): string {
	const body = section.text.split(/\r?\n/).slice(1);
	const line = body
		.map((l) =>
			l
				.replace(/^\s*(?:[-*•+]|\d{1,3}[.)])\s+/, "")
				.replace(/\*\*/g, "")
				.trim(),
		)
		.find((l) => l.length > 0);
	return line ? short(line, maxChars) : "";
}

/**
 * The state of work as shown in the summary with topic focus: preamble and hot sections in full,
 * every other section as one line with its turn range. Returns the text and the cold headings.
 * Without headings, or when no section would be cold, the narrative is returned unchanged.
 */
export function focusNarrative(narrative: string, hot: Set<string>): { text: string; cold: string[] } {
	const { preamble, sections } = stateSections(narrative);
	const cold = sections.filter((s) => !hot.has(s.name));
	if (!sections.length || !cold.length) return { text: narrative, cold: [] };
	const out: string[] = [];
	if (preamble) out.push(preamble, "");
	for (const s of sections) if (hot.has(s.name)) out.push(s.text, "");
	out.push('### Other topics (one line each; protocol_state("<topic>") returns the full state of a topic)');
	for (const s of cold) {
		const gist = sectionGist(s, 140);
		const last = s.refs[s.refs.length - 1];
		const range = last !== undefined && gist.includes(`T${last}`) && s.refs.length === 1 ? "" : rangeLabel(s.refs);
		out.push(`- ${s.name}${gist ? `: ${gist}` : ""}${range}`);
	}
	return { text: out.join("\n").trim(), cold: cold.map((s) => s.name) };
}

/** The full section(s) of a topic in the stored state of work; best match first. */
export function findSections(narrative: string, topic: string): StateSection[] {
	const { sections } = stateSections(narrative);
	return sections
		.filter((s) => topicMatches(s.name, topic))
		.map((s) => ({ s, score: norm(s.name) === norm(topic) ? 2 : similarity(s.name, topic) }))
		.sort((x, y) => y.score - x.score)
		.map((x) => x.s);
}

/** Two words match when equal or, both at least 5 letters long, sharing their first 5 letters. */
function wordsMatch(a: string, b: string): boolean {
	if (a === b) return true;
	return a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5);
}

export interface TopicPick {
	section: StateSection;
	score: number;
}

/**
 * Cold topics a user message may concern. A word of the message that matches a word of the topic's
 * heading counts 2, one that matches a tag or topic name of a turn the section references counts 1;
 * a topic needs at least 2. Best first, at most `max`; headings in `exclude` are skipped.
 */
export function topicAutoloadPicks(
	prompt: string,
	narrative: string,
	cold: string[],
	tagsOfTurn: (n: number) => string[],
	exclude: Set<string>,
	max: number,
): TopicPick[] {
	if (max <= 0 || !cold.length) return [];
	const query = [...contentWords(prompt)].filter((w) => w.length >= 3);
	if (!query.length) return [];
	const coldKeys = new Set(cold.map(norm));
	const excluded = new Set([...exclude].map(norm));
	const picks: TopicPick[] = [];
	for (const section of stateSections(narrative).sections) {
		const key = norm(section.name);
		if (!coldKeys.has(key) || excluded.has(key)) continue;
		const head = [...contentWords(section.name)];
		const tags = [...contentWords(section.refs.flatMap(tagsOfTurn).join(" "))];
		let score = 0;
		for (const w of query) {
			if (head.some((h) => wordsMatch(w, h))) score += 2;
			else if (tags.some((t) => wordsMatch(w, t))) score += 1;
		}
		if (score >= 2) picks.push({ section, score });
	}
	return picks
		.sort(
			(x, y) =>
				y.score - x.score ||
				(y.section.refs[y.section.refs.length - 1] ?? 0) - (x.section.refs[x.section.refs.length - 1] ?? 0),
		)
		.slice(0, max);
}

/** The message that carries recalled topics; placed after the user message. */
export function topicAutoloadMessage(sections: StateSection[], maxTokensEach = 1500): string {
	return [
		"[pi-protokoll] State of earlier topics this request may concern, from the session protocol as of the last compaction. Anything newer in this conversation takes precedence; protocol_read returns the turns in brackets.",
		UNHELPFUL_NOTE,
		...sections.map((s) => clipToTokens(s.text, maxTokensEach, `rest via protocol_state("${s.name}")`)),
	].join("\n\n");
}

export function renderSummary(status: string, detail: TurnBlock[], config: ProtocolConfig): string {
	const tools = [
		config.searchTool ? "protocol_search finds earlier turns by keywords" : "",
		config.lookupTool ? 'protocol_read returns the full protocols of turns (e.g. "12, 40-44")' : "",
		config.lookupTool ? "protocol_turn returns the original transcript of one turn" : "",
	].filter(Boolean);
	const out = [
		"# Session protocol",
		(config.stateOfWork
			? "Older turns of this session were condensed. The state of work covers the oldest part; the most recent condensed turns follow in detail"
			: "Older turns of this session were condensed into the index below; the most recent condensed turns follow in detail") +
			(config.keepUserMessages ? " with the user message verbatim" : "") +
			". " +
			(tools.length
				? `Tools: ${tools.join("; ")}. Look things up instead of guessing details that are not stated here.`
				: "Details not stated here are no longer available; ask the user instead of guessing."),
		"",
		status,
		"",
		"## Recent turns in detail",
		detail.length ? detail.map((b) => b.text).join("\n\n") : "(none)",
	];
	return out.join("\n");
}

// ============================================================================
// Consolidation pass (rules and open items only)
// ============================================================================

export function consolidationPrompt(rules: string[], open: string[], context: string): string {
	return [
		"You maintain the protocol of a long working session. Below are the numbered active rules, the numbered open items and recent context.",
		"Decide which entries to KEEP. You cannot rewrite entries, only choose them by number:",
		"- of duplicates and near-duplicates (also the same rule in two languages) keep the most complete one,",
		"- drop open items the context shows as done,",
		"- rules are numbered in the order the user gave them: when a later rule contradicts or replaces an earlier one, drop the earlier one,",
		"- drop rules the user later withdrew,",
		'- drop RULES entries that are not standing instructions about how to work: decisions about the code, findings, plans, one-time tasks that were carried out ("implement X as proposed", "note Y in STATUS.md"), "none".',
		"Otherwise keep the entry; a rule is not dropped just because it is old.",
		"Under NOTES list contradictions or gaps you noticed (or write none).",
		"Answer in exactly this form and nothing else (numbers separated by commas, ranges like R3-R5 allowed, 'none' for an empty list):",
		"RULES: R1, R4, ...",
		"OPEN: O2, ...",
		"NOTES:",
		"- …",
		"",
		"<rules>",
		rules.map((r, i) => `R${i + 1}: ${r}`).join("\n") || "(none)",
		"</rules>",
		"<open>",
		open.map((o, i) => `O${i + 1}: ${o}`).join("\n") || "(none)",
		"</open>",
		"<context>",
		context,
		"</context>",
	].join("\n");
}

/** "R1, R3-R5, 7" -> the chosen indices (0-based) within 0..count-1; undefined when nothing is readable. */
function parseSelection(text: string, prefix: string, count: number): number[] | undefined {
	const t = text.trim();
	if (/^(none|nothing|keine|-)\.?$/i.test(t)) return [];
	const out = new Set<number>();
	const re = new RegExp(`${prefix}?\\s*(\\d+)(?:\\s*[-–]\\s*${prefix}?\\s*(\\d+))?`, "gi");
	for (let m = re.exec(t); m; m = re.exec(t)) {
		const a = Number(m[1]);
		const b = m[2] ? Number(m[2]) : a;
		for (let n = Math.min(a, b); n <= Math.max(a, b) && n - a < 1000; n++) if (n >= 1 && n <= count) out.add(n - 1);
	}
	return out.size ? [...out].sort((x, y) => x - y) : undefined;
}

/**
 * Reads the review answer. The model only chooses entries by number, so nothing can be invented or
 * reworded; entries keep their original wording and order. Undefined when the answer is unusable
 * (wrong form, or no rule kept at all although there were some).
 */
export function parseConsolidation(
	text: string,
	rules: string[],
	open: string[],
): { rules: string[]; open: string[]; notes: string[] } | undefined {
	const ruleLine = /^\s*RULES\s*:\s*(.*)$/im.exec(text);
	const openLine = /^\s*OPEN\s*:\s*(.*)$/im.exec(text);
	if (!ruleLine || !openLine) return undefined;
	const keepRules = parseSelection(ruleLine[1], "R", rules.length);
	const keepOpen = parseSelection(openLine[1], "O", open.length);
	if (!keepRules || !keepOpen) return undefined;
	if (rules.length && !keepRules.length) return undefined; // dropping every rule is never plausible
	const notes: string[] = [];
	const notesAt = text.search(/^\s*NOTES\s*:/im);
	if (notesAt >= 0) {
		for (const raw of text.slice(notesAt).split(/\r?\n/).slice(1)) {
			const item = raw
				.trim()
				.replace(/^[-*•]\s*/, "")
				.trim();
			if (item && !isNoneItem(item)) notes.push(item);
		}
	}
	return { rules: keepRules.map((i) => rules[i]), open: keepOpen.map((i) => open[i]), notes };
}

/**
 * Guards against the review inventing content: every reviewed rule must share most of its
 * words with some input rule (same for open items). Otherwise the review is discarded.
 */
/**
 * True when every reviewed item is made of the input: most of its words occur in the input as a
 * whole (merged duplicates combine words of several items) and a good part in one single item.
 */
export function reviewIsSubset(input: string[], reviewed: string[]): boolean {
	const inWords = input.map((s) => new Set(norm(s).split(" ").filter(Boolean)));
	const all = new Set(inWords.flatMap((set) => [...set]));
	return reviewed.every((r) => {
		const words = norm(r).split(" ").filter(Boolean);
		if (!words.length) return true;
		const share = (set: Set<string>) => words.filter((w) => set.has(w)).length / words.length;
		return share(all) >= 0.7 && inWords.some((set) => share(set) >= 0.4);
	});
}

// ============================================================================
// Search
// ============================================================================

export interface SearchHit {
	turn: number;
	score: number;
	text: string;
}

function snippet(text: string, words: string[], width = 220): string {
	const lower = text.toLowerCase();
	let at = -1;
	for (const w of words) {
		const i = lower.indexOf(w);
		if (i >= 0 && (at < 0 || i < at)) at = i;
	}
	if (at < 0) return short(text, width);
	const start = Math.max(0, at - Math.floor(width / 3));
	const piece = text.slice(start, start + width).replace(/\s+/g, " ");
	return `${start > 0 ? "…" : ""}${piece}${start + width < text.length ? "…" : ""}`;
}

/** Ranks turns by how many distinct query words occur in user message, protocol and final answer. */
export function searchTurns(branch: PlainEntry[], query: string, max: number): SearchHit[] {
	const words = [
		...new Set(
			norm(query)
				.split(" ")
				.filter((w) => w.length >= 2),
		),
	];
	if (!words.length) return [];
	const phrase = norm(query);
	const protocols = collectProtocols(branch);
	const hits: SearchHit[] = [];
	for (const turn of collectTurns(branch)) {
		const user = turnUserText(turn.entries);
		const p = protocols.get(turn.userEntryId);
		const proto = p?.fields
			? protocolLines(p.fields)
					.concat(
						p.fields.open.map((o) => `Open: ${o}`),
						p.fields.rule.map((r) => `Rule: ${r}`),
						(p.fields.index ?? []).map((x) => `Index: ${x}`),
						(p.fields.tags ?? []).map((x) => `Tags: ${x}`),
					)
					.join("\n")
			: "";
		const answer = lastAssistantText(turn.entries);
		const hay = norm(`${user} ${proto} ${answer}`);
		let score = words.filter((w) => hay.includes(w)).length;
		if (!score) continue;
		if (words.length > 1 && hay.includes(phrase)) score += words.length;
		// the model chose these terms for exactly this purpose
		const tagHay = norm((p?.fields?.tags ?? []).join(" "));
		if (tagHay) score += words.filter((w) => tagHay.includes(w)).length;
		const head = p?.fields?.index?.[0] ?? p?.fields?.result[0] ?? p?.fields?.decision[0] ?? short(answer, 160);
		const lines = [`Turn ${turn.number} (${Math.min(score, words.length)}/${words.length} words): ${head}`];
		const inUser = words.some((w) => user.toLowerCase().includes(w));
		lines.push(`  user: ${snippet(user, words)}`);
		if (!inUser && answer) lines.push(`  answer: ${snippet(answer, words)}`);
		hits.push({ turn: turn.number, score, text: lines.join("\n") });
	}
	return hits.sort((a, b) => b.score - a.score || b.turn - a.turn).slice(0, Math.max(1, max));
}

// ============================================================================
// Diagnostic appendix of /protokoll export (for troubleshooting, never sent to the model)
// ============================================================================

function cell(text: string, n: number): string {
	return short(text.replace(/\s+/g, " ").replace(/\|/g, "/"), n);
}

/** Everything stored by the extension for this branch, in readable form. */
export function diagnosticAppendix(branch: PlainEntry[], config: ProtocolConfig, rebuildPending: boolean): string {
	const turns = collectTurns(branch);
	const protocols = collectProtocols(branch);
	const starts = turnStarts(branch);
	const turnOfEntry = new Map<string, number>();
	for (const t of turns) for (const e of t.entries) if (e.id) turnOfEntry.set(e.id, t.number);
	const supplemented = new Set<string>();
	for (const e of branch)
		if (e.type === "custom" && e.customType === SUPPLEMENT_ENTRY && e.data && typeof e.data === "object") {
			const id = (e.data as SupplementEntryData).userEntryId;
			supplemented.add(starts.get(id) ?? id);
		}
	const out: string[] = [
		"",
		"---",
		"",
		"# Diagnostics",
		"Everything the extension stored for this branch. This part is never shown to the model.",
		"",
		"## Effective configuration",
		"```json",
		JSON.stringify(config, null, 2),
		"```",
		"",
		"## Compactings",
		"| # | by | took | tokens before | summary ≈ tokens | first kept turn | detail turns | folded | time |",
		"|---|---|---|---|---|---|---|---|---|",
	];
	let n = 0;
	/** the pass this extension measured last, matched to the compaction entry it produced */
	let lastCompact: CompactEntryData | undefined;
	for (const e of branch) {
		if (e.type === "custom" && e.customType === COMPACT_ENTRY && e.data && typeof e.data === "object") {
			lastCompact = e.data as CompactEntryData;
			continue;
		}
		if (e.type !== "compaction") continue;
		n++;
		const own = isOwnCompaction(e);
		const d = (e.details ?? {}) as { status?: FoldState; detailTurns?: number };
		const kept = turnOfEntry.get(String(e.firstKeptEntryId ?? ""));
		const took = lastCompact ? compactDuration(lastCompact.durationMs) : "";
		lastCompact = undefined;
		out.push(
			`| ${n} | ${own ? "protokoll" : "Pi"} | ${took} | ${e.tokensBefore ?? "?"} | ${tok(String(e.summary ?? ""))} | ${kept ? `T${kept}` : "?"} | ${d.detailTurns ?? ""} | ${d.status?.folded ?? ""} | ${e.timestamp ?? ""} |`,
		);
	}
	if (!n) out.push("| – | none | | | | | | | |");
	const state = latestFoldState(branch, branch.length);
	out.push("", "## Stored state of the last own compaction");
	out.push(`Rebuild requested for the next compaction: ${rebuildPending ? "yes" : "no"}`);
	if (!state) out.push("(none)");
	else {
		out.push(
			`Folded turns: ${state.folded || "(none)"}`,
			`Rules reviewed up to turn: ${state.rulesThrough ?? "(never)"}`,
			`Pi summaries merged: ${state.foreignConsumed.length}`,
			"",
			"### Reviewed rules",
			...(state.rules?.length ? state.rules.map((r, i) => `R${i + 1}. ${r}`) : ["(none stored)"]),
			"",
			"### State of work (as stored)",
			state.narrative || "(empty)",
		);
	}
	out.push(
		"",
		"## Turns",
		"| turn | protocol | index/tags | end | answers | tool calls | user |",
		"|---|---|---|---|---|---|---|",
	);
	for (const t of turns) {
		const p = protocols.get(t.userEntryId);
		const assistants = t.entries.filter((e) => e.type === "message" && e.message?.role === "assistant");
		const tools = assistants.reduce(
			(sum, e) =>
				sum +
				(Array.isArray(e.message?.content)
					? (e.message.content as { type?: string }[]).filter((b) => b?.type === "toolCall").length
					: 0),
			0,
		);
		const stop = assistants.at(-1)?.message?.stopReason ?? "–";
		const hasOwn = /^\s*[-*•]?\s*(index|tags)\s*:/im.test(p?.raw ?? "");
		const idx = p?.fields?.index?.length
			? hasOwn
				? "own"
				: supplemented.has(t.userEntryId)
					? "added later"
					: "?"
			: "–";
		const steer = t.userEntryIds.length > 1 ? ` (+${t.userEntryIds.length - 1} sent while working)` : "";
		out.push(
			`| ${t.number} | ${p ? (p.fields ? p.source : `${p.source}, empty`) : "none"} | ${idx} | ${stop} | ${assistants.length} | ${tools} | ${cell(turnUserText(t.entries), 80)}${steer} |`,
		);
	}
	const errors = turns.flatMap((t) =>
		t.entries
			.filter((e) => e.message?.role === "assistant" && (e.message.stopReason === "error" || e.message.errorMessage))
			.map(
				(e) =>
					`- T${t.number} (${e.message?.stopReason}): ${cell(String(e.message?.errorMessage ?? "(no message)"), 300)}`,
			),
	);
	out.push("", "## Provider error messages", ...(errors.length ? errors : ["(none)"]));
	out.push("", "## All protocols in full");
	for (const t of turns) {
		const f = protocols.get(t.userEntryId)?.fields;
		if (!f) continue;
		out.push("", `### T${t.number} (${protocols.get(t.userEntryId)?.source})`);
		out.push(`User: ${clip(turnUserText(t.entries), 600, "shortened")}`);
		const add = (key: string, values: string[] | undefined) => {
			for (const v of values ?? []) out.push(`${key}: ${v}`);
		};
		add("result", f.result);
		add("decision", f.decision);
		add("files", f.files);
		add("open", f.open);
		add("rule", f.rule);
		add("revoke", f.revoke);
		add("index", f.index);
		add("tags", f.tags);
		add("note", f.other);
	}
	return out.join("\n");
}

// ---------------------------------------------------------------- /protokoll stats

/** A number that was never stored stays a dash: nothing here is guessed. */
function dash(value: number | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "–";
	// same grouping the notifications use, so big token counts stay readable
	return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function statsTime(ts: string | undefined): string {
	if (!ts) return "–";
	const d = new Date(ts);
	return Number.isNaN(d.getTime())
		? "–"
		: d.toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** Median of a list; the mean of the two middle values when the count is even. */
export function medianOf(values: number[]): number | undefined {
	if (!values.length) return undefined;
	const s = [...values].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export interface UsageStats {
	/** answers that carry provider usage data at all */
	requests: number;
	/** of those, how many reported a cache read above zero */
	cached: number;
	cacheReadMedian?: number;
	cacheReadMax?: number;
}

/**
 * Prompt cache facts from the usage data the provider writes onto each answer
 * (`usage.input`, `usage.cacheRead`, …). Sessions without those fields report zero requests.
 */
export function collectUsageStats(branch: PlainEntry[]): UsageStats {
	const reads: number[] = [];
	let cached = 0;
	for (const e of branch) {
		if (e.type !== "message" || e.message?.role !== "assistant") continue;
		const u = (e.message as { usage?: Record<string, unknown> }).usage;
		if (!u || typeof u !== "object" || typeof u.input !== "number") continue;
		const read = typeof u.cacheRead === "number" ? u.cacheRead : 0;
		reads.push(read);
		if (read > 0) cached++;
	}
	if (!reads.length) return { requests: 0, cached: 0 };
	const med = medianOf(reads);
	return {
		requests: reads.length,
		cached,
		...(med === undefined ? {} : { cacheReadMedian: med }),
		cacheReadMax: Math.max(...reads),
	};
}

export interface CompactionStatsRow {
	/** 1-based over the compaction entries of this branch, oldest first */
	number: number;
	timestamp?: string;
	by: "protokoll" | "Pi";
	/** how the pass of this extension ended, when it wrote one */
	outcome?: CompactEntryData["outcome"];
	tokensBefore?: number;
	/** stored measurements after the cut; absent for compactions from older versions */
	after?: CompactAfterData;
	durationMs?: number;
	condensedTurns?: number;
	detailTurns?: number;
	keptTurns?: number;
	missingTurns?: number;
	/** where the time went (from the steps of the pass entry; absent for compactions without one) */
	phases?: PhaseTimes;
}

/** Wall time and model output of a pass, split by what it did. */
export interface PhaseTimes {
	/** writing the state of work (all parts, with shortening) */
	stateMs: number;
	/** reviewing rules and open items */
	reviewMs: number;
	/** everything else: protocols written for the compaction, index and tags */
	otherMs: number;
	/** characters the model sent while writing the state / reviewing: text and thinking apart */
	stateText?: number;
	stateThinking?: number;
	reviewText?: number;
	reviewThinking?: number;
}

/** Sorts the steps of a pass by their label into state of work, review and the rest. */
export function phaseTimes(steps: CompactStepData[] | undefined): PhaseTimes | undefined {
	if (!Array.isArray(steps) || !steps.length) return undefined;
	const p: PhaseTimes = { stateMs: 0, reviewMs: 0, otherMs: 0 };
	const add = (key: "stateText" | "stateThinking" | "reviewText" | "reviewThinking", v: number | undefined) => {
		if (typeof v === "number" && v > 0) p[key] = (p[key] ?? 0) + v;
	};
	for (const st of steps) {
		const ms = typeof st?.ms === "number" ? st.ms : 0;
		const label = String(st?.label ?? "");
		if (label.startsWith("update state of work")) {
			p.stateMs += ms;
			add("stateText", st.textChars);
			add("stateThinking", st.thinkingChars);
		} else if (label.startsWith("review rules")) {
			p.reviewMs += ms;
			add("reviewText", st.textChars);
			add("reviewThinking", st.thinkingChars);
		} else p.otherMs += ms;
	}
	return p;
}

export interface StatsNumbers {
	before?: number;
	afterTotal?: number;
	summary?: number;
	durationMs?: number;
}

export interface StatsTotals {
	turns: number;
	turnsWithProtocol: number;
	protokoll: number;
	pi: number;
	noRoom: number;
	failed: number;
	medians: StatsNumbers;
	maxima: StatsNumbers;
	usage: UsageStats;
	lookups: LookupStats;
	hints: HintStats;
	/** protocols read leniently (deviating spelling), per spelling with the first example */
	lenient: { count: number; bySpelling: Record<string, { count: number; example: string }> };
}

export interface SessionStats {
	rows: CompactionStatsRow[];
	totals: StatsTotals;
}

/**
 * Everything `/protokoll stats` shows, built from the branch alone: the compaction entries joined
 * with the pass entry written before them (`COMPACT_ENTRY`) and the after entry stored for them
 * (`COMPACT_AFTER_ENTRY`). Entries may lack any optional field, older sessions do.
 */
export function sessionStats(branch: PlainEntry[]): SessionStats {
	const turns = collectTurns(branch);
	const protocols = collectProtocols(branch);
	const afterById = new Map<string, CompactAfterData>();
	for (const e of branch) {
		if (e.type !== "custom" || e.customType !== COMPACT_AFTER_ENTRY) continue;
		const d = e.data as CompactAfterData | undefined;
		if (d && typeof d.compactionEntryId === "string" && d.compactionEntryId) afterById.set(d.compactionEntryId, d);
	}

	const rows: CompactionStatsRow[] = [];
	/** the pass of this extension, matched to the compaction entry that follows it */
	let pass: CompactEntryData | undefined;
	for (const e of branch) {
		if (e.type === "custom" && e.customType === COMPACT_ENTRY) {
			pass = e.data && typeof e.data === "object" ? (e.data as CompactEntryData) : undefined;
			continue;
		}
		if (e.type !== "compaction") continue;
		const row: CompactionStatsRow = { number: rows.length + 1, by: isOwnCompaction(e) ? "protokoll" : "Pi" };
		if (e.timestamp) row.timestamp = e.timestamp;
		if (pass?.outcome) row.outcome = pass.outcome;
		const before = typeof e.tokensBefore === "number" ? e.tokensBefore : pass?.tokensBefore;
		if (typeof before === "number") row.tokensBefore = before;
		const stored = afterById.get(e.id);
		if (stored) row.after = stored;
		for (const key of ["durationMs", "condensedTurns", "detailTurns", "keptTurns", "missingTurns"] as const) {
			const v = pass?.[key];
			if (typeof v === "number") row[key] = v;
		}
		const phases = phaseTimes(pass?.steps);
		if (phases) row.phases = phases;
		rows.push(row);
		pass = undefined;
	}

	const listOf = (pick: (r: CompactionStatsRow) => number | undefined): number[] =>
		rows.map(pick).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
	const beforeValues = listOf((r) => r.tokensBefore);
	const afterValues = listOf((r) => r.after?.totalAfter);
	const summaryValues = listOf((r) => r.after?.summary);
	const durationValues = listOf((r) => r.durationMs);
	const mBefore = medianOf(beforeValues);
	const mAfter = medianOf(afterValues);
	const mSummary = medianOf(summaryValues);
	const mDuration = medianOf(durationValues);
	const medians: StatsNumbers = {
		...(mBefore === undefined ? {} : { before: mBefore }),
		...(mAfter === undefined ? {} : { afterTotal: mAfter }),
		...(mSummary === undefined ? {} : { summary: mSummary }),
		...(mDuration === undefined ? {} : { durationMs: mDuration }),
	};
	const maxima: StatsNumbers = {
		...(beforeValues.length ? { before: Math.max(...beforeValues) } : {}),
		...(afterValues.length ? { afterTotal: Math.max(...afterValues) } : {}),
		...(summaryValues.length ? { summary: Math.max(...summaryValues) } : {}),
		...(durationValues.length ? { durationMs: Math.max(...durationValues) } : {}),
	};

	const totals: StatsTotals = {
		turns: turns.length,
		turnsWithProtocol: turns.filter((t) => protocols.get(t.userEntryId)?.fields).length,
		protokoll: rows.filter((r) => r.by === "protokoll").length,
		pi: rows.filter((r) => r.by === "Pi").length,
		noRoom: rows.filter((r) => r.outcome === "no_room").length,
		failed: rows.filter((r) => r.outcome === "failed").length,
		medians,
		maxima,
		usage: collectUsageStats(branch),
		lookups: collectLookupStats(branch),
		hints: collectHintStats(branch),
		lenient: lenientStats(protocols.values()),
	};
	return { rows, totals };
}

/** The tools of this extension that read earlier turns. */
export const LOOKUP_TOOLS = ["protocol_search", "protocol_read", "protocol_turn", "protocol_state"] as const;
export type LookupToolName = (typeof LOOKUP_TOOLS)[number];

export interface LookupCall {
	/** the turn in which the model made the call */
	turn: number;
	tool: LookupToolName;
	/** the arguments as the model wrote them, shortened */
	args: string;
	/** the tool answered with an error (e.g. a turn that does not exist) */
	failed: boolean;
}

export interface LookupStats {
	calls: LookupCall[];
	byTool: Record<LookupToolName, number>;
	failed: number;
	/** turns in which at least one lookup happened */
	turns: number[];
}

/**
 * How often the model itself looked into earlier turns in this session: the calls of protocol_search,
 * protocol_read and protocol_turn found in the answers, with the turn they were made in. A call
 * counts as failed when its tool result is marked as an error.
 */
export function collectLookupStats(branch: PlainEntry[]): LookupStats {
	const tools = new Set<string>(LOOKUP_TOOLS);
	const calls: LookupCall[] = [];
	for (const t of collectTurns(branch)) {
		const byId = new Map<string, LookupCall>();
		for (const e of t.entries) {
			const m = e.message;
			if (!m) continue;
			if (m.role === "assistant" && Array.isArray(m.content)) {
				for (const b of m.content as Record<string, unknown>[]) {
					if (b?.type !== "toolCall" || !tools.has(String(b.name))) continue;
					const raw = JSON.stringify(b.arguments ?? {});
					const call: LookupCall = {
						turn: t.number,
						tool: b.name as LookupToolName,
						args: raw.length > 120 ? `${raw.slice(0, 119)}…` : raw,
						failed: false,
					};
					calls.push(call);
					if (typeof b.id === "string") byId.set(b.id, call);
				}
			} else if (m.role === "toolResult" && (m as { isError?: boolean }).isError === true) {
				const id = (m as { toolCallId?: unknown }).toolCallId;
				const call = typeof id === "string" ? byId.get(id) : undefined;
				if (call) call.failed = true;
			}
		}
	}
	const byTool = Object.fromEntries(LOOKUP_TOOLS.map((n) => [n, 0])) as Record<LookupToolName, number>;
	for (const c of calls) byTool[c.tool]++;
	return {
		calls,
		byTool,
		failed: calls.filter((c) => c.failed).length,
		turns: [...new Set(calls.map((c) => c.turn))],
	};
}

/** Totals of the lookups, for the stats summary lines. */
export function lookupLines(l: LookupStats): string[] {
	if (!l.calls.length) return ["lookups: none – the model has not looked into earlier turns in this session"];
	return [
		`lookups: ${l.calls.length} in ${l.turns.length} turn${l.turns.length === 1 ? "" : "s"} ` +
			`(${LOOKUP_TOOLS.filter((n) => n !== "protocol_state" || l.byTool[n] > 0)
				.map((n) => `${n} ${l.byTool[n]}`)
				.join(", ")}; failed ${l.failed})`,
	];
}

/** Every lookup as a Markdown table, for the stats file. */
export function lookupTable(l: LookupStats): string[] {
	if (!l.calls.length) return [];
	return [
		"| turn | tool | arguments | |",
		"|---|---|---|---|",
		...l.calls.map(
			(c) =>
				`| ${c.turn} | ${c.tool} | \`${c.args.replace(/\|/g, "\\|").replace(/`/g, "'")}\` | ${c.failed ? "failed" : ""} |`,
		),
	];
}

/** One line per column, so a quoted number always travels with its meaning. */
export const STATS_LEGEND: string[] = [
	"# = compaction on this branch, oldest first",
	"when = time of the compaction entry",
	"by = protokoll: this extension wrote the summary; Pi: Pi compacted on its own",
	"before = tokens in the context when the cut was triggered (counted by Pi)",
	"after total = everything the model sees after the cut: system prompt + summary + kept turns (estimate, 4 characters per token)",
	"system = the system prompt inside after total (estimate)",
	"summary = only the text written by the compaction (estimate)",
	"kept = turns still in the context word for word (estimate)",
	"took = wall time of the pass in milliseconds, from the trigger to the summary being in place",
	"state / review / other = the part of took spent writing the state of work (with shortening) / reviewing rules and open items / on everything else (protocols written for the compaction, index and tags)",
	"turns = condensed / written as detail blocks / kept word for word",
	"missing = turns that left the context without a protocol",
	"– = not stored: this compaction came from an older version, nothing is guessed",
];

/** The per-compaction table as Markdown rows. */
export function statsTable(stats: SessionStats): string[] {
	const out = [
		"| # | when | by | before | after total | system | summary | kept | took | state | review | other | turns | missing |",
		"|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
	];
	for (const r of stats.rows) {
		const a = r.after;
		const turns = [r.condensedTurns, r.detailTurns, r.keptTurns]
			.map((v) => (typeof v === "number" ? String(v) : "–"))
			.join(" / ");
		out.push(
			`| ${r.number} | ${statsTime(r.timestamp)} | ${r.by} | ${dash(r.tokensBefore)} | ${dash(a?.totalAfter)} | ` +
				`${dash(a?.systemPrompt)} | ${dash(a?.summary)} | ${dash(a?.keptVerbatim)} | ` +
				`${typeof r.durationMs === "number" ? compactDuration(r.durationMs) : "–"} | ` +
				`${r.phases ? compactDuration(r.phases.stateMs) : "–"} | ${r.phases ? compactDuration(r.phases.reviewMs) : "–"} | ` +
				`${r.phases ? compactDuration(r.phases.otherMs) : "–"} | ${turns} | ` +
				`${typeof r.missingTurns === "number" ? String(r.missingTurns) : "–"} |`,
		);
	}
	if (!stats.rows.length) out.push("| – | no compaction yet | | | | | | | | | | | | |");
	return out;
}

/** Session totals and the prompt-cache lines. */
export function lenientStats(protocols: Iterable<ProtocolEntryData>): StatsTotals["lenient"] {
	const bySpelling: Record<string, { count: number; example: string }> = {};
	let count = 0;
	for (const p of protocols) {
		if (!p.lenient) continue;
		count++;
		const e = bySpelling[p.lenient.spelling];
		if (e) e.count++;
		else bySpelling[p.lenient.spelling] = { count: 1, example: p.lenient.example };
	}
	return { count, bySpelling };
}

export function lenientLines(l: StatsTotals["lenient"]): string[] {
	if (!l.count) return ["lenient reads: none (every protocol as documented)"];
	const kinds = Object.entries(l.bySpelling)
		.sort((a, b) => b[1].count - a[1].count)
		.map(([k, v]) => `${k} ${v.count} (e.g. ${JSON.stringify(v.example)})`);
	return [`lenient reads: ${l.count} – ${kinds.join("; ")}`];
}

export function statsTotalsLines(stats: SessionStats): string[] {
	const t = stats.totals;
	const rate = t.turns ? Math.round((t.turnsWithProtocol / t.turns) * 100) : 0;
	const pair = (label: string, med?: number, max?: number) => `${label}: median ${dash(med)}, max ${dash(max)}`;
	const time = (label: string, med?: number, max?: number) =>
		`${label}: median ${typeof med === "number" ? compactDuration(med) : "–"}, max ${typeof max === "number" ? compactDuration(max) : "–"}`;
	return [
		`turns: ${t.turns}, with protocol ${t.turnsWithProtocol} (${rate} %)`,
		`compactions: ${stats.rows.length} (protokoll ${t.protokoll}, Pi ${t.pi}; no room ${t.noRoom}, failed ${t.failed})`,
		pair("before", t.medians.before, t.maxima.before),
		pair("after total", t.medians.afterTotal, t.maxima.afterTotal),
		pair("summary", t.medians.summary, t.maxima.summary),
		time("took", t.medians.durationMs, t.maxima.durationMs),
		...phaseLines(stats.rows),
		...usageLines(t.usage),
		...lookupLines(t.lookups),
		...hintLines(t.hints),
		...lenientLines(t.lenient),
	];
}

/** Medians of the phases, and of the model output where the pass entries recorded it. */
export function phaseLines(rows: CompactionStatsRow[]): string[] {
	const with_ = rows.map((r) => r.phases).filter((p): p is PhaseTimes => !!p);
	if (!with_.length) return [];
	const med = (pick: (p: PhaseTimes) => number | undefined) =>
		medianOf(with_.map(pick).filter((v): v is number => typeof v === "number"));
	const t = (v: number | undefined) => (typeof v === "number" ? compactDuration(v) : "–");
	const out = [
		`took by phase (median of ${with_.length}): state of work ${t(med((p) => p.stateMs))}, review ${t(med((p) => p.reviewMs))}, other ${t(med((p) => p.otherMs))}`,
	];
	const chars = (label: string, text?: number, thinking?: number) =>
		text === undefined && thinking === undefined
			? undefined
			: `${label} ${dash(text === undefined ? undefined : Math.round(text / 4))} answer + ${dash(thinking === undefined ? undefined : Math.round(thinking / 4))} thinking tokens`;
	const parts = [
		chars(
			"state of work",
			med((p) => p.stateText),
			med((p) => p.stateThinking),
		),
		chars(
			"review",
			med((p) => p.reviewText),
			med((p) => p.reviewThinking),
		),
	].filter(Boolean);
	if (parts.length) out.push(`model output per pass (median, estimate): ${parts.join("; ")}`);
	return out;
}

export function usageLines(u: UsageStats): string[] {
	if (!u.requests) return ["prompt cache: no usage data in this session"];
	return [
		`prompt cache: ${dash(u.requests)} requests with usage data, ${dash(u.cached)} of them with a cache read above zero`,
		`cache read: median ${dash(u.cacheReadMedian)}, max ${dash(u.cacheReadMax)}`,
	];
}

/** One line for the notification; the table and the legend carry the detail. */
export function statsSummary(stats: SessionStats): string {
	const t = stats.totals;
	const parts = [
		`${t.turns} turns, ${t.turnsWithProtocol} with protocol`,
		`${stats.rows.length} compactions (protokoll ${t.protokoll}, Pi ${t.pi})`,
	];
	if (typeof t.medians.before === "number") parts.push(`median before ${dash(t.medians.before)}`);
	if (typeof t.medians.afterTotal === "number") parts.push(`after ${dash(t.medians.afterTotal)}`);
	if (typeof t.medians.summary === "number") parts.push(`summary ${dash(t.medians.summary)}`);
	parts.push(t.usage.requests ? `cache ${t.usage.cached}/${t.usage.requests}` : "no usage data");
	parts.push(`${t.lookups.calls.length} lookups`);
	if (t.lenient.count) parts.push(`${t.lenient.count} read leniently`);
	return parts.join(" · ");
}

// ---------------------------------------------------------------- /protokoll recall

/**
 * What one `/protokoll recall` run measured. A custom entry, so it is never part of a context sent
 * to the model; it only makes later runs comparable.
 */
export const RECALL_ENTRY = "protokoll-recall";

export interface RecallEntryData {
	/** 1: scored by word overlap (hits/partial/misses/mean); 2: scored by a judge request */
	version: 1 | 2;
	/** when the run happened */
	at: string;
	items: number;
	/** the turns that were asked about */
	turns: number[];
	withState: RecallTotals | RecallTotalsV1;
	withoutState: RecallTotals | RecallTotalsV1;
	/** model calls the run took, including judging and the fold when `--fold` was used */
	modelCalls: number;
	/** true: the state of work was folded with the model for this run */
	fold: boolean;
	/** true: the model had the lookup tools (version 2 only) */
	tools?: boolean;
	/** version 1 only: the similarity from which an answer counted as a hit */
	threshold?: number;
	/** set when the run asked a question file (`--questions`) instead of quoting user messages */
	questions?: string;
}

/** Totals of a version-1 entry, still found in older sessions. */
export interface RecallTotalsV1 {
	hits: number;
	partial: number;
	misses: number;
	mean: number;
}

export const RECALL_DEFAULT_ITEMS = 5;
export const RECALL_MAX_ITEMS = 20;
/** tool rounds one `--tools` answer may take before it has to answer */
export const RECALL_TOOL_ROUNDS = 6;
/** how much of the user's own wording the question quotes */
export const RECALL_QUESTION_CHARS = 300;
/** answer budget of one recall request, also the room kept free in the window check */
export const RECALL_ANSWER_TOKENS = 400;
/** The judge thinks before its one-word verdict: room for the reasoning plus the word. */
export const RECALL_JUDGE_TOKENS = 1024;
/** Reasoning level of the judge request. With reasoning off it rated tool calls written as text as correct. */
export const RECALL_JUDGE_REASONING = "low" as const;
/** shorter user messages ("yes, go ahead") give no question that names the subject */
export const RECALL_MIN_USER_CHARS = 20;

export interface RecallItem {
	turn: number;
	userEntryId: string;
	question: string;
	/** what the protocol of that turn recorded: result and decision */
	expected: string;
}

/** The protocol's own claim about the turn – what an answer has to match. */
export function recallExpected(protocol: ProtocolEntryData | undefined): string {
	const f = protocol?.fields;
	if (!f) return "";
	return [...(f.result ?? []), ...(f.decision ?? [])]
		.map((s) => s.trim())
		.filter(Boolean)
		.join("\n")
		.trim();
}

/**
 * Turns the model can no longer read word for word and that have something to be asked about:
 * before the cut, with a protocol that states a result or a decision, and with a user message long
 * enough to name the subject. `eligible` (user entry ids) narrows them further: the recall command
 * passes the turns that are left only as an index line or in the state of work, because the detail
 * tier quotes the protocol itself, so asking about those turns would test nothing.
 */
export function recallCandidates(
	turns: Turn[],
	protocols: Map<string, ProtocolEntryData>,
	cutIndex: number,
	eligible?: Set<string>,
): Turn[] {
	return turns.filter(
		(t) =>
			t.index < cutIndex &&
			(!eligible || eligible.has(t.userEntryId)) &&
			recallExpected(protocols.get(t.userEntryId)) !== "" &&
			turnUserText(t.entries).trim().length >= RECALL_MIN_USER_CHARS,
	);
}

/**
 * `n` items spread over the candidates in equal steps. Deterministic, so the same session and the
 * same arguments give the same questions again; `seed` rotates the list first.
 */
export function recallPick(candidates: Turn[], n: number, seed = 0, max = RECALL_MAX_ITEMS): Turn[] {
	const wanted = Number.isFinite(n) && n > 0 ? Math.trunc(n) : RECALL_DEFAULT_ITEMS;
	const count = Math.min(wanted, max, candidates.length);
	if (count <= 0) return [];
	if (candidates.length <= count) return [...candidates];
	const offset = Number.isFinite(seed) ? Math.abs(Math.trunc(seed)) % candidates.length : 0;
	const list = offset ? [...candidates.slice(offset), ...candidates.slice(0, offset)] : candidates;
	const out: Turn[] = [];
	for (let i = 0; i < count; i++) out.push(list[Math.floor(((i + 0.5) * list.length) / count)]);
	return out;
}

/**
 * The question is built from the user's own words only – never from the protocol, and without the
 * turn number, so it cannot hand the answer to the model or point it at the lookup tools. It asks
 * for a short answer: long ones run out of the answer budget mid-sentence, and the judge only needs
 * the core.
 */
export function recallQuestion(userText: string): string {
	const quoted = clip(userText.trim(), RECALL_QUESTION_CHARS, "shortened").replace(/\s+/g, " ").trim();
	return `Earlier in this session I asked: «${quoted}». What was the result or decision? Answer in two or three sentences.`;
}

/**
 * The turns after the cut as transcripts. In a real session they are still there as messages; a
 * recall request carries one text, so they are appended the way the detail tier holds them.
 */
export function recallVerbatim(turns: Turn[], config: ProtocolConfig): string {
	if (!turns.length) return "";
	return [
		"## Turns still in the context word for word",
		...turns.map((t) => `### Turn ${t.number}\n${serializeTurn(t.entries, config.userMessageMaxChars)}`),
	].join("\n\n");
}

/**
 * True when an answer given without tools tries to call one anyway – as text, because the request
 * declared no tools. The model wanted to look the turn up, which is the right move in a session.
 */
export function recallWantsLookup(text: string | undefined): boolean {
	if (!text) return false;
	return /<tool_call>|<function=|"name"\s*:\s*"protocol_|\bprotocol_(search|turn|read)\s*\(/i.test(text);
}

/**
 * How an answer is rated. The judge (a model call) decides between correct, partial, unknown and
 * wrong; `lookup` is set without a judge when an answer without tools tried to call one; `unscored`
 * when the judge gave no usable verdict.
 *  - correct: states the core result or decision of the turn (details may be missing)
 *  - partial: part of the core is right, important parts are missing or off
 *  - unknown: says it does not know or cannot find it
 *  - wrong:   asserts a result or decision that does not match – worse than not knowing
 */
export type RecallVerdict = "correct" | "partial" | "unknown" | "wrong" | "lookup" | "unscored";

export const RECALL_VERDICTS: RecallVerdict[] = ["correct", "partial", "unknown", "wrong", "lookup", "unscored"];

export interface RecallAnswer {
	text?: string;
	verdict: RecallVerdict;
	/** word overlap with the expected text – shown for information, not used for the verdict */
	similarity: number;
	/** lookup tools the model called before it answered (`--tools` only) */
	toolCalls?: number;
	/** the model still wrote a tool call when no lookup round was left: no answer */
	gaveUp?: boolean;
	/** a second, independent judge verdict (`--judge-twice`), to measure how consistent the judge is */
	verdict2?: RecallVerdict;
}

/** What the judge is asked. The record is detailed; a correct answer only needs its core. */
export function recallJudgePrompt(question: string, expected: string, answer: string): string {
	return [
		"You check whether an answer about an earlier turn of a coding session matches what was recorded for that turn.",
		"The record is detailed; an answer does not need its numbers, line numbers or every detail to be correct.",
		"",
		"Reply with exactly one word:",
		"CORRECT – the answer states the core result or decision of the record",
		"PARTIAL – part of the core is right, but important parts are missing or off",
		"UNKNOWN – the answer says it does not know, cannot find it, or only says how it would look it up",
		"WRONG – the answer asserts a result or decision that does not match the record (for example about a different turn or topic)",
		"",
		`Question: ${question}`,
		"",
		`Record: ${expected}`,
		"",
		`Answer: ${answer}`,
	].join("\n");
}

export function recallJudgeVerdict(text: string | undefined): RecallVerdict {
	// the last verdict word counts: a judge that explains itself ends with the verdict
	const all = text ? [...text.matchAll(/\b(CORRECT|PARTIAL|UNKNOWN|WRONG)\b/gi)] : [];
	const m = all.at(-1);
	return m ? (m[1].toLowerCase() as RecallVerdict) : "unscored";
}

/**
 * The verdict that needs no judge, or undefined when the judge has to decide: an empty answer is
 * unknown; a tool call written as text is a lookup when no tools were declared, and unknown when they
 * were – then the model used up its lookup rounds and still did not answer.
 */
export function recallPreVerdict(answer: string | undefined, withTools: boolean): RecallVerdict | undefined {
	if (!answer || !answer.trim()) return "unknown";
	if (recallWantsLookup(answer)) return withTools ? "unknown" : "lookup";
	return undefined;
}

export type RecallTotals = Record<RecallVerdict, number> & {
	/** mean word overlap, for information */
	meanSimilarity: number;
	/** lookup tools called over all items (`--tools` only) */
	toolCalls: number;
};

export function recallTotals(rows: RecallAnswer[]): RecallTotals {
	const t = Object.fromEntries(RECALL_VERDICTS.map((v) => [v, 0])) as Record<RecallVerdict, number>;
	for (const r of rows) t[r.verdict]++;
	const mean = rows.length ? rows.reduce((s, r) => s + r.similarity, 0) / rows.length : 0;
	return {
		...t,
		meanSimilarity: Math.round(mean * 1000) / 1000,
		toolCalls: rows.reduce((s, r) => s + (r.toolCalls ?? 0), 0),
	};
}

/** "2 correct, 1 partial, 1 unknown, 1 wrong" – only the verdicts that occurred. */
export function recallTotalsLine(t: RecallTotals): string {
	const parts = RECALL_VERDICTS.filter((v) => t[v] > 0).map((v) => `${t[v]} ${v}`);
	return parts.length ? parts.join(", ") : "nothing";
}

export interface RecallTurnResult {
	item: RecallItem;
	/** asked against the summary as it stands (with the state of work) */
	a: RecallAnswer;
	/** asked against the same summary without the state of work */
	b: RecallAnswer;
}

const recallAnswerLine = (a: RecallAnswer): string =>
	`${a.verdict}${typeof a.toolCalls === "number" ? ` (${a.toolCalls} lookups)` : ""}`;

/** The whole run as Markdown: one block per item, totals at the end. */
export function recallReport(
	rows: RecallTurnResult[],
	meta: { fold: boolean; tools: boolean; modelCalls: number },
): string[] {
	const a = recallTotals(rows.map((r) => r.a));
	const b = recallTotals(rows.map((r) => r.b));
	const out = [
		"# protokoll recall",
		"",
		"Does the model still know the facts of turns that left the context? The same questions were",
		"asked twice: against the summary as it stands (A) and against the same summary with the state of",
		"work removed (B). " +
			(meta.fold
				? "The state of work was folded with the model for this run."
				: "The stored state of work was used as it is, without a model call.") +
			" " +
			(meta.tools
				? "The model had the lookup tools (protocol_search, protocol_read, protocol_turn), as in a real session."
				: "The requests carried no tools: what counts is what the summary alone still holds."),
		"",
		"| turn | A (with state of work) | B (without) |",
		"|---|---|---|",
	];
	for (const r of rows) out.push(`| ${r.item.turn} | ${recallAnswerLine(r.a)} | ${recallAnswerLine(r.b)} |`);
	out.push(
		"",
		`A: ${recallTotalsLine(a)}${meta.tools ? ` · ${a.toolCalls} lookups` : ""}`,
		`B: ${recallTotalsLine(b)}${meta.tools ? ` · ${b.toolCalls} lookups` : ""}`,
		`model calls: ${meta.modelCalls}`,
		"",
		"Legend: the verdict comes from a judge request that compares the answer with what the protocol of",
		"that turn recorded as result and decision. correct = the core is right (details may be missing);",
		"partial = part of it; unknown = says it does not know; wrong = asserts something that does not",
		"match (worse than unknown); lookup = tried to call a lookup tool although none was available;",
		"unscored = the judge gave no usable verdict. The question only quotes the user's own words, so",
		"the protocol text is never part of it.",
		"",
	);
	for (const r of rows) {
		out.push(
			`## Turn ${r.item.turn} — A: ${recallAnswerLine(r.a)} · B: ${recallAnswerLine(r.b)}`,
			"",
			`Question: ${r.item.question}`,
			"",
			"Expected (from the protocol):",
			"",
			`> ${r.item.expected.replace(/\n/g, "\n> ")}`,
			"",
			`Answer A: ${(r.a.text ?? "(no answer)").replace(/\n/g, " ")}`,
			"",
			`Answer B: ${(r.b.text ?? "(no answer)").replace(/\n/g, " ")}`,
			"",
		);
	}
	return out;
}
