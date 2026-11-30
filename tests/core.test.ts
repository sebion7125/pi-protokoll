import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	activeRules,
	backfillPrompt,
	buildIndex,
	COMPACT_AFTER_ENTRY,
	COMPACT_ENTRY,
	type CompactAfterData,
	type CompactEntryData,
	chooseCut,
	cleanFileEntry,
	clipMiddle,
	collectLookupStats,
	collectProtocols,
	collectTurns,
	collectUsageStats,
	compactDuration,
	compactStatusLine,
	currentOpenItems,
	currentSections,
	DEFAULT_CONFIG,
	DISABLED_NOTE,
	decodeRanges,
	diagnosticAppendix,
	ENABLED_NOTE,
	editedAway,
	emptyFields,
	encodeRanges,
	extractBlock,
	FOLLOW_UP_PROMPT,
	type FoldState,
	foldInputs,
	followUpRequest,
	hasProtocolKeys,
	hasSystemMessage,
	hideBlocks,
	INTERRUPTED_PROMPT,
	indexBudget,
	interruptedRequest,
	isUnsupportedModelCall,
	isUserInput,
	LONG_CHAT_NOTE,
	lenientLines,
	lenientStats,
	loadConfig,
	lookupLines,
	lookupTable,
	matchKeyLine,
	medianOf,
	mergeConfig,
	narrativeBudget,
	normalizeBlockMarkup,
	type PlainEntry,
	type PlainMessage,
	PROGRESS_PROMPT,
	type ProtocolConfig,
	type ProtocolEntryData,
	parseBlock,
	parseConsolidation,
	parseModelRef,
	parseSupplement,
	planCompaction,
	progressRequest,
	RECALL_QUESTION_CHARS,
	type RecallItem,
	type RecallTurnResult,
	readBlock,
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
	renderDetailBlock,
	renderStatus,
	renderSummary,
	renumberLegacyState,
	reviewIsSubset,
	STATE_ENTRY,
	STATS_LEGEND,
	SUPPLEMENT_ENTRY,
	SWITCH_MESSAGE,
	searchTurns,
	sectionKnownToBranch,
	serializeTurn,
	sessionEnabled,
	sessionState,
	sessionStats,
	splitList,
	staleSwitchEntries,
	statsTable,
	statsTotalsLines,
	supplementPrompt,
	switchEntries,
	switchNoteSeen,
	systemPromptSection,
	type Turn,
	tok,
	toolCallFiles,
	touchedFiles,
	turnHasWork,
	turnUserText,
	unescapeProtocolText,
	usageLines,
} from "../src/core.ts";

let seq = 0;
const id = () => `e${++seq}`;
const user = (text: string): PlainEntry => ({ id: id(), type: "message", message: { role: "user", content: text } });
const assistant = (text: string, toolCall?: { name: string; arguments: Record<string, unknown> }): PlainEntry => ({
	id: id(),
	type: "message",
	message: {
		role: "assistant",
		stopReason: toolCall ? "toolUse" : "stop",
		content: [{ type: "text", text }, ...(toolCall ? [{ type: "toolCall", id: "c", ...toolCall }] : [])],
	},
});
const tool = (name: string, text: string): PlainEntry => ({
	id: id(),
	type: "message",
	message: { role: "toolResult", toolName: name, content: [{ type: "text", text }] },
});
const protocol = (userEntryId: string, turn: number, body: string): PlainEntry => ({
	id: id(),
	type: "custom",
	customType: "protokoll",
	data: {
		version: 1,
		userEntryId,
		turn,
		source: "inline",
		fields: parseBlock(body),
		raw: body,
	} satisfies ProtocolEntryData,
});

describe("extractBlock", () => {
	it("cuts the last block and keeps the answer", () => {
		const r = extractBlock("Done.\n\n<protocol>\nresult: x\n</protocol>\n", "protocol");
		expect(r.body).toBe("result: x");
		expect(r.rest).toBe("Done.");
	});
	it("treats an unclosed block as running to the end", () => {
		const r = extractBlock("Answer\n<protocol>\nresult: cut off", "protocol");
		expect(r.body).toBe("result: cut off");
		expect(r.rest).toBe("Answer");
	});
	it("keeps text after the block", () => {
		const r = extractBlock("A\n<protocol>result: x</protocol>\nB", "protocol");
		expect(r.rest).toBe("A\n\nB");
	});
	it("returns the text unchanged without a block", () => {
		expect(extractBlock("plain", "protocol")).toEqual({ body: undefined, rest: "plain" });
	});
	it("leaves a tag quoted in an inline code span alone", () => {
		const text = "Heute: Inline-`<protocol>`-Blöcke und auxiliaryModel.";
		const r = extractBlock(text, "protocol");
		expect(r.body).toBeUndefined();
		expect(r.rest).toBe(text);
	});
	it("ignores an example block inside a fenced code block", () => {
		const text = "Example:\n```\n<protocol>\nresult: example\n</protocol>\n```\nThat is the format.";
		const r = extractBlock(text, "protocol");
		expect(r.body).toBeUndefined();
		expect(r.rest).toBe(text);
	});
	it("prefers the trailing block and keeps a quoted example in the answer", () => {
		const text =
			"Example:\n```\n<protocol>\nresult: example\n</protocol>\n```\nReal answer.\n<protocol>\nresult: real\n</protocol>";
		const r = extractBlock(text, "protocol");
		expect(r.body).toBe("result: real");
		expect(r.rest).toContain("Real answer.");
		expect(r.rest).toContain("result: example");
	});
	it("keeps prose after a block written early in the answer", () => {
		const r = extractBlock("A\n<protocol>\nresult: early\n</protocol>\nand the answer continues here", "protocol");
		expect(r.body).toBe("result: early");
		expect(r.rest).toBe("A\n\nand the answer continues here");
	});
	it("does not treat an unclosed tag inside a sentence as a block", () => {
		const text = "see <protocol> for the format, and here is the rest of the answer";
		const r = extractBlock(text, "protocol");
		expect(r.body).toBeUndefined();
		expect(r.rest).toBe(text);
	});
});

describe("escaped and fenced blocks", () => {
	const body = "result: x\ndecision: y";
	it("extracts an HTML-escaped block", () => {
		const r = extractBlock(`Done.\n\n&lt;protocol&gt;\n${body}\n&lt;/protocol&gt;`, "protocol");
		expect(r.body).toBe(body);
		expect(r.rest).toBe("Done.");
	});
	it("extracts a backslash-escaped block", () => {
		const r = extractBlock(`Done.\n\\<protocol\\>\n${body}\n\\</protocol\\>`, "protocol");
		expect(r.body).toBe(body);
		expect(r.rest).toBe("Done.");
	});
	it("extracts a block with an escaped slash in the closing tag", () => {
		const r = extractBlock(`Done.\n<protocol>\n${body}\n<\\/protocol>`, "protocol");
		expect(r.body).toBe(body);
		expect(r.rest).toBe("Done.");
	});
	it("extracts a block the model wrapped in a fence at the end of the answer", () => {
		for (const fence of ["```", "```xml", "~~~"]) {
			const close = fence.startsWith("~") ? "~~~" : "```";
			const r = extractBlock(`Done.\n\n${fence}\n<protocol>\n${body}\n</protocol>\n${close}\n`, "protocol");
			expect(r.body).toBe(body);
			expect(r.rest).toBe("Done.");
		}
	});
	it("extracts an escaped block inside a trailing fence", () => {
		const r = extractBlock(`Done.\n\`\`\`\n&lt;protocol&gt;\n${body}\n&lt;/protocol&gt;\n\`\`\``, "protocol");
		expect(r.body).toBe(body);
		expect(r.rest).toBe("Done.");
	});
	it("keeps a trailing fenced example introduced with a colon", () => {
		const text = `The format looks like this:\n\`\`\`\n<protocol>\n${body}\n</protocol>\n\`\`\``;
		expect(extractBlock(text, "protocol")).toEqual({ body: undefined, rest: text });
	});
	it("keeps a fence that holds more than the block", () => {
		const text = `Done.\n\`\`\`\nconst a = 1;\n<protocol>\n${body}\n</protocol>\n\`\`\``;
		expect(extractBlock(text, "protocol").body).toBeUndefined();
	});
	it("leaves escaped tags inside code and in a sentence alone", () => {
		const text = "Use `&lt;protocol&gt;` in docs, and \\<protocol\\> is mentioned here too.";
		expect(extractBlock(text, "protocol")).toEqual({ body: undefined, rest: text });
		expect(hideBlocks(text, "protocol", true)).toBe(text);
	});
	it("hides escaped and fenced blocks the same way it extracts them", () => {
		expect(hideBlocks(`Hi\n&lt;protocol&gt;\n${body}\n&lt;/protocol&gt;`, "protocol", false)).toBe("Hi");
		expect(hideBlocks(`Hi\n\`\`\`\n<protocol>\n${body}\n</protocol>\n\`\`\``, "protocol", false)).toBe("Hi");
		expect(hideBlocks(`Hi\n\\<protocol\\>\n${body}`, "protocol", true)).toBe("Hi");
	});
	it("normalizes only what it recognizes", () => {
		expect(normalizeBlockMarkup("a &lt;b&gt; c", "protocol")).toBe("a &lt;b&gt; c");
		expect(normalizeBlockMarkup("&lt;PROTOCOL&gt;", "protocol")).toBe("<PROTOCOL>");
	});
});

describe("matchKeyLine", () => {
	it("accepts the separators models drift to", () => {
		for (const line of [
			"result: x",
			"result：x",
			"result| x",
			"result = x",
			"result -> x",
			"result => x",
			"result - x",
		]) {
			expect(matchKeyLine(line), line).toMatchObject({ key: "result", value: "x" });
		}
	});
	it("accepts list markers, emphasis, quotes, headings and multi-word aliases", () => {
		expect(matchKeyLine("- Result: x")).toMatchObject({ key: "result", value: "x" });
		expect(matchKeyLine("2. decision: y")).toMatchObject({ key: "decision", value: "y" });
		expect(matchKeyLine("**Result:** x")).toMatchObject({ key: "result", value: "x" });
		expect(matchKeyLine("**Result**: x")).toMatchObject({ key: "result", value: "x" });
		expect(matchKeyLine('"result": "x",')).toMatchObject({ key: "result", value: "x" });
		expect(matchKeyLine("## Open items")).toMatchObject({ key: "open", value: "" });
		expect(matchKeyLine("**Files changed**")).toMatchObject({ key: "files", value: "" });
		expect(matchKeyLine("files changed: a.ts")).toMatchObject({ key: "files", value: "a.ts" });
	});
	it("does not take prose for a key", () => {
		for (const line of [
			"Result of the test = 5",
			"result",
			"the result: x",
			"Open the file - then save",
			"fixed it",
		]) {
			expect(matchKeyLine(line), line).toBeUndefined();
		}
	});
});

describe("levels: correct spelling first, risky separators only as a last resort", () => {
	it("reads a documented block strictly, so values with = or - stay values", () => {
		const r = readBlock("result: fixed the loop\n- index = 0 was the off-by-one\n- files - see above\nopen: none");
		expect(r?.level).toBe(0);
		expect(r?.spelling).toBeUndefined();
		expect(r?.fields.result).toEqual(["fixed the loop", "index = 0 was the off-by-one", "files - see above"]);
		expect(r?.fields.index).toEqual([]);
		expect(r?.fields.files).toEqual([]);
	});
	it("allows headings and bold keys next to documented lines", () => {
		const r = readBlock("result: x\n## Rules\n- tuples only");
		expect(r?.fields.rule).toEqual(["tuples only"]);
		expect(r?.level).toBe(1);
		expect(r?.spelling).toBe("heading");
	});
	it("reads a pipe block with pipes, but not with = or -", () => {
		const r = readBlock("result| fixed\n- index = 0 in the loop\nopen| none");
		expect(r?.level).toBe(2);
		expect(r?.spelling).toBe("separator |");
		expect(r?.example).toBe("result| fixed");
		expect(r?.fields.result).toEqual(["fixed", "index = 0 in the loop"]);
		expect(r?.fields.open).toEqual(["none"]);
	});
	it("falls back to = only when nothing safer is there", () => {
		const r = readBlock("result = fixed\nopen = none");
		expect(r?.level).toBe(3);
		expect(r?.fields.result).toEqual(["fixed"]);
		expect(r?.fields.open).toEqual(["none"]);
	});
	it("reports nothing for a documented block", () => {
		expect(readBlock("result: x\nopen: none")).toMatchObject({ level: 0 });
	});
});

describe("lenient stats", () => {
	it("counts lenient protocols per spelling with the first example", () => {
		const p = (spelling?: string, example = ""): ProtocolEntryData => ({
			version: 1,
			userEntryId: "u",
			turn: 1,
			source: "inline",
			...(spelling ? { lenient: { level: 2, spelling, example } } : {}),
		});
		const l = lenientStats([
			p("separator |", "result| a"),
			p(),
			p("separator |", "result| b"),
			p("heading", "## Rules"),
		]);
		expect(l.count).toBe(3);
		expect(l.bySpelling["separator |"]).toEqual({ count: 2, example: "result| a" });
		expect(lenientLines(l)[0]).toBe(
			'lenient reads: 3 – separator | 2 (e.g. "result| a"); heading 1 (e.g. "## Rules")',
		);
	});
});

describe("escaped keys", () => {
	it("reads keys behind Markdown escapes and HTML entities", () => {
		expect(matchKeyLine("result\\| fixed")).toMatchObject({ key: "result", value: "fixed" });
		expect(matchKeyLine("\\*\\*Result:\\*\\* fixed")).toMatchObject({ key: "result", value: "fixed" });
		expect(matchKeyLine("\\- result: fixed")).toMatchObject({ key: "result", value: "fixed" });
		expect(matchKeyLine("result&#124; fixed")).toMatchObject({ key: "result", value: "fixed" });
		expect(matchKeyLine("result&#x7C; fixed")).toMatchObject({ key: "result", value: "fixed" });
		expect(matchKeyLine("result -&gt; fixed")).toMatchObject({ key: "result", value: "fixed" });
	});
	it("keeps backslashes in values when the line reads as written", () => {
		expect(matchKeyLine("rule: escape dots as \\. in regexes")?.value).toBe("escape dots as \\. in regexes");
		expect(matchKeyLine("files: C:\\temp\\a.ts")?.value).toBe("C:\\temp\\a.ts");
	});
	it("unescapes punctuation and entities only", () => {
		expect(unescapeProtocolText("a\\_b \\n &amp; &unknown; &#60;")).toBe("a_b \\n & &unknown; <");
	});
	it("splits a one-line block at literal \\n only when the pieces start with keys", () => {
		const f = parseBlock("result: a\\nopen: b\\ntags: c");
		expect(f?.result).toEqual(["a"]);
		expect(f?.open).toEqual(["b"]);
		expect(f?.tags).toEqual(["c"]);
		expect(parseBlock('result: printf("\\n") fixed')?.result).toEqual(['printf("\\n") fixed']);
	});
});

describe("tolerant blocks", () => {
	it("parses a block with pipe separators and headings", () => {
		const f = parseBlock("result| fixed the trailer\nopen| none\n## Rules\n- tuples only");
		expect(f?.result).toEqual(["fixed the trailer"]);
		expect(f?.open).toEqual(["none"]);
		expect(f?.rule).toEqual(["tuples only"]);
	});
	it("unwraps a fenced block with pipe separators", () => {
		const r = extractBlock("Done.\n```\n<protocol>\nresult| x\n</protocol>\n```", "protocol");
		expect(r.body).toBe("result| x");
		expect(r.rest).toBe("Done.");
	});
});

describe("blocks quoted as indented code or blockquote", () => {
	const block = "<protocol>\nresult: example\n</protocol>";
	it("leaves an example indented as code alone", () => {
		const text = `The format:\n\n${block.replace(/^/gm, "    ")}\n\nThat is all.`;
		expect(extractBlock(text, "protocol")).toEqual({ body: undefined, rest: text });
		expect(hideBlocks(text, "protocol", false)).toBe(text);
	});
	it("leaves an example in a blockquote alone", () => {
		const text = `The format:\n\n${block.replace(/^/gm, "> ")}\n\nThat is all.`;
		expect(extractBlock(text, "protocol")).toEqual({ body: undefined, rest: text });
		expect(hideBlocks(text, "protocol", false)).toBe(text);
	});
	it("still takes the real block after a quoted example", () => {
		const text = `Example:\n\n${block.replace(/^/gm, "> ")}\n\nDone.\n<protocol>\nresult: real\n</protocol>`;
		const r = extractBlock(text, "protocol");
		expect(r.body).toBe("result: real");
		expect(r.rest).toContain("> result: example");
	});
	it("does not take indented lines without a blank line before them for code", () => {
		const r = extractBlock("Done.\n    <protocol>\n    result: x\n    </protocol>", "protocol");
		expect(r.body).toBe("result: x");
	});
});

describe("hasProtocolKeys", () => {
	it("decides storing vs. stripping in message_end, so it must agree with readBlock", () => {
		for (const t of [
			"result| x",
			"result -> x",
			"**Result:** x",
			"result = x",
			"## Open items\n- a",
			"result\\| x",
		]) {
			expect(hasProtocolKeys(t), t).toBe(true);
			expect(readBlock(t)?.level, t).toBeGreaterThan(0);
		}
		for (const t of ["result", "the result: x", "Result of the test = 5", "result> x"]) {
			expect(hasProtocolKeys(t), t).toBe(false);
		}
	});
	it("recognises protocol keys and their aliases", () => {
		expect(hasProtocolKeys("result: x")).toBe(true);
		expect(hasProtocolKeys("- summary: x")).toBe(true);
		expect(hasProtocolKeys("prose, no keys")).toBe(false);
	});
});

describe("hideBlocks", () => {
	it("hides complete blocks", () => {
		expect(hideBlocks("Hi\n<protocol>\nresult: x\n</protocol>", "protocol", false)).toBe("Hi");
	});
	it("hides an unfinished block and a half-typed tag while streaming", () => {
		expect(hideBlocks("Hi\n<protocol>\nresu", "protocol", true)).toBe("Hi");
		expect(hideBlocks("Hi\n<proto", "protocol", true)).toBe("Hi");
		expect(hideBlocks("a < b", "protocol", true)).toBe("a < b");
	});
	it("keeps an example block quoted in a fence visible", () => {
		const md = "Example:\n```\n<protocol>\nresult: x\n</protocol>\n```";
		expect(hideBlocks(md, "protocol", false)).toBe(md);
		expect(hideBlocks(md, "protocol", true)).toBe(md);
	});
	it("keeps prose around a tag quoted in a code span while streaming", () => {
		const md = "Heute: Inline-`<protocol>`-Blöcke und der Rest der Antwort.";
		expect(hideBlocks(md, "protocol", true)).toBe(md);
	});
	it("does not cut the answer at a tag that sits inside a sentence", () => {
		const md = "see <protocol> for the format\nand the rest of the answer";
		expect(hideBlocks(md, "protocol", true)).toBe(md);
	});
});

describe("parseBlock", () => {
	it("reads keys, repeats and continuation lines", () => {
		const f = parseBlock(
			"result: built terrain\ndecision: use GLX\ndecision: no SDL\nopen: shadows\n- fog\nrule: tuples only",
		);
		expect(f?.result).toEqual(["built terrain"]);
		expect(f?.decision).toEqual(["use GLX", "no SDL"]);
		expect(f?.open).toEqual(["shadows", "fog"]);
		expect(f?.rule).toEqual(["tuples only"]);
	});
	it("maps aliases and keeps an explicit 'none'", () => {
		const f = parseBlock("Decisions: a\nopen: none");
		expect(f?.decision).toEqual(["a"]);
		expect(f?.open).toEqual(["none"]);
	});
	it("returns undefined for an empty block", () => {
		expect(parseBlock("  \n ")).toBeUndefined();
	});
});

describe("activeRules", () => {
	it("adds, deduplicates and revokes", () => {
		const p = (rule: string[], revoke: string[] = []) =>
			({
				version: 1,
				userEntryId: "x",
				turn: 1,
				source: "inline",
				fields: { result: [], decision: [], files: [], open: [], rule, revoke, other: [] },
			}) as ProtocolEntryData;
		expect(
			activeRules([
				p(["Use tuples, not lists", "German comments"]),
				p(["use tuples, not lists"]),
				p([], ["tuples"]),
			]),
		).toEqual(["German comments"]);
	});
});

describe("chooseCut", () => {
	const branch = [
		user("q1"),
		assistant("a1"),
		user("q2"),
		assistant("a2"),
		user("q3"),
		assistant("a3"),
		user("q4"),
		assistant("a4"),
	];
	const turns = collectTurns(branch);
	const est = () => 10;
	it("keeps at most keepTurns whole turns", () => {
		const c = chooseCut(branch, turns, 3, 1000, est);
		expect(c?.keptTurns).toBe(3);
		expect(c?.firstKeptEntryId).toBe(turns[1].userEntryId);
	});
	it("keeps fewer turns when the budget is smaller", () => {
		expect(chooseCut(branch, turns, 3, 40, est)?.keptTurns).toBe(2);
	});
	it("never keeps everything", () => {
		expect(chooseCut(branch, turns, 10, 1000, est)?.keptTurns).toBe(3);
	});
	it("gives up when the last turn alone is too big", () => {
		expect(chooseCut(branch, turns, 3, 15, est)).toBeUndefined();
	});
});

/** n turns, each with a protocol; returns the branch and the user entries. */
function session(
	n: number,
	opts: { userText?: (i: number) => string; protocolFor?: (i: number) => string | undefined } = {},
) {
	const branch: PlainEntry[] = [];
	const users: PlainEntry[] = [];
	for (let i = 1; i <= n; i++) {
		const u = user(opts.userText?.(i) ?? `question ${i}`);
		users.push(u);
		branch.push(u, assistant(`answer ${i}`));
		const body = opts.protocolFor ? opts.protocolFor(i) : `result: result ${i}\nopen: item ${i}`;
		if (body !== undefined) branch.push(protocol(u.id, i, body));
	}
	return { branch, users };
}

const cfg = (over: Partial<ProtocolConfig> = {}): ProtocolConfig => ({ ...DEFAULT_CONFIG, ...over });

describe("planCompaction", () => {
	it("shows the newest turns in detail within the budget and folds the rest", () => {
		const { branch } = session(40);
		const plan = planCompaction({
			config: cfg({ detailMaxTokens: 300 }),
			branch,
			cutIndex: branch.length,
			splitTurn: false,
		});
		expect(plan.condensed.length).toBe(40);
		expect(plan.detail.length).toBeGreaterThan(2);
		expect(plan.detail.length).toBeLessThan(40);
		expect(plan.detail.at(-1)?.turn.number).toBe(40);
		const used = plan.detail.reduce((s, b) => s + tok(b.text) + 1, 0);
		expect(used).toBeLessThanOrEqual(300);
		expect(plan.toFold.map((t) => t.number)).toEqual(plan.older.map((t) => t.number));
		expect(plan.toFold[0].number).toBe(1);
	});

	it("puts pinned turns into the detail tier and skips turns already folded", () => {
		const { branch, users } = session(20);
		const pin: PlainEntry = {
			id: id(),
			type: "custom",
			customType: "protokoll-pin",
			data: { userEntryId: users[1].id, pinned: true },
		};
		const state: FoldState = { version: 2, narrative: "earlier", folded: "1-5", foreignConsumed: [] };
		const own: PlainEntry = {
			id: id(),
			type: "compaction",
			summary: "x",
			firstKeptEntryId: users[10].id,
			details: { protokoll: true, status: state },
		};
		const b = [...branch, pin, own];
		const plan = planCompaction({
			config: cfg({ detailMaxTokens: 400 }),
			branch: b,
			cutIndex: b.length,
			splitTurn: false,
		});
		expect(plan.detail.some((d) => d.turn.number === 2 && d.pinned)).toBe(true);
		expect(plan.previous?.narrative).toBe("earlier");
		expect(plan.toFold.some((t) => t.number <= 5)).toBe(false);
	});

	it("shows a pinned turn with its tool calls in full", () => {
		const u = user("write the terrain");
		const b: PlainEntry[] = [
			u,
			assistant("ok", { name: "write", arguments: { path: "terrain.c" } }),
			tool("write", "written"),
			assistant("done"),
			protocol(u.id, 1, "result: terrain written"),
			{ id: id(), type: "custom", customType: "protokoll-pin", data: { userEntryId: u.id, pinned: true } },
			user("next"),
			assistant("x"),
		];
		const plan = planCompaction({ config: cfg(), branch: b, cutIndex: b.length - 2, splitTurn: false });
		expect(plan.detail[0].pinned).toBe(true);
		expect(plan.detail[0].text).toContain('write(path="terrain.c")');
		expect(plan.detail[0].text).toContain("[Tool result write]: written");
	});

	it("takes a summary written by Pi as foreign input and skips the turns without protocol it covers", () => {
		const { branch, users } = session(12, { protocolFor: (i) => (i <= 4 ? undefined : `result: r${i}`) });
		const pi: PlainEntry = { id: id(), type: "compaction", summary: "PI SUMMARY", firstKeptEntryId: users[4].id };
		const b = [...branch, pi];
		const plan = planCompaction({
			config: cfg({ detailMaxTokens: 100 }),
			branch: b,
			cutIndex: b.length,
			splitTurn: false,
		});
		expect(plan.foreign.map((f) => f.summary)).toEqual(["PI SUMMARY"]);
		expect(plan.toFold.some((t) => t.number <= 4)).toBe(false);
	});

	it("includes the user message in the digest when keepUserMessages is off", () => {
		const { branch } = session(3, { protocolFor: () => undefined });
		const plan = planCompaction({
			config: cfg({ keepUserMessages: false }),
			branch,
			cutIndex: branch.length,
			splitTurn: false,
		});
		expect(plan.detail[0].text).toContain("[User]: question 1");
		expect(plan.missingTurns).toBe(3);
	});

	it("marks a split turn as in progress", () => {
		const { branch } = session(3);
		const plan = planCompaction({ config: cfg(), branch, cutIndex: branch.length - 1, splitTurn: true });
		expect(plan.detail.at(-1)?.inProgress).toBe(true);
		expect(plan.detail.at(-1)?.text).toContain("Turn 3 (in progress)");
	});
});

describe("foldInputs", () => {
	it("splits into chunks below the limit and reports their turns", () => {
		const { branch } = session(60, { userText: (i) => `question ${i} ${"x".repeat(250)}` });
		const config = cfg({ detailMaxTokens: 0, foldChunkTokens: 2000 });
		const plan = planCompaction({ config, branch, cutIndex: branch.length, splitTurn: false });
		const chunks = foldInputs(plan, branch, config);
		expect(chunks.length).toBeGreaterThan(1);
		for (const c of chunks) expect(tok(c.text)).toBeLessThanOrEqual(2000);
		expect(chunks.flatMap((c) => c.turns)).toEqual(plan.toFold.map((t) => t.number));
	});
});

describe("status", () => {
	it("never exceeds statusMaxTokens", () => {
		const config = cfg({ statusMaxTokens: 1000 });
		const many = (n: number, p: string) => Array.from({ length: n }, (_, i) => `${p} ${i} ${"word ".repeat(12)}`);
		const { text, dropped } = renderStatus(
			{
				rules: many(80, "rule"),
				open: many(80, "open"),
				files: Array.from({ length: 200 }, (_, i) => ({ path: `src/file${i}.c`, turn: i })),
				narrative: "state ".repeat(3000),
				pendingLines: many(300, "[T] line"),
				notes: many(10, "note"),
			},
			config,
			"1–300",
		);
		expect(tok(text)).toBeLessThanOrEqual(1000);
		expect(dropped.length).toBeGreaterThan(0);
		expect(text).toContain("protocol_search");
	});

	it("keeps everything when it fits", () => {
		const { text, dropped } = renderStatus(
			{
				rules: ["tuples only"],
				open: ["fog"],
				files: [{ path: "a.c", turn: 3 }],
				narrative: "Terrain works [T3].",
				pendingLines: [],
				notes: [],
			},
			cfg(),
			"1–3",
		);
		expect(dropped).toEqual([]);
		expect(text).toContain("- tuples only");
		expect(text).toContain("a.c [T3]");
		expect(text).toContain("State of work (covers turns 1–3)");
	});

	it("renders the whole summary", () => {
		const { branch } = session(4);
		const plan = planCompaction({ config: cfg(), branch, cutIndex: branch.length, splitTurn: false });
		const text = renderSummary("STATUS", plan.detail, cfg());
		expect(text).toContain("protocol_search");
		expect(text).toContain("### Turn 4");
		expect(text).toContain("User: question 4");
	});
});

describe("lists", () => {
	const p = (turn: number, body: string) =>
		({ version: 1, userEntryId: `u${turn}`, turn, source: "inline", fields: parseBlock(body) }) as ProtocolEntryData;
	it("keeps the last stated open items when a later protocol omits the key", () => {
		expect(currentOpenItems([p(1, "result: a\nopen: fog\nopen: shadows"), p(2, "result: b")])).toEqual([
			"fog",
			"shadows",
		]);
		expect(currentOpenItems([p(1, "open: fog"), p(2, "open: none")])).toEqual([]);
	});
	it("orders files by the turn that touched them last", () => {
		expect(touchedFiles([p(1, "files: a.c, b.c"), p(2, "files: a.c")])).toEqual([
			{ path: "a.c", turn: 2 },
			{ path: "b.c", turn: 1 },
		]);
	});
	it("encodes and decodes turn ranges", () => {
		expect(encodeRanges([5, 1, 2, 3, 7, 8])).toBe("1-3,5,7-8");
		expect([...decodeRanges("1-3,5,7-8")]).toEqual([1, 2, 3, 5, 7, 8]);
	});
});

describe("searchTurns", () => {
	it("ranks by matched words and phrase", () => {
		const { branch } = session(5, {
			userText: (i) =>
				i === 2 ? "please add shadow mapping to terrain.c" : i === 4 ? "fix the shadow acne" : `other ${i}`,
		});
		const hits = searchTurns(branch, "shadow mapping", 5);
		expect(hits[0].turn).toBe(2);
		expect(hits.map((h) => h.turn)).toContain(4);
		expect(hits[0].text).toContain("shadow mapping");
		expect(searchTurns(branch, "zzz", 5)).toEqual([]);
	});
});

describe("consolidation", () => {
	const rules = [
		"10 s runtime is enough",
		"10 s Laufzeit reicht",
		"measure with terrain off",
		"decided to use tuples",
	];
	const open = ["fix fade", "billboard"];
	it("keeps the chosen entries in their original wording", () => {
		const r = parseConsolidation("RULES: R1, R3\nOPEN: O2\nNOTES:\n- R2 duplicates R1 in German", rules, open);
		expect(r).toEqual({
			rules: ["10 s runtime is enough", "measure with terrain off"],
			open: ["billboard"],
			notes: ["R2 duplicates R1 in German"],
		});
	});
	it("reads ranges, bare numbers and none", () => {
		expect(parseConsolidation("RULES: R1-R3\nOPEN: none", rules, open)?.rules).toHaveLength(3);
		expect(parseConsolidation("RULES: 4\nOPEN: 1, 2", rules, open)?.open).toEqual(open);
	});
	it("rejects other forms, rewritten text and dropping every rule", () => {
		expect(parseConsolidation("Sure! Here is the list", rules, open)).toBeUndefined();
		expect(parseConsolidation("RULES:\n- deploy on friday\nOPEN: none", rules, open)).toBeUndefined();
		expect(parseConsolidation("RULES: none\nOPEN: none", rules, open)).toBeUndefined();
		expect(parseConsolidation("RULES: R9\nOPEN: none", rules, open)).toBeUndefined();
	});
	it("detects invented items", () => {
		expect(reviewIsSubset(["use tuples, never lists"], ["Use tuples never lists"])).toBe(true);
		expect(reviewIsSubset(["use tuples"], ["deploy to production on Friday"])).toBe(false);
	});
});

describe("loadConfig", () => {
	it("merges global and project files and reports bad keys", () => {
		const dir = mkdtempSync(join(tmpdir(), "protokoll-"));
		const agent = join(dir, "agent");
		const project = join(dir, "project");
		mkdirSync(agent);
		mkdirSync(join(project, ".pi"), { recursive: true });
		writeFileSync(join(agent, "protokoll.json"), JSON.stringify({ keepRecentTurns: 5, maxWords: "x", bogus: 1 }));
		writeFileSync(
			join(project, ".pi", "protokoll.json"),
			JSON.stringify({ keepRecentTurns: 2, compaction: "default" }),
		);
		const { config, warnings } = loadConfig(agent, project);
		expect(config.keepRecentTurns).toBe(2);
		expect(config.compaction).toBe("default");
		expect(config.maxWords).toBe(DEFAULT_CONFIG.maxWords);
		expect(warnings.length).toBe(2);
	});
});

describe("v3: files, digests, progress", () => {
	const p = (turn: number, body: string) =>
		({ version: 1, userEntryId: `u${turn}`, turn, source: "inline", fields: parseBlock(body) }) as ProtocolEntryData;

	it("does not split file names at commas inside braces", () => {
		expect(splitList("/tmp/tier{3,2,0}.ppm, /tmp/a.c; f(x, y).txt")).toEqual([
			"/tmp/tier{3,2,0}.ppm",
			"/tmp/a.c",
			"f(x, y).txt",
		]);
		expect(touchedFiles([p(2, "files: /tmp/tier{3,2,0}.ppm, b.c")]).map((f) => f.path)).toEqual([
			"/tmp/tier{3,2,0}.ppm",
			"b.c",
		]);
	});

	it("takes changed files from edit and write calls, relative to the project", () => {
		const u = user("make it");
		const entries = [
			u,
			assistant("", { name: "read", arguments: { path: "/home/x/proj/src/r.c" } }),
			assistant("", { name: "edit", arguments: { path: "/home/x/proj/src/scene.h", edits: [] } }),
			assistant("", { name: "write", arguments: { path: "/tmp/test_lod.c", content: "x" } }),
			assistant("", { name: "edit", arguments: { path: "/home/x/proj/src/scene.h" } }),
		];
		expect(toolCallFiles(entries, "/home/x/proj")).toEqual(["src/scene.h", "/tmp/test_lod.c"]);
		const turns = collectTurns(entries);
		const files = touchedFiles([p(1, "files: /home/x/proj/src/scene.h")], turns, "/home/x/proj");
		expect(files).toEqual([
			{ path: "src/scene.h", turn: 1 },
			{ path: "/tmp/test_lod.c", turn: 1 },
		]);
	});

	it("keeps start and end of a long digest", () => {
		const text = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
		const out = clipMiddle(text, 200, "middle cut");
		expect(out).toContain("line 0");
		expect(out).toContain("line 399");
		expect(out).toContain("middle cut");
		expect(tok(out)).toBeLessThanOrEqual(200);
	});

	it("shows the end of a turn without protocol, not only its start", () => {
		const u = user("mach weiter");
		const entries = [u];
		for (let i = 0; i < 60; i++) {
			entries.push(assistant(`step ${i}`, { name: "bash", arguments: { command: `make ${i}` } }));
			entries.push(tool("bash", `output ${i} `.repeat(30)));
		}
		entries.push(assistant("Final: tier bands done"));
		const turn = collectTurns(entries)[0];
		expect(turnHasWork(turn)).toBe(true);
		const text = renderDetailBlock(turn, undefined, {
			config: cfg({ digestMaxTokens: 800 }),
			pinned: false,
			inProgress: false,
			entries,
		});
		expect(text).toContain("step 0");
		expect(text).toContain("Final: tier bands done");
	});

	it("renders the progress of a turn in progress", () => {
		const u = user("mach weiter");
		const entries = [u, assistant("working", { name: "bash", arguments: { command: "make" } })];
		const turn = collectTurns(entries)[0];
		const text = renderDetailBlock(turn, p(1, "result: S1 done\nopen: S2 card bending"), {
			config: cfg(),
			pinned: false,
			inProgress: true,
			entries,
		});
		expect(text).toContain("(in progress)");
		expect(text).toContain("Progress so far");
		expect(text).toContain("Result: S1 done");
		expect(text).toContain("Still to do: S2 card bending");
	});

	it("uses protocols written during compaction", () => {
		const { branch } = session(4);
		// drop the protocol of turn 2
		const turns = collectTurns(branch);
		const t2 = turns[1];
		const without = branch.filter((e) => !(e.customType === "protokoll" && (e.data as ProtocolEntryData).turn === 2));
		const extra = new Map([[t2.userEntryId, { ...p(2, "result: backfilled two"), userEntryId: t2.userEntryId }]]);
		const plan = planCompaction({
			config: cfg(),
			branch: without,
			cutIndex: without.length,
			splitTurn: false,
			extraProtocols: extra,
		});
		expect(plan.detail.map((b) => b.text).join("\n")).toContain("Result: backfilled two");
		expect(plan.missingTurns).toBe(0);
	});
});

describe("runs with messages sent while the agent works", () => {
	/** u1 → tool call → [steer u2] → tool call → [steer u3] → final answer; then a new run u4. */
	const steeredSession = () => {
		const u1 = user("build the trees");
		const u2 = user("the leaves are red");
		const u3 = user("budget higher");
		const u4 = user("next topic");
		const branch: PlainEntry[] = [
			u1,
			assistant("", { name: "bash", arguments: { command: "make" } }),
			tool("bash", "ok"),
			u2,
			assistant("", { name: "edit", arguments: { path: "src/a.c" } }),
			tool("edit", "ok"),
			u3,
			assistant("done"),
			protocol(u3.id, 3, "result: trees built"), // stored by an older version under the steering message
			u4,
			assistant("ok"),
		];
		return { branch, u1, u2, u3, u4 };
	};

	it("counts a run with steering messages as one turn", () => {
		const { branch, u1, u2, u3, u4 } = steeredSession();
		const turns = collectTurns(branch);
		expect(turns.map((t) => t.userEntryId)).toEqual([u1.id, u4.id]);
		expect(turns[0].userEntryIds).toEqual([u1.id, u2.id, u3.id]);
		expect(turns[1].number).toBe(2);
	});

	it("files a protocol stored under a steering message to its run", () => {
		const { branch, u1 } = steeredSession();
		expect(collectProtocols(branch).get(u1.id)?.fields?.result).toEqual(["trees built"]);
	});

	it("keeps every user message of the run in the detail block", () => {
		const { branch } = steeredSession();
		const turn = collectTurns(branch)[0];
		const text = renderDetailBlock(turn, undefined, {
			config: cfg(),
			pinned: false,
			inProgress: false,
			entries: turn.entries,
		});
		expect(text).toContain("User: build the trees");
		expect(text).toContain("[while the assistant worked] the leaves are red");
		expect(text).toContain("[while the assistant worked] budget higher");
	});

	it("prefers the protocol of the latest message in a run over a later stored partial one", () => {
		const { branch, u1, u2 } = steeredSession();
		// an older version backfilled the middle part afterwards (appended at the end of the branch)
		branch.push(protocol(u2.id, 2, "result: partial middle part"));
		expect(collectProtocols(branch).get(u1.id)?.fields?.result).toEqual(["trees built"]);
	});

	it("does not let a missing marker hide a written protocol", () => {
		const { branch, u1 } = steeredSession();
		branch.push({
			id: "m",
			type: "custom",
			customType: "protokoll",
			data: { version: 1, userEntryId: u1.id, turn: 1, source: "missing" },
		});
		expect(collectProtocols(branch).get(u1.id)?.source).toBe("inline");
	});

	it("renumbers a state written with one turn per user message", () => {
		const { branch } = steeredSession();
		// old numbering: u1=1, u2=2, u3=3, u4=4
		const state: FoldState = {
			version: 2,
			narrative: "trees built [T3], next [T4]",
			folded: "1-3",
			foreignConsumed: [],
		};
		const s3 = renumberLegacyState(branch, state);
		expect(s3.version).toBe(3);
		expect(s3.folded).toBe("1");
		expect(s3.narrative).toBe("trees built [T1], next [T2]");
	});
});

describe("tidy lists from real sessions", () => {
	const p = (turn: number, body: string) =>
		({ version: 1, userEntryId: `u${turn}`, turn, source: "inline", fields: parseBlock(body) }) as ProtocolEntryData;

	it("keeps one wording of a rule the model restated", () => {
		const rules = activeRules([
			p(1, "rule: for test runs 10 s runtime is enough, a screenshot exists by then (also in the VM)"),
			p(2, "rule: test runs need only 10 s runtime, a screenshot exists by then (also in the VM)"),
			p(3, "rule: verify with landscape switched off when measuring tree colour"),
		]);
		expect(rules).toEqual([
			"test runs need only 10 s runtime, a screenshot exists by then (also in the VM)",
			"verify with landscape switched off when measuring tree colour",
		]);
	});

	it("reduces file entries to paths", () => {
		expect(cleanFileEntry("STATUS.md (commits 7e44efc, 1a897c5)")).toBe("STATUS.md");
		expect(cleanFileEntry("/tmp/ez-tree (clone)")).toBe("/tmp/ez-tree");
		expect(cleanFileEntry("src/trees_cpu.c — debug prints, uncommitted")).toBe("src/trees_cpu.c");
		expect(cleanFileEntry("earlier commit 9151618 emit_cap for non-terminal branch ends")).toBeUndefined();
		expect(cleanFileEntry("/tmp/tier{3,2,0}.ppm")).toBe("/tmp/tier{3,2,0}.ppm");
		const files = touchedFiles([
			p(
				1,
				"files: STATUS.md (commits 7e44efc, 1a897c5, 8b89396), src/main.c (all committed as 5c0aa56 and 24389dc)",
			),
			p(2, "files: STATUS.md"),
		]);
		expect(files).toEqual([
			{ path: "STATUS.md", turn: 2 },
			{ path: "src/main.c", turn: 1 },
		]);
	});

	it("accepts a review that merges two rules into one", () => {
		const input = [
			"verify with landscape switched off (DEMO_NOTERRAIN) when measuring tree colour",
			"verify leaf colour by same-camera forced-tier diff, not with full-scene green masks",
		];
		expect(
			reviewIsSubset(input, ["verify leaf colour with landscape switched off or by same-camera forced-tier diff"]),
		).toBe(true);
		expect(reviewIsSubset(input, ["deploy on friday afternoon"])).toBe(false);
	});

	it("marks a turn without any answer instead of an empty transcript", () => {
		const entries = [user("mach weiter")];
		const turn = collectTurns(entries)[0];
		const text = renderDetailBlock(turn, undefined, { config: cfg(), pinned: false, inProgress: false, entries });
		expect(text).toContain("User: mach weiter");
		expect(text).toContain("no answer recorded");
	});
});

describe("branches", () => {
	it("keeps the summary of a side branch the user left in the condensed turn", () => {
		const u1 = user("try approach A");
		const u2 = user("next");
		const branch: PlainEntry[] = [
			u1,
			assistant("done A"),
			protocol(u1.id, 1, "result: A tried"),
			{
				id: "bs",
				type: "branch_summary",
				summary: "Approach B was tried on a side branch and failed: shader too slow",
			},
			u2,
			assistant("ok"),
		];
		const plan = planCompaction({ config: cfg(), branch, cutIndex: branch.indexOf(u2), splitTurn: false });
		expect(plan.detail[0].text).toContain("Side branch explored and left: Approach B was tried");
		const digest = renderDetailBlock(collectTurns(branch)[0], undefined, {
			config: cfg(),
			pinned: false,
			inProgress: false,
			entries: collectTurns(branch)[0].entries,
		});
		expect(digest).toContain("Summary of a side branch the user left");
	});
});

describe("shell commands the user ran", () => {
	it("keeps !-commands with their output and leaves !!-commands out", () => {
		const u = user("look at this");
		const entries: PlainEntry[] = [
			u,
			assistant("ok"),
			protocol(u.id, 1, "result: looked"),
			{
				id: "b1",
				type: "message",
				message: { role: "bashExecution", command: "make 2>&1 | tail", output: "error: x undeclared" } as never,
			},
			{
				id: "b2",
				type: "message",
				message: { role: "bashExecution", command: "ls secret", output: "s", excludeFromContext: true } as never,
			},
		];
		const turn = collectTurns(entries)[0];
		const text = renderDetailBlock(turn, parseProtocol(u.id), {
			config: cfg(),
			pinned: false,
			inProgress: false,
			entries,
		});
		expect(text).toContain("User ran in the shell: make 2>&1 | tail");
		expect(text).toContain("error: x undeclared");
		expect(text).not.toContain("ls secret");
	});
	function parseProtocol(id: string): ProtocolEntryData {
		return { version: 1, userEntryId: id, turn: 1, source: "inline", fields: parseBlock("result: looked") };
	}
});

describe("context edits", () => {
	it("leaves out answers Pi removed from the context", () => {
		const u = user("q");
		const bad = assistant("failed attempt");
		const branch: PlainEntry[] = [
			u,
			bad,
			{ id: "ce", type: "context_edit", targetId: bad.id, replacement: null } as PlainEntry,
			assistant("good answer"),
		];
		const turn = collectTurns(branch)[0];
		expect(turn.entries.some((e) => e.id === bad.id)).toBe(false);
		expect(serializeTurnText(turn.entries)).toContain("good answer");
	});
	function serializeTurnText(entries: PlainEntry[]) {
		return entries.map((e) => JSON.stringify(e.message?.content ?? "")).join(" ");
	}
});

describe("answers from a question tool", () => {
	const answers = (text: string): PlainEntry => ({
		id: id(),
		type: "custom_message",
		customType: "pi-web.ask.answers",
		content: text,
	});

	it("starts a turn even when a tool result sits before it", () => {
		const branch: PlainEntry[] = [
			user("q"),
			assistant("questions posted", { name: "ask_user", arguments: { questions: [] } }),
			tool("ask_user", "Posted 11 questions. Ending this run."),
			answers("The user submitted answers.\n\n- target: selected lifetime"),
			assistant("implementing"),
		];
		const turns = collectTurns(branch);
		expect(turns).toHaveLength(2);
		expect(turns[1].entries[0].message).toBeUndefined();
		expect(isUserInput(turns[1].entries[0])).toBe(true);
	});

	it("does not count the answers when it renumbers a version-2 state", () => {
		const a = user("a");
		const b = user("b");
		const c = user("c");
		const branch: PlainEntry[] = [
			a,
			assistant("done a"),
			b,
			assistant("questions posted", { name: "ask_user", arguments: { questions: [] } }),
			tool("ask_user", "Posted 2 questions. Ending this run."),
			answers("The user submitted answers.\n\n- colour: selected green"),
			assistant("done with the answers"),
			c,
			assistant("done c"),
		];
		// old numbering: a=1, b=2, c=3 (the answers did not count); new runs: a=1, b=2, answers=3, c=4
		const state: FoldState = { version: 2, narrative: "c handled [T3]", folded: "1-3", foreignConsumed: [] };
		const s3 = renumberLegacyState(branch, state);
		expect(s3.narrative).toBe("c handled [T4]");
		expect(s3.folded).toBe("1-2,4");
	});

	it("keeps the answers in the turn's own text, and in the condensation of that turn", () => {
		const branch: PlainEntry[] = [
			user("q"),
			assistant("questions posted", { name: "ask_user", arguments: { questions: [] } }),
			tool("ask_user", "Posted 11 questions. Ending this run."),
			answers("The user submitted answers.\n\n- mechanism: selected amend"),
			assistant("working on it"),
		];
		const turn = collectTurns(branch)[1];
		expect(turnUserText(turn.entries, 4000)).toContain("selected amend");
		expect(serializeTurn(turn.entries, 400)).toContain("selected amend");
		const block = renderDetailBlock(turn, undefined, {
			config: DEFAULT_CONFIG,
			pinned: false,
			inProgress: true,
			entries: turn.entries,
		});
		expect(block).toContain("selected amend");
	});

	it("leaves a harness note out of the condensation", () => {
		const note: PlainEntry = {
			id: "n1",
			type: "custom_message",
			customType: "subsession.completion",
			content: "Subsession 01a1c231 is now idle.",
		};
		const branch: PlainEntry[] = [user("q"), assistant("working"), note, assistant("done")];
		const turn = collectTurns(branch)[0];
		expect(turn.entries).toHaveLength(4);
		expect(serializeTurn(turn.entries, 400)).not.toContain("subsession");
	});
});

describe("index of older turns", () => {
	it("lists every older turn while it fits and groups the oldest when it does not", () => {
		const { branch } = session(120, { protocolFor: (i) => `result: shader change number ${i} for the canopy cards` });
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		const all = buildIndex(turns.slice(0, 10), protocols, 5000);
		expect(all).toHaveLength(10);
		expect(all[0]).toBe("[T1] shader change number 1 for the canopy cards");
		const tight = buildIndex(turns, protocols, 800);
		expect(tight.at(-1)).toContain("[T120]");
		expect(tight[0]).toMatch(/^\[T1–T\d+\]/);
		expect(tight[0]).toContain("shader change number 1 for the… (T1)");
		expect(tight.reduce((s, l) => s + tok(l) + 1, 0)).toBeLessThanOrEqual(800);
	});

	it("uses the index line and search terms the model wrote with the turn", () => {
		const { branch } = session(60, {
			protocolFor: (i) =>
				`result: long result text ${i}\nindex: canopy step ${i} done\ntags: canopy cards, ${i % 2 ? "alpha fizzle" : "Blattfarbe"}`,
		});
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		expect(buildIndex(turns.slice(0, 1), protocols, 5000)).toEqual(["[T1] canopy step 1 done"]);
		const tight = buildIndex(turns, protocols, 400);
		expect(tight[0]).toMatch(/^\[T1–T\d+\] canopy cards \(T1–T\d+\); alpha fizzle \(T1, T3, /);
		expect(tight[0]).toContain("Blattfarbe (T2, T4");
		expect(tight.reduce((s, l) => s + tok(l) + 1, 0)).toBeLessThanOrEqual(400);
	});

	it("fills index and tags of old protocols from /protokoll heilen without replacing the model's own", () => {
		const parsed = parseSupplement(
			"T3\nindex: palette wald chosen\ntags: Blattfarbe, DEMO_LEAFPAL\n\n**T4**\nindex: only half",
		);
		expect([...parsed.keys()]).toEqual([3]);
		const { branch } = session(4, {
			protocolFor: (i) => (i === 4 ? "result: r4\nindex: own line\ntags: own" : `result: r${i}`),
		});
		const turns = collectTurns(branch);
		const sup = (n: number, index: string) => ({
			type: "custom",
			customType: SUPPLEMENT_ENTRY,
			id: `s${n}`,
			data: { userEntryId: turns[n - 1].userEntryId, turn: n, index: [index], tags: ["x"] },
		});
		const protocols = collectProtocols([...branch, sup(3, "palette wald chosen"), sup(4, "later")] as never);
		expect(protocols.get(turns[2].userEntryId)?.fields?.index).toEqual(["palette wald chosen"]);
		expect(protocols.get(turns[3].userEntryId)?.fields?.index).toEqual(["own line"]);
		expect(supplementPrompt([{ number: 3, user: "u", fields: parseBlock("result: r3") as never }])).toContain(
			"### T3",
		);
	});

	it("gives the narrative what index and lists leave, at least a fifth", () => {
		const cfg = { ...DEFAULT_CONFIG, statusMaxTokens: 8000 };
		expect(narrativeBudget(cfg, { index: [], rules: [], open: [], files: [] })).toBe(7700);
		const many = Array.from(
			{ length: 500 },
			(_, i) => `[T${i}] a fairly long index line about the leaf palette ${i}`,
		);
		expect(narrativeBudget(cfg, { index: many, rules: many, open: many, files: [] })).toBe(1700);
	});

	it("parses index and tags and ranks tag hits in search", () => {
		const f = parseBlock("result: x\nindex: palette wald chosen\ntags: Blattfarbe, DEMO_LEAFPAL");
		expect(f?.index).toEqual(["palette wald chosen"]);
		expect(f?.tags).toEqual(["Blattfarbe, DEMO_LEAFPAL"]);
		expect(systemPromptSection(DEFAULT_CONFIG)).toContain("tags: 3-6 search terms");
	});

	it("gives the index the budget of the missing state of work", () => {
		const parts = { rules: ["a rule"], open: ["an item"], files: [{ path: "a.c", turn: 1 }] };
		const on = { ...DEFAULT_CONFIG, statusMaxTokens: 8000 };
		const off = { ...on, stateOfWork: false };
		expect(indexBudget(on, parts)).toBe(2800); // its share of 35 %
		expect(indexBudget(off, parts)).toBeGreaterThan(7000); // what the short lists leave
		expect(indexBudget(off, parts)).toBeLessThanOrEqual(8000);
		// long lists keep their shares, the index gets the rest
		const long = { rules: Array(500).fill("a rule that is long enough to count"), open: [], files: [] };
		expect(indexBudget(off, long)).toBe(Math.max(2800, 8000 - 2000 - 300));
	});

	it("leaves the state of work out of the status when it is switched off", () => {
		const config = { ...DEFAULT_CONFIG, stateOfWork: false, statusMaxTokens: 1500 };
		const status = renderStatus(
			{
				rules: ["r"],
				open: ["o"],
				files: [],
				narrative: "OLD STATE",
				index: ["[T1] first"],
				pendingLines: ["x"],
				notes: [],
			},
			config,
			"1-10",
		);
		expect(status.text).not.toContain("State of work");
		expect(status.text).not.toContain("OLD STATE");
		expect(status.text).toContain("## Index of older turns");
		expect(status.text).toContain("[T1] first");
		expect(renderSummary(status.text, [], config)).toContain("condensed into the index below");
		expect(renderSummary("S", [], DEFAULT_CONFIG)).toContain("The state of work covers the oldest part");
	});

	it("keeps the requests unchanged while the block is written inline", () => {
		const config = { ...DEFAULT_CONFIG, inline: true };
		expect(followUpRequest(config)).toBe(FOLLOW_UP_PROMPT("protocol"));
		expect(interruptedRequest(config)).toBe(INTERRUPTED_PROMPT("protocol"));
		expect(progressRequest(config)).toBe(PROGRESS_PROMPT("protocol"));
	});

	it("asks for the protocol afterwards by default and writes interrupted turns at compaction", () => {
		expect(DEFAULT_CONFIG.inline).toBe(false);
		expect(DEFAULT_CONFIG.interruptedProtocol).toBe("compaction");
		const warnings: string[] = [];
		expect(mergeConfig(DEFAULT_CONFIG, { interruptedProtocol: "next-turn" }, "f", warnings).interruptedProtocol).toBe(
			"next-turn",
		);
		expect(mergeConfig(DEFAULT_CONFIG, { interruptedProtocol: "later" }, "f", warnings).interruptedProtocol).toBe(
			"compaction",
		);
		expect(warnings).toHaveLength(1);
	});

	it("carries the format in the request when nothing is in the system prompt", () => {
		const config = { ...DEFAULT_CONFIG, inline: false };
		for (const text of [followUpRequest(config), interruptedRequest(config), progressRequest(config)]) {
			// self-contained: the format, no reference to a system prompt the model never got
			expect(text).toContain("<protocol>");
			expect(text).toContain("tags: 3-6 search terms");
			expect(text).toContain(`Stay under ${config.maxWords} words`);
			expect(text).not.toMatch(/system prompt/i);
			expect(text).not.toContain("At the very end of every final answer");
			expect(text.trimEnd().endsWith("Do not mention the block in your answer.")).toBe(true);
		}
	});

	it("states the facts about context length instead of leaving them to guesswork", () => {
		expect(LONG_CHAT_NOTE).toContain("information about how full your context is");
		expect(LONG_CHAT_NOTE).toContain("never state or estimate a fill level");
		expect(LONG_CHAT_NOTE).toContain("Suggest a fresh session only if the user asks");
		// and when to look things up, worded for the time after the first compaction
		expect(LONG_CHAT_NOTE).toContain("Once older turns have been compacted");
		expect(LONG_CHAT_NOTE).toContain("look it up instead of guessing");
		// the note belongs to the chat prompt, not to the requests that only ask for a block
		expect(backfillPrompt(DEFAULT_CONFIG, 3, "User: x")).not.toContain(LONG_CHAT_NOTE);
	});

	it("knows which sections the model has, and which switch notes it still sees", () => {
		const head = { role: "system", content: "S" };
		const withSection = { role: "system", content: "", sections: { session_protocol: "RULES" } };
		const removed = { role: "system", content: "", sections: { session_protocol: null } };
		const on = { role: "custom", customType: SWITCH_MESSAGE, content: ENABLED_NOTE, details: { enabled: true } };
		const off = { role: "custom", customType: SWITCH_MESSAGE, content: DISABLED_NOTE, details: { enabled: false } };

		expect(hasSystemMessage([head])).toBe(true);
		expect(hasSystemMessage([])).toBe(false);
		expect(currentSections([head, withSection])).toEqual({ session_protocol: "RULES" });
		expect(currentSections([head, withSection, removed])).toEqual({});
		expect(switchNoteSeen([withSection, on], true)).toBe(true);
		expect(switchNoteSeen([withSection, on], false)).toBe(false);
		expect(switchNoteSeen([withSection, on, off], false)).toBe(true);
	});

	it("keeps the switch state of the session, including the hard variant", () => {
		const branch: PlainEntry[] = [
			{ id: "c1", type: "custom", customType: STATE_ENTRY, data: { enabled: false } },
			{ id: "c2", type: "custom", customType: STATE_ENTRY, data: { enabled: true } },
		];
		expect(sessionState(branch, true)).toEqual({ enabled: true, strip: false });
		branch.push({ id: "c3", type: "custom", customType: STATE_ENTRY, data: { enabled: false, strip: true } });
		expect(sessionState(branch, true)).toEqual({ enabled: false, strip: true });
		expect(sessionEnabled(branch, true)).toBe(false);
		// an older soft off never leaks a strip into a later state
		branch.push({ id: "c4", type: "custom", customType: STATE_ENTRY, data: { enabled: false } });
		expect(sessionState(branch, true)).toEqual({ enabled: false, strip: false });
	});

	it("drops only the switch notes that contradict the state after a compaction", () => {
		const off = {
			id: "m1",
			type: "custom_message",
			customType: SWITCH_MESSAGE,
			content: DISABLED_NOTE,
			details: { enabled: false },
		};
		const on = {
			id: "m2",
			type: "custom_message",
			customType: SWITCH_MESSAGE,
			content: ENABLED_NOTE,
			details: { enabled: true },
		};
		const branch: PlainEntry[] = [
			{ id: "u1", type: "message", message: { role: "user", content: "q" } },
			off,
			{ id: "u2", type: "message", message: { role: "user", content: "q2" } },
			on,
		];
		expect(staleSwitchEntries(branch, { enabled: false, strip: false })).toEqual([]); // no compaction yet

		branch.push({ id: "cmp", type: "compaction", firstKeptEntryId: "u2", summary: "s" });
		expect(switchEntries(branch)).toEqual([
			{ id: "m1", index: 1, on: false },
			{ id: "m2", index: 3, on: true },
		]);
		// soft off: the withdrawal still matches the section the prompt kept, the enabling note contradicts it
		expect(staleSwitchEntries(branch, { enabled: false, strip: false })).toEqual(["m2"]);
		// on: the section applies again, so the withdrawal is what contradicts
		expect(staleSwitchEntries(branch, { enabled: true, strip: false })).toEqual(["m1"]);
		// hard off: the rules are out of the prompt, so no note is needed at all
		expect(staleSwitchEntries(branch, { enabled: false, strip: true })).toEqual(["m1", "m2"]);

		branch.push({ id: "e1", type: "context_edit", targetId: "m1", replacement: null });
		expect(editedAway(branch)).toEqual(new Set(["m1"]));
		expect(staleSwitchEntries(branch, { enabled: true, strip: false })).toEqual([]); // stays done, no repeated edit

		// a note after the compaction describes the current state and is never touched
		branch.push({
			id: "m3",
			type: "custom_message",
			customType: SWITCH_MESSAGE,
			content: DISABLED_NOTE,
			details: { enabled: false },
		});
		expect(staleSwitchEntries(branch, { enabled: true, strip: false })).toEqual([]);
	});

	it("knows that a removed section was once in the prompt", () => {
		const branch: PlainEntry[] = [
			{ id: "s1", type: "message", message: { role: "system", content: "S" } },
			{ id: "s2", type: "message", message: { role: "system", content: "", sections: { session_protocol: "R" } } },
			{ id: "s3", type: "message", message: { role: "system", content: "", sections: { session_protocol: null } } },
		];
		expect(sectionKnownToBranch(branch, "session_protocol")).toBe(true);
		expect(sectionKnownToBranch(branch.slice(0, 1), "session_protocol")).toBe(false);
		expect(sectionKnownToBranch([], "session_protocol")).toBe(false);
	});

	it("reads durations the way a user counts them", () => {
		expect(compactDuration(900)).toBe("900 ms");
		expect(compactDuration(4500)).toBe("4.5 s");
		expect(compactDuration(45_000)).toBe("45 s");
		expect(compactDuration(125_000)).toBe("2 m 5 s");
	});

	it("describes a stored compaction in one line", () => {
		const base = {
			version: 1 as const,
			outcome: "protocol" as const,
			startedAt: "2026-10-28T10:00:00.000Z",
			durationMs: 65_000,
			steps: [],
			notes: [],
		};
		expect(compactStatusLine({ ...base, condensedTurns: 4, detailTurns: 2, keptTurns: 3 })).toBe(
			"compaction in 1 m 5 s: 4 turns condensed, 2 in detail, 3 kept in full",
		);
		expect(compactStatusLine({ ...base, condensedTurns: 4, detailTurns: 2, keptTurns: 3, pending: 2 })).toContain(
			", 2 not folded yet",
		);
		expect(compactStatusLine({ ...base, outcome: "no_room" })).toBe("compaction in 1 m 5 s: no room – Pi summarizes");
		expect(compactStatusLine({ ...base, outcome: "failed" })).toBe("compaction in 1 m 5 s: failed – Pi summarizes");
	});

	it("shows the measured time of a compaction in the export", () => {
		const status: CompactEntryData = {
			version: 1,
			outcome: "protocol",
			startedAt: "2026-10-28T10:00:00.000Z",
			durationMs: 45_000,
			steps: [{ label: "turn 2: write missing protocol", state: "ok", ms: 1200 }],
			notes: [],
		};
		const branch: PlainEntry[] = [
			{ id: "u1", type: "message", message: { role: "user", content: "question" } },
			{ id: "s1", type: "custom", customType: COMPACT_ENTRY, data: status },
			{
				id: "k1",
				type: "compaction",
				summary: "S",
				firstKeptEntryId: "u1",
				tokensBefore: 900,
				details: { protokoll: true, version: 3, detailTurns: 1 },
			},
		];
		const out = diagnosticAppendix(branch, DEFAULT_CONFIG, false);
		expect(out).toContain("| 1 | protokoll | 45 s | 900 |");
	});
});

describe("the model of the extension's own requests", () => {
	it("is unset by default, so the session model keeps being used", () => {
		expect(DEFAULT_CONFIG.auxiliaryModel).toBe("");
	});

	it("takes a provider/model reference, and only splits at the first slash", () => {
		const warnings: string[] = [];
		const merged = mergeConfig(DEFAULT_CONFIG, { auxiliaryModel: "openai/gpt-4.1-mini" }, "t.json", warnings);
		expect(merged.auxiliaryModel).toBe("openai/gpt-4.1-mini");
		expect(warnings).toEqual([]);
		expect(parseModelRef("openai/google/gemini-pro")).toEqual({ provider: "openai", id: "google/gemini-pro" });
		for (const bad of ["", "gpt-4", "/only-id", "provider/", "  /x"]) expect(parseModelRef(bad)).toBeNull();
	});

	it("reports a malformed reference instead of applying it", () => {
		const warnings: string[] = [];
		const merged = mergeConfig(DEFAULT_CONFIG, { auxiliaryModel: "gpt-4" }, "t.json", warnings);
		expect(merged.auxiliaryModel).toBe("");
		expect(warnings.some((w) => w.includes('"auxiliaryModel"'))).toBe(true);
		const typed: string[] = [];
		expect(mergeConfig(DEFAULT_CONFIG, { auxiliaryModel: 7 }, "t.json", typed).auxiliaryModel).toBe("");
		expect(typed.length).toBe(1);
	});

	it("knows the provider that cannot serve a direct request", () => {
		expect(isUnsupportedModelCall({ provider: "cursor", api: "openai-completions" })).toBe(true);
		expect(isUnsupportedModelCall({ provider: "other", api: "cursor-sdk" })).toBe(true);
		expect(isUnsupportedModelCall({ provider: "openai", api: "openai-completions" })).toBe(false);
		expect(isUnsupportedModelCall({})).toBe(false);
	});
});

describe("stats: numbers per compaction", () => {
	const pass = (over: Partial<CompactEntryData> = {}): CompactEntryData =>
		({
			version: 1,
			outcome: "protocol",
			startedAt: "2026-11-15T10:00:00.000Z",
			durationMs: 45_000,
			steps: [],
			notes: [],
			tokensBefore: 200_000,
			condensedTurns: 12,
			detailTurns: 5,
			keptTurns: 3,
			missingTurns: 1,
			...over,
		}) as CompactEntryData;

	const afterEntry = (compactionId: string, over: Partial<CompactAfterData> = {}): PlainEntry => ({
		id: `after-${compactionId}`,
		type: "custom",
		customType: COMPACT_AFTER_ENTRY,
		data: {
			version: 1,
			compactionEntryId: compactionId,
			fromExtension: true,
			tokensBefore: 200_000,
			totalAfter: 67_000,
			systemPrompt: 4_000,
			summary: 35_000,
			keptVerbatim: 28_000,
			contextWindow: 200_000,
			...over,
		},
	});

	const mixedBranch = (): PlainEntry[] => [
		user("one"),
		assistant("a1"),
		{ id: "p1", type: "custom", customType: COMPACT_ENTRY, data: pass() },
		{
			id: "k1",
			type: "compaction",
			summary: "S1",
			firstKeptEntryId: "e2",
			tokensBefore: 213_451,
			timestamp: "2026-11-15T10:01:00.000Z",
			details: { protokoll: true },
		},
		afterEntry("k1", { totalAfter: 70_000, summary: 40_000 }),
		user("two"),
		// Pi compacted on its own: no pass entry and no numbers of ours
		{ id: "k2", type: "compaction", summary: "S2", firstKeptEntryId: "e5", tokensBefore: 120_000, details: {} },
		// a pass written by an older version: the newer fields are missing
		{
			id: "p3",
			type: "custom",
			customType: COMPACT_ENTRY,
			data: { version: 1, outcome: "no_room", startedAt: "2026-11-15T11:00:00.000Z" } as unknown as CompactEntryData,
		},
		{
			id: "k3",
			type: "compaction",
			summary: "S3",
			firstKeptEntryId: "e5",
			tokensBefore: 150_000,
			details: { protokoll: true },
		},
		afterEntry("k3"),
	];

	it("joins the pass, the compaction entry and the stored after-numbers", () => {
		const stats = sessionStats(mixedBranch());
		expect(stats.rows.map((r) => [r.number, r.by, r.outcome])).toEqual([
			[1, "protokoll", "protocol"],
			[2, "Pi", undefined],
			[3, "protokoll", "no_room"],
		]);
		expect(stats.rows[0].after?.totalAfter).toBe(70_000);
		expect(stats.rows[1].after).toBeUndefined();
		expect(stats.rows[1].tokensBefore).toBe(120_000);
		// the old pass entry has no duration and no turn counts: nothing is guessed
		expect(stats.rows[2].durationMs).toBeUndefined();
		expect(stats.rows[2].condensedTurns).toBeUndefined();
		expect(stats.rows[2].after?.summary).toBe(35_000);
		expect(stats.totals).toMatchObject({ protokoll: 2, pi: 1, noRoom: 1, failed: 0 });
	});

	it("prints a dash for every number that was never stored", () => {
		const table = statsTable(sessionStats(mixedBranch()));
		expect(table).toHaveLength(5);
		expect(table[2]).toContain("| 1 |");
		expect(table[3]).toContain("| 2 | – | Pi | 120,000 | – | – | – | – | – | – | – | – | – / – / – | – |");
		expect(table[4]).toContain("| 3 |");
		expect(table[4]).toContain("| 150,000 | 67,000 | 4,000 | 35,000 | 28,000 |");
	});

	it("takes the middle value for an odd count and the mean of two for an even count", () => {
		expect(medianOf([5, 1, 3])).toBe(3);
		expect(medianOf([5, 1, 3, 11])).toBe(4);
		expect(medianOf([])).toBeUndefined();
		const totals = sessionStats(mixedBranch()).totals;
		expect(totals.medians.before).toBe(150_000);
		expect(totals.maxima.before).toBe(213_451);
		expect(totals.medians.afterTotal).toBe(68_500);
		expect(totals.maxima.summary).toBe(40_000);
		expect(totals.medians.durationMs).toBe(45_000);
	});

	it("reports the totals and always names the cache situation", () => {
		const lines = statsTotalsLines(sessionStats(mixedBranch()));
		expect(lines.some((l) => l.startsWith("compactions: 3 (protokoll 2, Pi 1; no room 1, failed 0)"))).toBe(true);
		expect(lines.some((l) => l.includes("before: median 150,000, max 213,451"))).toBe(true);
		// the branch has no usage data at all
		expect(lines.at(-3)).toBe("prompt cache: no usage data in this session");
		expect(lines.at(-2)).toBe("lookups: none – the model has not looked into earlier turns in this session");
		expect(lines.at(-1)).toBe("lenient reads: none (every protocol as documented)");
		expect(STATS_LEGEND.some((l) => l.startsWith("after total = everything the model sees"))).toBe(true);
	});

	it("reads the prompt cache from the provider usage data when it is there", () => {
		const withUsage = (input: number, cacheRead: number): PlainEntry => ({
			id: id(),
			type: "message",
			message: {
				role: "assistant",
				content: "answer",
				usage: { input, output: 10, cacheRead, cacheWrite: 0 },
			} as unknown as PlainMessage,
		});
		const branch = [user("q"), withUsage(1000, 0), withUsage(1000, 9000), withUsage(1000, 21000)];
		expect(collectUsageStats(branch)).toMatchObject({
			requests: 3,
			cached: 2,
			cacheReadMedian: 9000,
			cacheReadMax: 21000,
		});
		expect(usageLines(collectUsageStats(branch))[0]).toBe(
			"prompt cache: 3 requests with usage data, 2 of them with a cache read above zero",
		);
		// a session written without usage fields reports that instead of zeros
		expect(collectUsageStats([user("q"), assistant("a")])).toEqual({ requests: 0, cached: 0 });
	});

	it("counts the lookups the model made itself, per tool and per turn, and marks failed ones", () => {
		const call = (callId: string, name: string, args: Record<string, unknown>): PlainEntry => ({
			id: id(),
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name, arguments: args }],
			},
		});
		const result = (callId: string, isError: boolean): PlainEntry => ({
			id: id(),
			type: "message",
			message: { role: "toolResult", toolCallId: callId, isError, content: [] } as unknown as PlainMessage,
		});
		const branch = [
			user("first"),
			call("x1", "bash", { command: "ls" }),
			assistant("done"),
			user("second"),
			call("x2", "protocol_search", { query: "watchdog | timeout" }),
			result("x2", false),
			call("x3", "protocol_turn", { turn: 999 }),
			result("x3", true),
			assistant("found it"),
			user("third"),
			call("x4", "protocol_read", { turns: "1-2" }),
			result("x4", false),
		];
		const l = collectLookupStats(branch);
		expect(l.byTool).toEqual({ protocol_search: 1, protocol_read: 1, protocol_turn: 1, protocol_state: 0 });
		expect(l.turns).toEqual([2, 3]);
		expect(l.failed).toBe(1);
		expect(l.calls.map((c) => [c.turn, c.tool, c.failed])).toEqual([
			[2, "protocol_search", false],
			[2, "protocol_turn", true],
			[3, "protocol_read", false],
		]);
		expect(lookupLines(l)).toEqual([
			"lookups: 3 in 2 turns (protocol_search 1, protocol_read 1, protocol_turn 1; failed 1)",
		]);
		const table = lookupTable(l);
		// a pipe inside the arguments must not break the Markdown row
		expect(table[2]).toBe('| 2 | protocol_search | `{"query":"watchdog \\| timeout"}` |  |');
		expect(table[3]).toContain("| failed |");
		expect(sessionStats(branch).totals.lookups.calls).toHaveLength(3);
	});
});

describe("recall: what the summary still holds of old turns", () => {
	const withProtocols = (n: number, from = 1): PlainEntry[] => {
		const out: PlainEntry[] = [];
		for (let i = from; i < from + n; i++) {
			const u = user(`why does sensor ${i} drift?`);
			out.push(u, assistant("looking"), protocol(u.id, i, `result: sensor ${i} calibrated to 0.4 ms`));
		}
		return out;
	};

	it("takes only turns that left the context and state a result or a decision", () => {
		const branch = withProtocols(7);
		const bare = user("and the cache?");
		branch.push(bare, assistant("no"), protocol(bare.id, 8, "tags: cache"));
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		// the cut sits at turn 8: everything before it is out of the context
		expect(recallCandidates(turns, protocols, turns[7].index).map((t) => t.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
	});

	it("keeps only the eligible turns and skips user messages too short to name a subject", () => {
		const branch = withProtocols(4);
		const shortOne = user("yes, go ahead");
		branch.push(shortOne, assistant("done"), protocol(shortOne.id, 5, "result: migration applied"));
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		expect(recallCandidates(turns, protocols, branch.length).map((t) => t.number)).toEqual([1, 2, 3, 4]);
		// only turns left as index lines (outside the detail tier) are asked about
		const eligible = new Set([turns[0].userEntryId, turns[2].userEntryId]);
		expect(recallCandidates(turns, protocols, branch.length, eligible).map((t) => t.number)).toEqual([1, 3]);
	});

	it("skips turns whose protocol holds neither a result nor a decision", () => {
		const bare = user("nothing recorded here");
		const branch: PlainEntry[] = [bare, assistant("ok"), protocol(bare.id, 1, "tags: none"), ...withProtocols(3, 2)];
		const turns = collectTurns(branch);
		const protocols = collectProtocols(branch);
		expect(recallCandidates(turns, protocols, branch.length).map((t) => t.number)).toEqual([2, 3, 4]);
	});

	it("spreads the items over the session and picks the same ones every time", () => {
		const cands = Array.from({ length: 7 }, (_, i) => ({ number: i + 1 }) as Turn);
		expect(recallPick(cands, 3).map((t) => t.number)).toEqual([2, 4, 6]);
		expect(recallPick(cands, 3).map((t) => t.number)).toEqual([2, 4, 6]);
		// a seed rotates the list instead of picking at random
		expect(recallPick(cands, 3, 1).map((t) => t.number)).toEqual([3, 5, 7]);
		expect(recallPick(cands, 50)).toHaveLength(7);
		const many = Array.from({ length: 40 }, (_, i) => ({ number: i + 1 }) as Turn);
		expect(recallPick(many, 50)).toHaveLength(20);
	});

	it("asks in the user's own words, without the turn number and without the protocol", () => {
		const q = recallQuestion("why does sensor 4 drift, and what did we change?");
		expect(q).toContain("Earlier in this session I asked:");
		expect(q).toContain("why does sensor 4 drift");
		expect(q).toContain("What was the result or decision?");
		expect(q).toContain("Answer in two or three sentences.");
		expect(q).not.toContain("calibrated");
		const long = recallQuestion("drift ".repeat(1000));
		expect(long.length).toBeLessThan(RECALL_QUESTION_CHARS + 140);
		expect(long).toContain("shortened");
	});

	it("expects result and decision, nothing else of the protocol", () => {
		const p: ProtocolEntryData = {
			version: 1,
			userEntryId: "u1",
			turn: 3,
			source: "inline",
			fields: { ...emptyFields(), result: ["fixed the drift"], decision: ["use 0.4 ms"], open: ["later"] },
		};
		expect(recallExpected(p)).toBe("fixed the drift\nuse 0.4 ms");
		expect(recallExpected({ ...p, fields: { ...emptyFields(), tags: ["x"] } })).toBe("");
		expect(recallExpected(undefined)).toBe("");
	});

	it("reads the judge's verdict and decides the cases that need no judge", () => {
		expect(recallJudgeVerdict("CORRECT")).toBe("correct");
		expect(recallJudgeVerdict("Verdict: wrong – it talks about another turn")).toBe("wrong");
		expect(recallJudgeVerdict("partial")).toBe("partial");
		expect(recallJudgeVerdict("UNKNOWN.")).toBe("unknown");
		expect(recallJudgeVerdict("I cannot rate this")).toBe("unscored");
		expect(recallJudgeVerdict(undefined)).toBe("unscored");
		// a judge that explains itself ends with the verdict: the last word counts
		expect(recallJudgeVerdict("Not CORRECT – it names the outdated state. WRONG")).toBe("wrong");
		// an empty answer is unknown, a tool call written as text (no tools declared) is a lookup
		expect(recallPreVerdict(undefined, false)).toBe("unknown");
		expect(recallPreVerdict("  ", true)).toBe("unknown");
		const asText =
			"Let me search the protocol.  <tool_call> <function=protocol_search> <parameter=keywords> pipewire </parameter> </function> </tool_call>";
		expect(recallWantsLookup(asText)).toBe(true);
		expect(recallPreVerdict(asText, false)).toBe("lookup");
		// with tools the final round has none: a tool call written there means the model gave up
		expect(recallPreVerdict(asText, true)).toBe("unknown");
		expect(recallPreVerdict("<tool_call> <function=bash> <parameter=command> ls </parameter>", true)).toBe("unknown");
		expect(recallPreVerdict("the sensor was calibrated to 0.4 ms", false)).toBeUndefined();
		expect(recallWantsLookup("the sensor reads 0.4 ms now")).toBe(false);
	});

	it("gives the judge the question, the record and the answer, and lets details be missing", () => {
		const prompt = recallJudgePrompt("What was decided?", "sensor calibrated to 0.4 ms", "we calibrated it");
		expect(prompt).toContain("Question: What was decided?");
		expect(prompt).toContain("Record: sensor calibrated to 0.4 ms");
		expect(prompt).toContain("Answer: we calibrated it");
		expect(prompt).toContain("does not need its numbers");
		for (const word of ["CORRECT", "PARTIAL", "UNKNOWN", "WRONG"]) expect(prompt).toContain(word);
	});

	it("sums up a mixed run and shows both sides of the comparison", () => {
		const expected = "sensor calibrated to 0.4 ms";
		const item = (turn: number): RecallItem => ({ turn, userEntryId: `u${turn}`, question: "q?", expected });
		const rows: RecallTurnResult[] = [
			{
				item: item(3),
				a: { text: "the sensor was calibrated to 0.4 ms", verdict: "correct", similarity: 0.8 },
				b: { text: "no idea", verdict: "unknown", similarity: 0 },
			},
			{
				item: item(9),
				a: { text: "it was about the reverb", verdict: "wrong", similarity: 0 },
				b: { text: "<tool_call>", verdict: "lookup", similarity: 0 },
			},
		];
		const totalsA = recallTotals(rows.map((r) => r.a));
		expect(totalsA.correct).toBe(1);
		expect(totalsA.wrong).toBe(1);
		expect(totalsA.meanSimilarity).toBe(0.4);
		expect(recallTotalsLine(totalsA)).toBe("1 correct, 1 wrong");
		const text = recallReport(rows, { fold: false, tools: false, modelCalls: 6 }).join("\n");
		expect(text).toContain("A: 1 correct, 1 wrong");
		expect(text).toContain("B: 1 unknown, 1 lookup");
		expect(text).toContain("model calls: 6");
		expect(text).toContain("stored state of work was used as it is, without a model call");
		expect(text).toContain("The requests carried no tools");
		expect(text).toContain("## Turn 3 — A: correct");
		expect(text).toContain("Answer A: the sensor was calibrated to 0.4 ms");
		// with --fold and --tools the report says so, and counts the lookups
		const withTools: RecallTurnResult[] = rows.map((r) => ({ ...r, a: { ...r.a, toolCalls: 2 } }));
		const t2 = recallReport(withTools, { fold: true, tools: true, modelCalls: 9 }).join("\n");
		expect(t2).toContain("folded with the model");
		expect(t2).toContain("had the lookup tools");
		expect(t2).toContain("A: 1 correct, 1 wrong · 4 lookups");
		expect(t2).toContain("| 3 | correct (2 lookups) |");
	});

	it("puts the turns that are still verbatim behind the summary", () => {
		const text = recallVerbatim(collectTurns([user("first question"), assistant("answer")]), cfg());
		expect(text).toContain("Turns still in the context word for word");
		expect(text).toContain("first question");
		expect(recallVerbatim([], cfg())).toBe("");
	});
});
