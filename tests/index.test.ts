/**
 * Drives the extension through a stand-in for Pi's ExtensionAPI: events are fired by hand,
 * the model is a scripted stub. Checks the wiring, not Pi itself.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
	COMPACT_AFTER_ENTRY,
	COMPACT_ENTRY,
	type CompactAfterData,
	type CompactEntryData,
	collectProtocols,
	collectTurns,
	type PlainEntry,
	PROGRESS_CHANNEL,
	type ProgressEvent,
	type ProtocolEntryData,
	tok,
} from "../src/core.ts";
import protokoll, { forceThinkingLevel, outputPath, Progress, tailText } from "../src/index.ts";

type Handler = (event: any, ctx: any) => any;

type ModelAnswer = string | { toolCall: { name: string; arguments: Record<string, unknown> } };

function harness(modelAnswers: ModelAnswer[] = [], config?: Record<string, unknown>) {
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-agent-"));
	// the test window is tiny (10 000 tokens), so the status gets a matching budget
	writeFileSync(
		join(process.env.PI_CODING_AGENT_DIR, "protokoll.json"),
		JSON.stringify({ statusMaxTokens: 1500, inline: true, ...(config ?? {}) }),
	);
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	let activeTools = ["read", "bash"];
	const branch: PlainEntry[] = [];
	/** models the registry can find by "provider/id", besides the session model */
	const models: Record<string, unknown>[] = [{ id: "m", provider: "test", contextWindow: 10_000 }];
	const notes: string[] = [];
	const requests: any[] = [];
	const widgets: (string[] | undefined)[] = [];
	/** what the extension puts on the shared bus while a run is going */
	const bus: { channel: string; data: any }[] = [];
	let seq = 0;

	const pi: any = {
		on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
		events: {
			emit: (channel: string, data: unknown) => bus.push({ channel, data }),
			on: () => () => {},
		},
		registerTool: (t: any) => tools.set(t.name, t),
		registerCommand: (n: string, c: any) => commands.set(n, c),
		registerMarkdownTransformer: () => {},
		registerEntryRenderer: () => {},
		registerMessageRenderer: () => {},
		getActiveTools: () => activeTools,
		getThinkingLevel: () => "medium",
		setActiveTools: (t: string[]) => {
			activeTools = t;
		},
		appendEntry: (customType: string, data: unknown) =>
			branch.push({ id: `c${++seq}`, type: "custom", customType, data }),
		/** Pi appends the message where it stands; the model reads it from there on. */
		sendMessage: (message: any) =>
			branch.push({
				id: `m${++seq}`,
				type: "custom_message",
				customType: message.customType,
				content: message.content,
				details: message.details,
			}),
	};
	const ctx: any = {
		cwd: mkdtempSync(join(tmpdir(), "pi-cwd-")),
		hasUI: false,
		ui: {
			notify: (m: string) => notes.push(m),
			setStatus: () => {},
			setWidget: (_key: string, lines: string[] | undefined) => widgets.push(lines),
			editor: async () => undefined,
			confirm: async () => false,
		},
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => "s1",
			/** like Pi: a compaction cuts the branch, system messages before the cut drop out, edits remove entries */
			buildSessionProjection: () => {
				let entries = branch;
				const cut = [...branch].reverse().find((e) => e.type === "compaction");
				if (cut) {
					const at = branch.indexOf(cut);
					const kept: PlainEntry[] = [];
					let found = false;
					for (let i = 0; i < at; i++) {
						const e = branch[i];
						if (e.id === cut.firstKeptEntryId) found = true;
						if (found && !(e.type === "message" && e.message?.role === "system")) kept.push(e);
					}
					entries = [cut, ...kept, ...branch.slice(at + 1)];
				}
				const gone = new Set(
					entries
						.filter((e) => e.type === "context_edit" && e.replacement === null && e.targetId)
						.map((e) => e.targetId as string),
				);
				const projected = entries.map((e) => ({
					sourceEntry: e,
					messages: gone.has(e.id)
						? []
						: e.type === "message"
							? [e.message]
							: e.type === "custom_message"
								? [{ role: "custom", customType: e.customType, content: e.content, details: e.details }]
								: e.type === "compaction"
									? [
											...(e.systemMessage ? [e.systemMessage] : []),
											{ role: "compactionSummary", summary: e.summary ?? "" },
										]
									: [],
				}));
				return { entries: projected, messages: projected.flatMap((e) => e.messages) };
			},
		},
		model: { id: "m", provider: "test", contextWindow: 10_000 },
		getContextUsage: () => ({ contextWindow: 10_000, tokens: 0, percent: 0 }),
		modelRegistry: {
			find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
			streamSimple: (model: unknown, context: any, options: any) => {
				requests.push({ model, context, options });
				const next = modelAnswers.shift() ?? "";
				if (typeof next !== "string") {
					const call = { type: "toolCall", id: `call-${requests.length}`, ...next.toolCall };
					return { result: async () => ({ role: "assistant", content: [call], stopReason: "toolUse" }) };
				}
				return {
					result: async () => ({ role: "assistant", content: [{ type: "text", text: next }], stopReason: "stop" }),
				};
			},
		},
		signal: undefined,
	};
	protokoll(pi);
	/** Sections the model has: every later system message patches single ones (null removes one). */
	const sectionsOfModel = () => {
		const out: Record<string, string> = {};
		for (const e of branch) {
			if (e.type !== "message" || e.message?.role !== "system") continue;
			const patches = (e.message as { sections?: Record<string, string | null> }).sections ?? {};
			for (const [name, value] of Object.entries(patches)) {
				if (value === null) delete out[name];
				else out[name] = value;
			}
		}
		return out;
	};
	/** What Pi makes of the prompt options a handler left: a patch, never a new head. */
	const applyPrompt = (sections: Record<string, string>) => {
		if (!branch.some((e) => e.type === "message" && e.message?.role === "system"))
			branch.unshift({ id: `s${++seq}`, type: "message", message: { role: "system", content: "S" } });
		const before = sectionsOfModel();
		const patch: Record<string, string | null> = {};
		for (const [name, value] of Object.entries(sections)) if (before[name] !== value) patch[name] = value;
		for (const name of Object.keys(before)) if (sections[name] === undefined) patch[name] = null;
		if (Object.keys(patch).length)
			branch.push({
				id: `s${++seq}`,
				type: "message",
				message: { role: "system", content: "", sections: patch } as never,
			});
	};
	const fire = async (name: string, event: any) => {
		let result: any;
		for (const h of handlers.get(name) ?? []) result = (await h(event, ctx)) ?? result;
		if (name === "before_agent_start") {
			applyPrompt(event.systemPromptOptions?.sections ?? {});
			const note = result?.message;
			if (note)
				branch.push({
					id: `m${++seq}`,
					type: "custom_message",
					customType: note.customType,
					content: note.content,
					details: note.details,
				});
		}
		return result;
	};
	const addUser = (text: string) => {
		const e: PlainEntry = { id: `u${++seq}`, type: "message", message: { role: "user", content: text } };
		branch.push(e);
		return e;
	};
	const addAssistant = (text: string) => {
		const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
		branch.push({ id: `a${++seq}`, type: "message", message });
		return message;
	};
	const settle = (last: any) =>
		fire("agent_before_settle", {
			outcome: "completed",
			entries: [],
			continue: false,
			context: {
				contextMessages: [last],
				llmMessages: [{ role: "system", content: "S" }, last],
				contextEntries: [],
				pendingMessages: [],
				canContinue: false,
			},
		});
	/** One full turn as Pi would run it; returns the protocol draft the extension proposed. */
	const turn = async (userText: string, answer: string) => {
		addUser(userText);
		const sections: Record<string, string> = {};
		await fire("before_agent_start", { systemPromptOptions: { sections } });
		let message: any = { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" };
		const replaced = await fire("message_end", { message });
		if (replaced?.message) message = replaced.message;
		branch.push({ id: `a${++seq}`, type: "message", message });
		const r = await settle(message);
		for (const d of r?.entries ?? []) branch.push({ id: `p${++seq}`, ...d });
		return { sections, message, draft: r?.entries?.[0]?.data as ProtocolEntryData | undefined };
	};
	return {
		pi,
		ctx,
		fire,
		branch,
		bus,
		models,
		tools,
		commands,
		notes,
		requests,
		/** queued model answers; tests can push more after setup */
		answers: modelAnswers,
		widgets,
		turn,
		addUser,
		addAssistant,
		settle,
		activeTools: () => activeTools,
		/** the prompt as the model currently has it, byte for byte */
		promptText: () => Object.values(sectionsOfModel()).join("\n\n"),
		switchNotes: () =>
			branch.filter((e) => e.type === "custom_message" && e.customType === "protokoll-switch").map((e) => e.content),
		/** the sections the model has, as Pi would copy them onto a compaction entry */
		modelSections: () => sectionsOfModel(),
		/** the protocol stored last, ignoring the system messages and notes Pi appends around it */
		lastProtocol: () =>
			[...branch].reverse().find((e) => e.type === "custom" && e.customType === "protokoll")?.data as
				| ProtocolEntryData
				| undefined,
		/** the stored protocol of turn n (the last one written for it) */
		protocolOf: (n: number) =>
			[...branch]
				.reverse()
				.find(
					(e) => e.type === "custom" && e.customType === "protokoll" && (e.data as ProtocolEntryData).turn === n,
				)?.data as ProtocolEntryData | undefined,
	};
}

/** The state after a compaction: the entry is in the branch and Pi has announced it. */
async function afterCompaction(hh: ReturnType<typeof harness>) {
	hh.branch.push({ id: "cmp-tools", type: "compaction", summary: "s", firstKeptEntryId: "none" } as never);
	await hh.fire("session_compact", { compactionEntry: { summary: "s", tokensBefore: 1 }, fromExtension: true });
}

describe("protokoll extension", () => {
	let h: ReturnType<typeof harness>;
	beforeEach(async () => {
		h = harness();
		await h.fire("session_start", { reason: "startup" });
	});

	it("adds the prompt section, and declares the lookup tools only once a compaction exists", async () => {
		const { sections } = await h.turn("hi", "Hello.\n<protocol>\nresult: greeted\n</protocol>");
		expect(sections.session_protocol).toContain("<protocol>");
		expect(sections.session_context).toContain("information about how full your context is");
		expect(sections.session_context).toContain("look it up instead of guessing");
		// nothing to look up while every turn is still in the context
		for (const name of ["protocol_turn", "protocol_read", "protocol_search"])
			expect(h.activeTools()).not.toContain(name);
		await afterCompaction(h);
		for (const name of ["protocol_turn", "protocol_read", "protocol_search"]) expect(h.activeTools()).toContain(name);
	});

	it("declares the lookup tools right away in a session that already holds a compaction", async () => {
		h = harness();
		h.branch.push({ id: "old-cmp", type: "compaction", summary: "s", firstKeptEntryId: "none" } as never);
		await h.fire("session_start", { reason: "startup" });
		expect(h.activeTools()).toContain("protocol_turn");
	});

	it("tells a model that probes a missing turn to stop", async () => {
		await h.turn("hi", "Hello.\n<protocol>\nresult: greeted\n</protocol>");
		await expect(
			h.tools.get("protocol_turn").execute("id", { turn: 2 }, undefined, undefined, h.ctx),
		).rejects.toThrow(/only 1 turn so far.*do not try further numbers/s);
	});

	it("strips the block and stores it", async () => {
		const { message, draft } = await h.turn(
			"build it",
			"Built.\n\n<protocol>\nresult: built\nopen: tests\n</protocol>",
		);
		expect(message.content[0].text).toBe("Built.");
		expect(draft?.source).toBe("inline");
		expect(draft?.fields?.result).toEqual(["built"]);
		expect(draft?.turn).toBe(1);
	});

	it("asks once with the unchanged context when the block is missing", async () => {
		h = harness(["<protocol>\nresult: answered later\n</protocol>"]);
		await h.fire("session_start", { reason: "startup" });
		const { draft } = await h.turn("q", "An answer without block.");
		expect(draft?.source).toBe("followup");
		expect(draft?.fields?.result).toEqual(["answered later"]);
		const req = h.requests[0];
		expect(req.context.messages[0]).toEqual({ role: "system", content: "S" }); // prefix unchanged
		expect(req.context.messages.at(-1).role).toBe("user");
		// same thinking level as the chat and no payload change: the prompt prefix must stay identical
		expect(req.options.reasoning).toBe("medium");
		expect(req.options.onPayload).toBeUndefined();
	});

	it("takes a bare follow-up reply that starts with a key, in any spelling", async () => {
		h = harness(["result| answered later\nopen| none"]);
		await h.fire("session_start", { reason: "startup" });
		const { draft } = await h.turn("q", "An answer without block.");
		expect(draft?.source).toBe("followup");
		expect(draft?.fields?.result).toEqual(["answered later"]);
	});

	it("does not read a follow-up reply that opens with prose as a protocol", async () => {
		h = harness([
			"Sure, here it is.\nresult: answered later",
			"<protocol>\nresult: from the transcript\n</protocol>",
		]);
		await h.fire("session_start", { reason: "startup" });
		const { draft } = await h.turn("q", "An answer without block.");
		expect(draft?.source).toBe("backfill");
		expect(draft?.fields?.result).toEqual(["from the transcript"]);
	});

	it("records a missing protocol when the follow-up fails too", async () => {
		h = harness(["no idea"]);
		await h.fire("session_start", { reason: "startup" });
		const { draft } = await h.turn("q", "answer");
		expect(draft?.source).toBe("missing");
		expect(h.notes.some((n) => n.includes("has no protocol"))).toBe(true);
	});

	it("writes the block from the transcript when the follow-up is ignored", async () => {
		h = harness(["I will continue with the task now", "<protocol>\nresult: fog added\n</protocol>"]);
		await h.fire("session_start", { reason: "startup" });
		const { draft } = await h.turn("please add fog", "answer");
		expect(draft?.source).toBe("backfill");
		expect(draft?.fields?.result).toEqual(["fog added"]);
		const transcriptPrompt = h.requests[1].context.messages[0].content as string;
		expect(transcriptPrompt).toContain("<transcript>");
		expect(transcriptPrompt).toContain("please add fog");
	});

	it("does nothing after /protokoll aus and leaves the prompt untouched", async () => {
		await h.turn("first", "A\n<protocol>result: first</protocol>");
		const promptBefore = h.promptText();
		const sectionBefore = h.modelSections().session_protocol;
		await h.commands.get("protokoll").handler("aus", h.ctx);
		const { sections, message, draft } = await h.turn("q", "A\n<protocol>result: x</protocol>");
		expect(sections.session_protocol).toBe(sectionBefore); // same text, so Pi sends no patch
		expect(h.promptText()).toBe(promptBefore); // the prefix stays byte for byte
		expect(message.content[0].text).toContain("<protocol>");
		expect(draft).toBeUndefined();
		expect(h.switchNotes()).toEqual([expect.stringContaining("[pi-protokoll disabled]")]);
	});

	it("builds the compaction summary from protocols and keeps the latest turns", async () => {
		for (let i = 1; i <= 6; i++)
			await h.turn(`question ${i}`, `answer ${i}\n<protocol>\nresult: r${i}\nrule: rule ${i}\n</protocol>`);
		const branch = h.branch;
		const r = await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: branch[branch.length - 3].id,
				isSplitTurn: false,
				tokensBefore: 9000,
				settings: { enabled: true, reserveTokens: 1000, keepRecentTokens: 2000 },
				messagesToSummarize: [],
				turnPrefixMessages: [],
				fileOps: {},
			},
			branchEntries: branch,
			reason: "threshold",
			willRetry: false,
			signal: new AbortController().signal,
		});
		const c = r?.compaction;
		expect(c).toBeDefined();
		expect(c.details).toMatchObject({ protokoll: true, condensedTurns: 3, keptTurns: 3 });
		expect(c.summary).toContain("User: question 1");
		expect(c.summary).toContain("Result: r3");
		expect(c.summary).not.toContain("question 4");
		const firstKept = branch.find((e) => e.id === c.firstKeptEntryId);
		expect(firstKept?.message?.content).toBe("question 4");
	});

	it("drops a review that invents items", async () => {
		h = harness(["RULES:\n- deploy on friday\nOPEN:\n- none\nNOTES:\n- none"]);
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 4; i++)
			await h.turn(`q${i}`, `a${i}\n<protocol>\nresult: r${i}\nrule: keep tuples\n</protocol>`);
		const r = await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: h.branch.at(-3)!.id,
				isSplitTurn: false,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: h.branch,
			signal: new AbortController().signal,
		});
		expect(r.compaction.summary).toContain("- keep tuples");
		expect(r.compaction.summary).not.toContain("friday");
	});

	it("returns the original turn through the tool", async () => {
		await h.turn("first question", "first answer\n<protocol>result: x</protocol>");
		await h.turn("second", "second answer\n<protocol>result: y</protocol>");
		const res = await h.tools.get("protocol_turn").execute("id", { turn: 1 }, undefined, undefined, h.ctx);
		expect(res.content[0].text).toContain("first question");
		expect(res.content[0].text).toContain("first answer");
		await expect(
			h.tools.get("protocol_turn").execute("id", { turn: 9 }, undefined, undefined, h.ctx),
		).rejects.toThrow(/does not exist/);
	});

	it("pins a turn", async () => {
		await h.turn("pin me", "ok\n<protocol>result: x</protocol>");
		await h.commands.get("protokoll").handler("anheften 1", h.ctx);
		expect(h.branch.at(-1)?.customType).toBe("protokoll-pin");
	});

	const compact = (hh: ReturnType<typeof harness>, keepLast = 3) => {
		const turnsStart = hh.branch.filter((e) => e.message?.role === "user").at(-keepLast);
		return hh.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: turnsStart!.id,
				isSplitTurn: false,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: hh.branch,
			signal: new AbortController().signal,
		});
	};
	const tiered = { detailMaxTokens: 200, statusMaxTokens: 1500, consolidate: false };

	it("topic focus: recent topics in full, the rest as one line, protocol_state and autoload", async () => {
		const state1 = [
			"Goal: demo.",
			"### Terrain shader",
			"- exp2 fog chosen [T3].",
			"### Leaf palette",
			"- DEMO_LEAFPAL with 8 colours [T14].",
			"### Impostor atlas",
			"- 16 views per tree [T22].",
		].join("\n");
		const state2 = `${state1}\n- mip bias rolled back [T27].`;
		h = harness([state1, state2], { ...tiered, topicFocus: true, topicAutoload: true });
		await h.fire("session_start", { reason: "startup" });
		const topicOf = (i: number) => (i <= 10 ? "terrain shader" : i <= 20 ? "leaf palette" : "impostor atlas");
		const tagsOf = (i: number) => (i <= 10 ? "Nebel, fog" : i <= 20 ? "Blätter, Blattfarben" : "Impostor, atlas");
		const answer = (i: number) =>
			`a${i}\n<protocol>\nresult: r${i}\ntopic: ${topicOf(i)}\ntags: ${tagsOf(i)}\n</protocol>`;
		for (let i = 1; i <= 30; i++) await h.turn(`q${i}`, answer(i));
		const first = (await compact(h)).compaction;
		expect(h.requests[0].context.messages[0].content).toContain("### <topic name>");
		h.branch.push({
			id: "cmpT1",
			type: "compaction",
			summary: first.summary,
			firstKeptEntryId: first.firstKeptEntryId,
			details: first.details,
		});
		for (let i = 31; i <= 34; i++) await h.turn(`q${i}`, answer(30));
		await h.fire("session_compact", {});
		const second = (await compact(h)).compaction;
		// only the impostor section was just written; leaf palette is among the two newest
		expect(second.details.status.cold).toEqual(["Terrain shader"]);
		expect(second.details.status.narrative).toBe(state2);
		expect(second.summary).toContain("- Terrain shader: exp2 fog chosen [T3].");
		expect(second.summary).not.toContain("### Terrain shader");
		expect(second.summary).toContain("### Impostor atlas");
		h.branch.push({
			id: "cmpT2",
			type: "compaction",
			summary: second.summary,
			firstKeptEntryId: second.firstKeptEntryId,
			details: second.details,
		});
		await h.fire("session_compact", {});

		// the tool returns the full section
		await h.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		expect(h.activeTools()).toContain("protocol_state");
		const r = await h.tools
			.get("protocol_state")
			.execute("id", { topic: "terrain shader" }, undefined, undefined, h.ctx);
		expect(r.content[0].text).toBe("### Terrain shader\n- exp2 fog chosen [T3].");

		// a message about the cold topic loads it once; a reply about a hot topic loads nothing
		h.addUser("der Nebel im terrain shader ist zu dicht");
		await h.fire("before_agent_start", {
			messageType: "user",
			prompt: "der Nebel im terrain shader ist zu dicht",
			systemPromptOptions: { sections: {} },
		});
		const loaded = h.branch.filter((e) => e.customType === "protokoll-topics");
		expect(loaded).toHaveLength(1);
		expect(loaded[0].details).toMatchObject({ topics: ["Terrain shader"] });
		expect(loaded[0].content).toContain("- exp2 fog chosen [T3].");
		h.addUser("terrain shader again");
		await h.fire("before_agent_start", {
			messageType: "user",
			prompt: "terrain shader again",
			systemPromptOptions: { sections: {} },
		});
		h.addUser("impostor atlas please");
		await h.fire("before_agent_start", {
			messageType: "user",
			prompt: "impostor atlas please",
			systemPromptOptions: { sections: {} },
		});
		expect(h.branch.filter((e) => e.customType === "protokoll-topics")).toHaveLength(1);
	});

	it("lookup hints: turns no longer in the context, once per compaction, with a note on later turns", async () => {
		h = harness(["STATE [T1]."], { ...tiered, lookupHints: true });
		await h.fire("session_start", { reason: "startup" });
		const fog = "\ntags: fog, Nebel, exp2";
		for (let i = 1; i <= 30; i++) {
			const about = i === 2 || i === 5 || i === 28;
			await h.turn(
				about ? `Nebel exponentiell machen ${i}` : `q${i}`,
				`a${i}\n<protocol>\nresult: r${i}${about ? fog : `\ntags: t${i}a, t${i}b`}\n</protocol>`,
			);
		}
		const c = (await compact(h)).compaction;
		h.branch.push({
			id: "cmpH",
			type: "compaction",
			summary: c.summary,
			firstKeptEntryId: c.firstKeptEntryId,
			details: c.details,
		});
		await h.fire("session_compact", {});
		const ask = async (prompt: string) => {
			h.addUser(prompt);
			await h.fire("before_agent_start", { messageType: "user", prompt, systemPromptOptions: { sections: {} } });
		};
		await ask("der Nebel soll exponentiell bleiben");
		const hints = h.branch.filter((e) => e.customType === "protokoll-hints");
		expect(hints).toHaveLength(1);
		// turn 28 is kept verbatim and the newest condensed turns stand in the detail tier: only 2 and 5 are suggested
		expect(c.details.condensedTurns - c.details.detailTurns).toBeGreaterThanOrEqual(5);
		expect((hints[0] as any).details.turns).toEqual([5, 2]);
		expect(hints[0].content).toContain("[T2] r2 (later on the same subject: T5, T28)");
		await ask("Nebel exponentiell, noch einmal");
		expect(h.branch.filter((e) => e.customType === "protokoll-hints")).toHaveLength(1);
		// a turn the model called unhelpful is not suggested again for a similar message, but for another
		await h.turn(
			"Nebel flackert exponentiell am Rand",
			"ok\n<protocol>\nresult: checked\nunhelpful: T2\n</protocol>",
		);
		h.branch.push({
			id: "cmpH2",
			type: "compaction",
			summary: c.summary,
			firstKeptEntryId: c.firstKeptEntryId,
			details: c.details,
		});
		await ask("Nebel flackert exponentiell am Rand wieder");
		const after = h.branch.filter((e) => e.customType === "protokoll-hints").at(-1) as any;
		expect(after.details.turns).toEqual([5]);
		expect(after.content).toContain("unhelpful:");
		// protocol_read carries the same note
		const r = await h.tools.get("protocol_read").execute("id", { turns: "2" }, undefined, undefined, h.ctx);
		expect(r.content[0].text).toContain("Later turns on the same subject: T5, T28");
	});

	it("consolidateEvery: the review runs on every n-th compaction only", async () => {
		h = harness(["STATE [T1].", "STATE [T1].", "STATE [T1]."], { ...tiered, consolidate: true, consolidateEvery: 2 });
		await h.fire("session_start", { reason: "startup" });
		const review = () =>
			h.requests.filter((r) =>
				String(r.context.messages[0].content).startsWith("You maintain the protocol of a long working session."),
			).length;
		for (let i = 1; i <= 30; i++)
			await h.turn(`q${i}`, `a${i}\n<protocol>\nresult: r${i}\nrule: keep rule ${i}\n</protocol>`);
		const first = (await compact(h)).compaction;
		// first compaction of this extension: 1 % 2 ≠ 0, no review
		expect(review()).toBe(0);
		h.branch.push({
			id: "cmpR1",
			type: "compaction",
			summary: first.summary,
			firstKeptEntryId: first.firstKeptEntryId,
			details: first.details,
		});
		for (let i = 31; i <= 34; i++) await h.turn(`q${i}`, `a${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		await compact(h);
		// the second one reviews
		expect(review()).toBe(1);
	});

	it("topic focus off: no topic line, no sections, no protocol_state", async () => {
		h = harness(["STATE A [T2]."], tiered);
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 30; i++) await h.turn(`q${i}`, `a${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		const c = (await compact(h)).compaction;
		expect(c.details.status.cold).toBeUndefined();
		expect(h.requests[0].context.messages[0].content).not.toContain("### <topic name>");
		h.branch.push({
			id: "cmpN",
			type: "compaction",
			summary: c.summary,
			firstKeptEntryId: c.firstKeptEntryId,
			details: c.details,
		});
		await h.fire("session_compact", {});
		await h.fire("before_agent_start", { messageType: "user", prompt: "x", systemPromptOptions: { sections: {} } });
		expect(h.activeTools()).not.toContain("protocol_state");
		expect(h.activeTools()).toContain("protocol_read");
	});

	it("folds older turns into the state of work and stores it", async () => {
		h = harness(["STATE A: terrain exists [T2]."], tiered);
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 30; i++)
			await h.turn(`question ${i}`, `answer ${i}\n<protocol>\nresult: r${i}\nfiles: f${i}.c\n</protocol>`);
		const r = await compact(h);
		const c = r.compaction;
		expect(c.details).toMatchObject({ protokoll: true, version: 3 });
		expect(c.details.status.narrative).toBe("STATE A: terrain exists [T2].");
		expect(c.details.status.folded.startsWith("1-")).toBe(true);
		expect(c.summary).toContain("STATE A");
		expect(c.summary).toContain("## Recent turns in detail");
		expect(c.summary).toContain("f27.c [T27]");
		expect(h.requests[0].context.messages[0].content).toContain("[T1] User: question 1");
		expect(tok(c.summary)).toBeLessThanOrEqual(400 + 200 + 1500);
	});

	it("fold target: one shortening pass at most, the measured overshoot tightens the next target", async () => {
		const long = Array.from({ length: 3000 }, (_, i) => `word${i}`).join(" ");
		h = harness([long, "SHORT STATE A", "STATE B"], tiered);
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 30; i++)
			await h.turn(`question ${i}`, `answer ${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		const first = (await compact(h)).compaction;
		const words = (n: number) =>
			Number(/Write at most (\d+) words/.exec(String(h.requests[n].context.messages[0].content))?.[1]);
		// fold, then exactly one shortening pass
		expect(String(h.requests[1].context.messages[0].content)).toContain("must be shortened");
		expect(first.details.status.narrative).toBe("SHORT STATE A");
		expect(first.details.status.overshoot).toBeGreaterThan(1.5);
		h.branch.push({
			id: "cmpO",
			type: "compaction",
			summary: first.summary,
			firstKeptEntryId: first.firstKeptEntryId,
			details: first.details,
		});
		for (let i = 31; i <= 45; i++)
			await h.turn(`question ${i}`, `answer ${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		await compact(h);
		const firstWords = words(0);
		const secondWords = words(2);
		expect(secondWords).toBeLessThan(firstWords);
		expect(h.requests).toHaveLength(3);
	});

	it("reuses the stored state and folds only new turns next time", async () => {
		h = harness(["STATE A", "STATE B"], tiered);
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 30; i++)
			await h.turn(`question ${i}`, `answer ${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		const first = (await compact(h)).compaction;
		const firstKept = h.branch.findIndex((e) => e.id === first.firstKeptEntryId);
		h.branch.push({
			id: "cmp1",
			type: "compaction",
			summary: first.summary,
			firstKeptEntryId: first.firstKeptEntryId,
			details: first.details,
		});
		expect(firstKept).toBeGreaterThan(0);
		for (let i = 31; i <= 45; i++)
			await h.turn(`question ${i}`, `answer ${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		const second = (await compact(h)).compaction;
		const prompt = h.requests[1].context.messages[0].content as string;
		expect(prompt).toContain("<current_state>\nSTATE A");
		expect(prompt).not.toContain("[T1] User");
		expect(second.details.status.narrative).toBe("STATE B");
		expect(second.summary).toContain("STATE B");
	});

	it("keeps unfolded turns as single lines when the model gives nothing back", async () => {
		h = harness([], tiered);
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 30; i++)
			await h.turn(`question ${i}`, `answer ${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		const c = (await compact(h)).compaction;
		expect(c.details.status.folded).toBe("");
		expect(c.summary).toContain("## Index of older turns");
		expect(c.summary).toContain("[T1] r1");
		expect(h.notes.some((n) => n.includes("not folded yet"))).toBe(true);
	});

	it("makes no fold request and writes no state of work when it is switched off", async () => {
		h = harness(["SHOULD NOT BE ASKED"], { ...tiered, stateOfWork: false });
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 30; i++)
			await h.turn(`question ${i}`, `answer ${i}\n<protocol>\nresult: r${i}\nindex: line ${i}\n</protocol>`);
		const c = (await compact(h)).compaction;
		expect(h.requests.length).toBe(0);
		expect(c.summary).not.toContain("State of work");
		expect(c.summary).toContain("## Index of older turns");
		expect(c.summary).toContain("[T1] line 1");
		expect(c.summary).toContain("## Recent turns in detail");
		expect(c.details.status.narrative).toBe("");
		expect(h.notes.some((n) => n.includes("not folded yet"))).toBe(false);
	});

	it("finds earlier turns with protocol_search", async () => {
		await h.turn("please add shadow mapping", "done\n<protocol>\nresult: shadow mapping added\n</protocol>");
		await h.turn("now fog", "done\n<protocol>\nresult: fog added\n</protocol>");
		const res = await h.tools.get("protocol_search").execute("id", { query: "shadow" }, undefined, undefined, h.ctx);
		expect(res.content[0].text).toContain("Turn 1");
		expect(res.content[0].text).not.toContain("Turn 2");
		await afterCompaction(h);
		await h.commands.get("protokoll").handler("aus", h.ctx);
		expect(h.activeTools()).toContain("protocol_search");
		const off = await h.tools.get("protocol_search").execute("id", { query: "shadow" }, undefined, undefined, h.ctx);
		expect(off.content[0].text).toBe("pi-protokoll is disabled");
		await h.commands.get("protokoll").handler("an", h.ctx);
		const on = await h.tools.get("protocol_search").execute("id", { query: "shadow" }, undefined, undefined, h.ctx);
		expect(on.content[0].text).toContain("Turn 1");
	});

	// ------------------------------------------------------------------ switching on and off

	/**
	 * Compaction as Pi stores it: the entry cuts the branch and carries the system message of the
	 * branch over, so the prompt (the section included) outlives it while notes can be cut away.
	 */
	const addCompaction = (hh: ReturnType<typeof harness>, keepFrom?: string) => {
		const cut = keepFrom ?? hh.branch.find((e) => e.message?.role === "user")!.id;
		hh.branch.push({
			id: `cmp${hh.branch.length}`,
			type: "compaction",
			summary: "summary of the older turns",
			firstKeptEntryId: cut,
			tokensBefore: 9000,
			systemMessage: { role: "system", content: "", sections: hh.modelSections() } as never,
		} as never);
	};

	it("withdraws the rules with one note per change, not per command", async () => {
		await h.turn("first", "A\n<protocol>result: first</protocol>");
		const cmd = h.commands.get("protokoll");
		await cmd.handler("off", h.ctx);
		await cmd.handler("off", h.ctx);
		await h.turn("second", "B");
		await cmd.handler("on", h.ctx);
		await cmd.handler("on", h.ctx);
		await cmd.handler("off", h.ctx);
		expect(h.switchNotes()).toEqual([
			expect.stringContaining("[pi-protokoll disabled]"),
			expect.stringContaining("[pi-protokoll enabled]"),
			expect.stringContaining("[pi-protokoll disabled]"),
		]);
	});

	it("keeps the section out of the prompt when the session ran without it and brings the rules as a message", async () => {
		h = harness([], { enabled: false });
		await h.fire("session_start", { reason: "startup" });
		const first = await h.turn("without protokoll", "A\n<protocol>result: ignored</protocol>");
		expect(first.sections.session_protocol).toBeUndefined();
		expect(first.draft).toBeUndefined();
		const promptBefore = h.promptText();

		await h.commands.get("protokoll").handler("on", h.ctx);
		expect(h.switchNotes()).toEqual([expect.stringContaining("[pi-protokoll enabled] The following protocol rules")]);
		expect(String(h.switchNotes()[0])).toContain("tags: 3-6 search terms");

		const second = await h.turn("now with protokoll", "B\n<protocol>result: stored</protocol>");
		expect(second.sections.session_protocol).toBeUndefined(); // the prefix is untouched …
		expect(h.promptText()).toBe(promptBefore); // … byte for byte
		expect(second.draft?.fields?.result).toEqual(["stored"]); // … and the rules in the message are enough
		expect(h.switchNotes().length).toBe(1); // no second note in the next runs
	});

	it("adds the session note once to a session the extension already worked in (update), but not to one switched on mid-way", async () => {
		// a session with protocols whose prompt has no note yet, as after updating from 0.9.14
		await h.turn("first", "A\n<protocol>result: first</protocol>");
		for (const e of h.branch) {
			const m = e.message as { role?: string; sections?: Record<string, unknown> } | undefined;
			if (m?.role === "system" && m.sections) delete m.sections.session_context;
		}
		const { sections } = await h.turn("second", "B\n<protocol>result: second</protocol>");
		expect(sections.session_context).toContain("Session context");
	});

	describe("afterwards-only mode (inline: false)", () => {
		const block = (result: string) => `<protocol>\nresult: ${result}\n</protocol>`;

		it("adds nothing about the protocol to the prompt and asks for the block after every answer", async () => {
			h = harness([block("first"), block("second")], { inline: false });
			await h.fire("session_start", { reason: "startup" });
			const first = await h.turn("hi", "Hello."); // the model never saw the format, so no block
			expect(first.sections.session_protocol).toBeUndefined();
			expect(h.promptText()).not.toContain("<protocol>"); // no format …
			expect(first.sections.session_context).toContain("Session context"); // … but how the session works
			expect(first.draft?.source).toBe("followup");
			expect(first.draft?.fields?.result).toEqual(["first"]);

			const second = await h.turn("again", "Done.");
			expect(second.draft?.fields?.result).toEqual(["second"]);
			expect(h.requests.length).toBe(2); // one extra request per turn, nothing more
		});

		it("sends the format in the request, behind the unchanged context", async () => {
			h = harness([block("x")], { inline: false });
			await h.fire("session_start", { reason: "startup" });
			await h.turn("q", "An answer.");
			const messages = h.requests[0].context.messages;
			expect(messages[0]).toEqual({ role: "system", content: "S" }); // prefix as the chat had it
			const last = messages.at(-1);
			expect(last.role).toBe("user");
			expect(last.content).toContain("tags: 3-6 search terms");
			expect(last.content).not.toMatch(/system prompt/i);
		});

		it("asks even when followUp is switched off, since this is the only way to get a block", async () => {
			h = harness([block("forced")], { inline: false, followUp: false });
			await h.fire("session_start", { reason: "startup" });
			const { draft } = await h.turn("q", "A");
			expect(draft?.fields?.result).toEqual(["forced"]);
		});

		it("switches on and off without notes, since there is nothing in the prompt to withdraw", async () => {
			h = harness([block("a")], { inline: false });
			await h.fire("session_start", { reason: "startup" });
			await h.turn("q", "A");
			await h.commands.get("protokoll").handler("off", h.ctx);
			await h.commands.get("protokoll").handler("on", h.ctx);
			expect(h.switchNotes()).toEqual([]);
			expect(h.notes.some((n) => n.includes("the prompt stays untouched"))).toBe(true);
		});
	});

	it("takes section and tools out with off --strip and puts both back with on", async () => {
		await h.turn("first", "A\n<protocol>result: first</protocol>");
		await afterCompaction(h);
		expect(h.activeTools()).toContain("protocol_turn");
		await h.commands.get("protokoll").handler("off --strip", h.ctx);
		expect(h.activeTools()).not.toContain("protocol_turn");
		expect(h.switchNotes()).toEqual([]); // the rules are gone, so nothing to withdraw
		const { sections, draft } = await h.turn("second", "B\n<protocol>result: x</protocol>");
		expect(sections.session_protocol).toBeUndefined();
		expect(draft).toBeUndefined();
		expect(h.notes.some((n) => n.includes("reads the whole context again"))).toBe(true);

		await h.commands.get("protokoll").handler("on", h.ctx);
		expect(h.activeTools()).toContain("protocol_turn");
		const back = await h.turn("third", "C\n<protocol>result: back</protocol>");
		expect(back.sections.session_protocol).toContain("<protocol>");
		expect(back.draft?.fields?.result).toEqual(["back"]); // the section is back, no note needed
		expect(h.switchNotes()).toEqual([]);
	});

	it("keeps prompt and withdrawal through a compaction while off", async () => {
		await h.turn("first", "A\n<protocol>result: first</protocol>");
		await h.commands.get("protokoll").handler("off", h.ctx);
		const promptBefore = h.promptText();
		const sectionBefore = h.modelSections().session_protocol;
		const note = h.branch.find((e) => e.type === "custom_message")!;
		addCompaction(h);
		h.addUser("after the compaction");
		const r = await h.settle({ role: "assistant", content: [{ type: "text", text: "B" }], stopReason: "stop" });
		expect(r?.entries ?? []).toEqual([]); // the note still describes the state, so it stays
		const offRun = await h.turn("next", "C");
		expect(offRun.sections.session_protocol).toBe(sectionBefore); // the carried prompt stays byte for byte
		expect(h.promptText()).toBe(promptBefore);
		expect(h.branch.filter((e) => e.type === "context_edit").length).toBe(0);
		expect(note).toBeTruthy();
	});

	it("takes the section out of the prompt when its withdrawal was compacted away", async () => {
		await h.turn("first", "A\n<protocol>result: first</protocol>");
		await h.commands.get("protokoll").handler("off", h.ctx);
		const note = h.branch.find((e) => e.type === "custom_message")!;
		h.addUser("after the note");
		addCompaction(h, h.branch[h.branch.indexOf(note) + 1]!.id); // the cut drops the note out of the context
		const gone = await h.turn("next", "B");
		expect(gone.sections.session_protocol).toBeUndefined(); // the rules leave the prompt instead
	});

	it("puts the section back into the rebuilt prompt after a compaction when switching on", async () => {
		h = harness([], { enabled: false });
		await h.fire("session_start", { reason: "startup" });
		await h.turn("without protokoll", "A");
		await h.commands.get("protokoll").handler("on", h.ctx);
		addCompaction(h);
		const r = await h.settle({ role: "assistant", content: [{ type: "text", text: "B" }], stopReason: "stop" });
		expect(r?.entries.filter((e: any) => e.type === "context_edit")).toEqual([]); // the enabling note still fits
		const back = await h.turn("rebuilt", "C\n<protocol>result: stored</protocol>");
		expect(back.sections.session_protocol).toBeUndefined(); // the prefix still never had it
		expect(back.draft?.fields?.result).toEqual(["stored"]);
		expect(h.switchNotes().length).toBe(1); // and the note was not repeated
	});

	it("writes the rules note again when a compaction cut it away", async () => {
		h = harness([], { enabled: false });
		await h.fire("session_start", { reason: "startup" });
		await h.turn("without protokoll", "A");
		await h.commands.get("protokoll").handler("on", h.ctx);
		const note = h.branch.find((e) => e.type === "custom_message")!;
		h.addUser("after the note");
		addCompaction(h, h.branch[h.branch.indexOf(note) + 1]!.id); // the note falls out of the context
		await h.turn("next", "B\n<protocol>result: stored</protocol>");
		expect(h.switchNotes().length).toBe(2); // one new note with the rules, the old one is gone from the context
		expect(String(h.switchNotes().at(-1))).toContain("The following protocol rules apply");
		// what the model is sent: the rules are still in its context …
		const visible = JSON.stringify(h.ctx.sessionManager.buildSessionProjection().messages);
		expect(visible).toContain("The following protocol rules apply");
		expect(visible).not.toContain(note.content as string); // … and only the new note, not both
		// … the prefix still never carried the section, and the protocol keeps being written
		expect(h.promptText()).toBe("");
		expect(h.lastProtocol()?.fields?.result).toEqual(["stored"]);
	});

	// ------------------------------------------------------------------ v3

	/** A turn that stopped early: tool work, then an aborted answer, no settle and no protocol. */
	const interrupted = (hh: ReturnType<typeof harness>, text: string) => {
		hh.addUser(text);
		hh.branch.push({
			id: `x${hh.branch.length}`,
			type: "message",
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "t", name: "edit", arguments: { path: `${hh.ctx.cwd}/src/scene.h` } }],
			},
		});
		hh.branch.push({
			id: `y${hh.branch.length}`,
			type: "message",
			message: { role: "toolResult", toolName: "edit", content: [{ type: "text", text: "ok" }] },
		});
		hh.branch.push({
			id: `z${hh.branch.length}`,
			type: "message",
			message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "Now the sha" }] },
		});
	};

	it("starts the next prompt without waiting for an interrupted turn's protocol (default: at compaction)", async () => {
		h = harness(["<protocol>\nresult: next\n</protocol>"]);
		await h.fire("session_start", { reason: "startup" });
		await h.turn("plan it", "planned\n<protocol>result: plan</protocol>");
		interrupted(h, "do it");
		await h.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		expect(h.requests.length).toBe(0);
		await h.turn("go on", "done\n<protocol>result: next</protocol>");
		expect(h.requests.length).toBe(0); // still nothing: compaction writes it
	});

	describe('interruptedProtocol: "next-turn"', () => {
		beforeEach(async () => {
			h = harness(["<protocol>\nresult: caps raised, scene.h edited\nopen: shader blend\n</protocol>"], {
				interruptedProtocol: "next-turn",
			});
			await h.fire("session_start", { reason: "startup" });
			await h.turn("plan it", "planned\n<protocol>result: plan</protocol>");
			interrupted(h, "do it");
		});

		it("writes it at the end of the next turn, with the context cut after the interrupted turn", async () => {
			h.ctx.hasUI = true;
			await h.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
			expect(h.requests.length).toBe(0); // the next prompt does not wait
			const t = await h.turn("go on", "continued\n<protocol>result: continued</protocol>");
			expect(h.requests.length).toBe(1);
			const sent = JSON.stringify(h.requests[0].context.messages);
			expect(sent).toContain("do it");
			expect(sent).not.toContain("go on"); // nothing later than the interrupted turn
			expect(h.requests[0].context.messages.at(-1).content).toContain("interrupted");
			void t;
			const entry = h.protocolOf(2);
			expect(entry?.source).toBe("backfill");
			expect(entry?.fields?.result).toEqual(["caps raised, scene.h edited"]);
		});

		it("marks a failed attempt missing and leaves it to compaction", async () => {
			h = harness(["sorry, no block"], { interruptedProtocol: "next-turn" });
			await h.fire("session_start", { reason: "startup" });
			interrupted(h, "do it");
			await h.turn("go on", "continued\n<protocol>result: continued</protocol>");
			expect(h.protocolOf(1)?.source).toBe("missing");
			const before = h.requests.length;
			await h.turn("more", "more\n<protocol>result: more</protocol>");
			expect(h.requests.length).toBe(before); // not asked again
		});
	});

	it("leaves a finished turn alone when the session continues", async () => {
		await h.turn("q", "a\n<protocol>result: x</protocol>");
		await h.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		expect(h.requests.length).toBe(0);
	});

	it("backfills missing protocols during compaction and shows the progress", async () => {
		h = harness(["<protocol>\nresult: turn two from transcript\n</protocol>"], {
			consolidate: false,
			keepRecentTurns: 1,
		});
		await h.fire("session_start", { reason: "startup" });
		h.ctx.hasUI = true;
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		interrupted(h, "q2");
		await h.turn("q3", "a3\n<protocol>result: r3</protocol>");
		interrupted(h, "q4");
		const r = await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: h.branch.filter((e) => e.message?.role === "user").at(-1)!.id,
				isSplitTurn: false,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: [...h.branch],
			reason: "threshold",
			signal: new AbortController().signal,
		});
		// kept: turn 4 (the last); condensed 1-3; turn 2 lacked a protocol
		const c = r.compaction;
		expect(c).toBeDefined();
		// the chat context cut after turn 2: the model sees what it saw then, nothing later
		const sent = JSON.stringify(h.requests[0].context.messages);
		expect(sent).toContain("q2");
		expect(sent).not.toContain("q3");
		expect(h.requests[0].context.messages.at(-1).content).toContain("interrupted");
		expect(c.summary).toContain("Result: turn two from transcript");
		expect(h.requests.length).toBe(1); // turn 4 is kept in full, it gets its protocol at a later compaction
		expect(c.summary).toContain("src/scene.h");
		expect(h.branch.filter((e) => (e.data as ProtocolEntryData)?.source === "backfill").length).toBe(1);
		expect(h.notes.some((n) => n.includes("1 protocols written afterwards"))).toBe(true);
		const shown = h.widgets.flatMap((w) => w ?? []);
		expect(shown.some((l) => l.startsWith("protokoll compaction"))).toBe(true);
		expect(shown.some((l) => l.includes("✓ turn 2: write missing protocol"))).toBe(true);
		expect(h.widgets.at(-1)).toBeUndefined();
	});

	it("falls back to the transcript, thinking off, when the request with the cut context fails", async () => {
		h = harness(["", "<protocol>\nresult: from transcript\n</protocol>"], { consolidate: false, keepRecentTurns: 1 });
		await h.fire("session_start", { reason: "startup" });
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		interrupted(h, "q2");
		await h.turn("q3", "a3\n<protocol>result: r3</protocol>");
		const r = await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: h.branch.filter((e) => e.message?.role === "user").at(-1)!.id,
				isSplitTurn: false,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: [...h.branch],
			reason: "threshold",
			signal: new AbortController().signal,
		});
		expect(h.requests[1].context.messages[0].content).toContain("transcript of turn 2");
		const body = h.requests[1].options.onPayload({ m: 1 }, { api: "openai-completions" });
		expect(body).toMatchObject({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
		expect(r.compaction.summary).toContain("Result: from transcript");
	});

	it("stores what the compaction did and how long each step took", async () => {
		h = harness(["<protocol>\nresult: turn two from transcript\n</protocol>"], {
			consolidate: false,
			keepRecentTurns: 1,
		});
		await h.fire("session_start", { reason: "startup" });
		h.ctx.hasUI = true;
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		interrupted(h, "q2");
		await h.turn("q3", "a3\n<protocol>result: r3</protocol>");
		const r = await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: h.branch.filter((e) => e.message?.role === "user").at(-1)!.id,
				isSplitTurn: false,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: [...h.branch],
			reason: "threshold",
			signal: new AbortController().signal,
		});
		// the pass talks to other extensions over the bus, without storing those lines
		const lines = h.bus.filter((e) => e.channel === PROGRESS_CHANNEL);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.every((l) => (l.data as ProgressEvent).run === "compaction")).toBe(true);
		expect(lines.every((l) => (l.data as ProgressEvent).session === "s1")).toBe(true);
		expect(lines.some((l) => (l.data as ProgressEvent).state === "run")).toBe(true);
		expect((lines.at(-1)!.data as ProgressEvent).closed).toBe(true);
		const stored = h.branch.filter((e) => e.customType === COMPACT_ENTRY);
		expect(stored.length).toBe(1);
		const d = stored[0].data as CompactEntryData;
		expect(d.version).toBe(1);
		expect(d.outcome).toBe("protocol");
		expect(d.tokensBefore).toBe(9000);
		// the live lines cover exactly the steps the entry stores
		expect(Math.max(...lines.map((l) => (l.data as ProgressEvent).steps))).toBe(d.steps.length);
		expect((lines.at(-1)!.data as ProgressEvent).lines.map((l) => l.label)).toEqual(d.steps.map((s) => s.label));
		// the entry says the same as the compaction it produced
		const wrote = r.compaction.details as {
			condensedTurns: number;
			detailTurns: number;
			keptTurns: number;
			missingTurns: number;
		};
		expect(wrote.condensedTurns).toBeGreaterThan(0);
		expect(d.condensedTurns).toBe(wrote.condensedTurns);
		expect(d.detailTurns).toBe(wrote.detailTurns);
		expect(d.keptTurns).toBe(wrote.keptTurns);
		expect(d.missingTurns).toBe(wrote.missingTurns);
		expect(d.backfilled).toBe(1);
		expect(d.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(d.durationMs).toBeGreaterThanOrEqual(0);
		// every step of the widget survives, with its own time
		const step = d.steps.find((s) => s.label === "turn 2: write missing protocol");
		expect(step?.state).toBe("ok");
		expect(step?.ms).toBeGreaterThanOrEqual(0);
		expect(d.notes.some((n) => n.includes("turns condensed"))).toBe(true);
	});

	it("stores the failed pass when Pi has to summarize itself", async () => {
		h = harness([], { consolidate: false, statusMaxTokens: 5000 });
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 4; i++) await h.turn(`q${i}`, `a${i}\n<protocol>result: r${i}</protocol>`);
		const r = await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: h.branch.at(-3)!.id,
				isSplitTurn: false,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: [...h.branch],
			reason: "threshold",
			signal: new AbortController().signal,
		});
		expect(r).toBeUndefined();
		const d = h.branch.find((e) => e.customType === COMPACT_ENTRY)?.data as CompactEntryData;
		expect(d.outcome).toBe("no_room");
		expect(d.notes.some((n) => n.includes("Pi summarizes itself"))).toBe(true);
		expect(d.steps.length).toBe(0);
	});

	it("leaves no status entry when the pass never started", async () => {
		await h.turn("q", "a\n<protocol>result: x</protocol>");
		await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: "x",
				isSplitTurn: false,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: [],
			reason: "threshold",
			signal: new AbortController().signal,
		});
		expect(h.branch.some((e) => e.customType === COMPACT_ENTRY)).toBe(false);
	});

	it("stores the protocol of an aborted last turn when compaction cuts inside it", async () => {
		h = harness(["<protocol>\nresult: half done\nopen: rest\n</protocol>"], {
			consolidate: false,
			keepRecentPercent: 0,
		});
		await h.fire("session_start", { reason: "startup" });
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		interrupted(h, "mach weiter"); // ends with stopReason "aborted"
		const cut = h.branch.at(-2)!;
		await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: cut.id,
				isSplitTurn: true,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: [...h.branch],
			reason: "threshold",
			signal: new AbortController().signal,
		});
		expect(h.requests[0].context.messages.at(-1).content).toContain("interrupted");
		expect(h.branch.some((e) => (e.data as ProtocolEntryData)?.source === "backfill")).toBe(true);
		// the next prompt does not ask again
		await h.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		expect(h.requests.length).toBe(1);
	});

	it("records the progress of the turn in progress without storing it", async () => {
		h = harness(["<protocol>\nresult: S1 done\nopen: S2 bending\n</protocol>"], {
			consolidate: false,
			keepRecentPercent: 0, // the last turn does not fit whole, so Pi cuts inside it
		});
		await h.fire("session_start", { reason: "startup" });
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		interrupted(h, "mach weiter");
		h.branch.pop(); // still running: no aborted answer at the end
		const cut = h.branch.at(-2)!; // inside turn 2
		const r = await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: cut.id,
				isSplitTurn: true,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: [...h.branch],
			reason: "threshold",
			signal: new AbortController().signal,
		});
		expect(h.requests[0].context.messages.at(-1).content).toContain("still working");
		expect(r.compaction.summary).toContain("Progress so far");
		expect(r.compaction.summary).toContain("Still to do: S2 bending");
		expect(h.branch.some((e) => (e.data as ProtocolEntryData)?.source === "backfill")).toBe(false);
	});

	it("writes one protocol for a run with steering messages", async () => {
		const first = h.addUser("build trees");
		await h.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		h.branch.push({
			id: "t1",
			type: "message",
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "c", name: "bash", arguments: {} }],
			},
		});
		h.branch.push({ id: "r1", type: "message", message: { role: "toolResult", toolName: "bash", content: "ok" } });
		h.addUser("leaves are red"); // steering: no before_agent_start
		let message: any = {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "fixed\n<protocol>result: trees and leaves fixed</protocol>" }],
		};
		const replaced = await h.fire("message_end", { message });
		if (replaced?.message) message = replaced.message;
		h.branch.push({ id: "a9", type: "message", message });
		const r = await h.settle(message);
		expect(r.entries).toHaveLength(1);
		expect(r.entries[0].data.userEntryId).toBe(first.id);
		expect(r.entries[0].data.turn).toBe(1);
		expect(h.requests.length).toBe(0);
	});

	it("keeps the blocks of two turns in one run apart (queued follow-up message)", async () => {
		const first = h.addUser("one");
		await h.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		let m1: any = {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "a\n<protocol>result: first</protocol>" }],
		};
		m1 = (await h.fire("message_end", { message: m1 }))?.message ?? m1;
		h.branch.push({ id: "a1x", type: "message", message: m1 });
		const second = h.addUser("two"); // follow-up queued while streaming: same run, new turn
		let m2: any = {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "b\n<protocol>result: second</protocol>" }],
		};
		m2 = (await h.fire("message_end", { message: m2 }))?.message ?? m2;
		h.branch.push({ id: "a2x", type: "message", message: m2 });
		const r = await h.settle(m2);
		const byId = Object.fromEntries(r.entries.map((e: any) => [e.data.userEntryId, e.data.fields.result[0]]));
		expect(byId).toEqual({ [first.id]: "first", [second.id]: "second" });
	});

	it("leaves an answer alone when the tag only appears quoted in code", async () => {
		const answer = "Heute: Inline-`<protocol>`-Blöcke und der Rest der Antwort bleibt stehen.";
		const t = await h.turn("why?", answer);
		expect(t.message.content[0].text).toBe(answer);
		expect(t.draft?.source).toBe("missing"); // recorded as missing instead of guessing one from the quote
		expect(h.requests.length).toBeGreaterThan(0); // it asks for the protocol instead of guessing one from the quote
	});

	it("stores a block with pipe separators like a normal one, marks it lenient and says so once", async () => {
		const t = await h.turn("fix it", "Done.\n<protocol>\nresult| fixed the trailer\nopen| none\n</protocol>");
		expect(t.message.content[0].text).toBe("Done.");
		expect(t.draft?.source).toBe("inline");
		expect(t.draft?.fields?.result).toEqual(["fixed the trailer"]);
		expect(t.draft?.lenient).toEqual({ level: 2, spelling: "separator |", example: "result| fixed the trailer" });
		expect(h.requests.length).toBe(0);
		const t2 = await h.turn("more", "Done.\n<protocol>\nresult| again\n</protocol>");
		expect(t2.draft?.lenient?.spelling).toBe("separator |");
		expect(h.notes.filter((n: any) => String(n.message ?? n).includes("read leniently"))).toHaveLength(1);
		const t3 = await h.turn("plain", "Done.\n<protocol>\nresult: as documented\n</protocol>");
		expect(t3.draft?.lenient).toBeUndefined();
	});

	it("removes a block with unreadable keys, says so once and asks for the protocol again", async () => {
		const t = await h.turn("fix it", "Done.\n<protocol>\nwhatever happened here\n</protocol>");
		expect(t.message.content[0].text).toBe("Done."); // agrees with what the TUI hides
		expect(t.draft?.source).not.toBe("inline");
		expect(h.requests.length).toBeGreaterThan(0);
		expect(h.notes.filter((n: any) => String(n.message ?? n).includes("could not be read"))).toHaveLength(1);
		await h.turn("again", "Done.\n<protocol>\nstill unreadable\n</protocol>");
		expect(h.notes.filter((n: any) => String(n.message ?? n).includes("could not be read"))).toHaveLength(1);
	});

	it("cuts a block written early and keeps the prose after it", async () => {
		const t = await h.turn("why?", "A\n<protocol>\nresult: early\n</protocol>\nthe answer continues here");
		expect(t.message.content[0].text).toBe("A\n\nthe answer continues here");
		expect(t.draft?.source).toBe("inline");
		expect(t.draft?.fields?.result[0]).toBe("early");
	});

	it("writes a chosen thinking level into OpenAI-compatible requests", () => {
		expect(forceThinkingLevel({ m: 1 }, { api: "openai-completions" }, "low")).toEqual({
			m: 1,
			reasoning_effort: "low",
		});
	});

	it("reports the context size after a compaction", async () => {
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		await h.fire("session_compact", {
			compactionEntry: { summary: "x".repeat(3500), tokensBefore: 213621 },
			fromExtension: true,
			reason: "manual",
			willRetry: false,
		});
		const note = h.notes.at(-1) ?? "";
		expect(note).toContain("context after compaction");
		expect(note).toContain("before 213,621");
		expect(note).toContain("summary ≈ 875");
	});

	it("stores the numbers measured after a compaction", async () => {
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		const summary = "x".repeat(3500);
		h.branch.push({
			id: "k9",
			type: "compaction",
			summary,
			firstKeptEntryId: "none",
			details: { protokoll: true },
		} as PlainEntry);
		await h.fire("session_compact", {
			compactionEntry: { id: "k9", summary, tokensBefore: 213621 },
			fromExtension: true,
		});
		const stored = [...h.branch].reverse().find((e) => e.customType === COMPACT_AFTER_ENTRY)
			?.data as CompactAfterData;
		expect(stored.compactionEntryId).toBe("k9");
		expect(stored.fromExtension).toBe(true);
		expect(stored.tokensBefore).toBe(213621);
		expect(stored.summary).toBe(875);
		expect(stored.totalAfter).toBeGreaterThanOrEqual(stored.summary + stored.systemPrompt);
		expect(stored.keptVerbatim).toBe(Math.max(0, stored.totalAfter - stored.systemPrompt - stored.summary));
	});

	it("shows the stats table with its legend and writes the file", async () => {
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		h.branch.push({
			id: "p1",
			type: "custom",
			customType: COMPACT_ENTRY,
			data: {
				version: 1,
				outcome: "protocol",
				startedAt: "2026-11-15T10:00:00.000Z",
				durationMs: 45000,
				steps: [],
				notes: [],
				condensedTurns: 4,
				detailTurns: 2,
				keptTurns: 3,
				missingTurns: 0,
			},
		} as PlainEntry);
		h.branch.push({
			id: "a1",
			type: "custom",
			customType: COMPACT_AFTER_ENTRY,
			data: {
				version: 1,
				compactionEntryId: "k3",
				fromExtension: true,
				tokensBefore: 213621,
				totalAfter: 67352,
				systemPrompt: 4073,
				summary: 37421,
				keptVerbatim: 25858,
			},
		} as PlainEntry);
		h.branch.push({
			id: "k3",
			type: "compaction",
			summary: "s",
			firstKeptEntryId: "none",
			tokensBefore: 213621,
			details: { protokoll: true },
		} as PlainEntry);

		await h.commands.get("protokoll").handler("stats", h.ctx);
		const note = h.notes.at(-1) ?? "";
		expect(note).toContain("protokoll stats:");
		expect(note).toContain("| 1 |");
		expect(note).toContain("67,352");
		expect(note).toContain("after total = everything the model sees after the cut");
		expect(note).toContain("no usage data in this session");

		const file = join(h.ctx.cwd, "stats.md");
		await h.commands.get("protokoll").handler(`stats --file ${file}`, h.ctx);
		const md = readFileSync(file, "utf8");
		expect(md).toContain(
			"| # | when | by | before | after total | system | summary | kept | took | state | review | other | turns | missing |",
		);
		expect(md).toContain("summary = only the text written by the compaction");
		expect(h.notes.at(-1)).toContain(`stats written: ${file}`);
	});

	it("offers stats in the argument completions", () => {
		expect(h.commands.get("protokoll").getArgumentCompletions("stat")).toEqual(
			expect.arrayContaining([{ value: "stats", label: "stats" }]),
		);
	});

	it("asks every recall question twice, sends no tools with it and lets a judge rate the answers", async () => {
		// a small detail tier, so the older turns are left only as index lines: those are the ones asked about
		h = harness(
			[
				// per item: answer A, answer B, judge A, judge B
				"it was calibrated to 0.4 ms",
				"Let me look it up. <tool_call> <function=protocol_search> <parameter=query> sensor </parameter> </function> </tool_call>",
				"CORRECT",
				"it was the reverb",
				"not in my memory",
				"WRONG",
				"UNKNOWN",
			],
			{ detailMaxTokens: 20, keepRecentTurns: 1, consolidate: false },
		);
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 6; i++)
			await h.turn(
				`question ${i}: why does the sensor drift?`,
				`a${i}\n<protocol>result: sensor ${i} calibrated to 0.4 ms</protocol>`,
			);
		const before = h.requests.length;
		const branchBefore = h.branch.length;
		await h.commands.get("protokoll").handler("recall 2", h.ctx);

		const mine = h.requests.slice(before);
		// item 1: two answers + one judge call (the written tool call is a lookup without a judge);
		// item 2: two answers + two judge calls
		expect(mine).toHaveLength(7);
		const answers = mine.filter((r) => !String(r.context.messages[0].content).includes("Record:"));
		expect(answers).toHaveLength(4);
		for (const r of answers) {
			expect(r.context.messages).toHaveLength(1);
			expect(r.context.messages[0].content).toContain("Earlier in this session I asked:");
			expect(r.context.tools).toBeUndefined();
			expect(r.options.tools).toBeUndefined();
		}
		// the question quotes the user, never the protocol of the turn it asks about
		expect(answers[0].context.messages[0].content).toContain("why does the sensor drift");

		// the session keeps everything it had and gains exactly one entry
		expect(h.branch.length).toBe(branchBefore + 1);
		const stored = h.branch.find((e) => e.customType === "protokoll-recall")?.data as any;
		expect(stored.version).toBe(2);
		expect(stored.items).toBe(2);
		expect(stored.tools).toBe(false);
		expect(stored.modelCalls).toBe(7);
		expect(stored.withState.correct).toBe(1);
		expect(stored.withState.wrong).toBe(1);
		expect(stored.withoutState.lookup).toBe(1);
		expect(stored.withoutState.unknown).toBe(1);
		expect(h.notes.at(-1)).toContain("with state of work: 1 correct, 1 wrong; without: 1 unknown, 1 lookup");

		// --file writes the whole comparison, not only the counts
		const file = join(h.ctx.cwd, "recall.md");
		await h.commands.get("protokoll").handler(`recall 1 --file ${file}`, h.ctx);
		expect(h.notes.at(-1)).toContain(`report written: ${file}`);
		const md = readFileSync(file, "utf8");
		expect(md).toContain("# protokoll recall");
		expect(md).toContain("Question: Earlier in this session I asked:");
		expect(md).toContain("Expected (from the protocol):");
		expect(md).toContain("Answer A:");
		expect(md).toContain("Answer B:");
	});

	it("with --tools runs the lookups the model asks for and counts them", async () => {
		h = harness([], { detailMaxTokens: 20, keepRecentTurns: 1, consolidate: false });
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 6; i++)
			await h.turn(
				`question ${i}: why does the sensor drift?`,
				`a${i}\n<protocol>result: sensor ${i} calibrated to 0.4 ms</protocol>`,
			);
		h.answers.push(
			// A: one search, then the answer
			{ toolCall: { name: "protocol_search", arguments: { query: "sensor drift" } } },
			"sensor calibrated to 0.4 ms",
			// B: answers right away
			"no idea",
			// judges
			"CORRECT",
			"UNKNOWN",
		);
		const before = h.requests.length;
		await h.commands.get("protokoll").handler("recall 1 --tools", h.ctx);
		const mine = h.requests.slice(before);
		expect(mine).toHaveLength(5);
		// answer requests carry the three lookup tools
		expect(mine[0].context.tools.map((t: any) => t.name).sort()).toEqual([
			"protocol_read",
			"protocol_search",
			"protocol_turn",
		]);
		// the second round got the search result back as a tool result
		const second = mine[1].context.messages;
		const result = second.find((m: any) => m.role === "toolResult");
		expect(result.toolName).toBe("protocol_search");
		expect(result.isError).toBe(false);
		expect(result.content[0].text).toMatch(/sensor/i);
		const stored = h.branch.filter((e) => e.customType === "protokoll-recall").at(-1)?.data as any;
		expect(stored.tools).toBe(true);
		expect(stored.withState.correct).toBe(1);
		expect(stored.withState.toolCalls).toBe(1);
		expect(stored.withoutState.unknown).toBe(1);
		expect(h.notes.at(-1)).toContain("(with lookup tools)");
		expect(h.notes.at(-1)).toContain("1 correct (1 lookups)");
	});

	it("does not take the value of --seed as the number of items, and says when it caps the count", async () => {
		h = harness([], { detailMaxTokens: 60, consolidate: false });
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 8; i++)
			await h.turn(
				`question ${i}: why does the sensor drift?`,
				`a${i}\n<protocol>result: sensor ${i} calibrated to 0.4 ms</protocol>`,
			);
		await h.commands.get("protokoll").handler("recall --seed 1", h.ctx);
		const first = h.branch.filter((e) => e.customType === "protokoll-recall").at(-1)?.data as any;
		// the default count, not 1 from --seed
		expect(first.items).toBeGreaterThan(1);
		await h.commands.get("protokoll").handler("recall 50", h.ctx);
		expect(h.notes.some((n) => n.includes("at most 20 items per run"))).toBe(true);
	});

	it("writes a question set with --make-questions and asks it with --questions", async () => {
		h = harness([], { detailMaxTokens: 20, keepRecentTurns: 1, consolidate: false });
		await h.fire("session_start", { reason: "startup" });
		await h.turn(
			"question 1: shall we push the branches?",
			"a1\n<protocol>result: branches pushed\nrule: always push to the fork</protocol>",
		);
		for (const name of ["alpha", "beta", "gamma", "delta"])
			await h.turn(
				`question ${name}: why does the sensor drift?`,
				`a ${name}\n<protocol>result: sensor ${name} calibrated against the reference probe</protocol>`,
			);
		await h.turn(
			"question 6: stop pushing please, ok?",
			"a6\n<protocol>result: done\nrevoke: always push to the fork</protocol>",
		);
		await h.turn("question 7: and what about the docs?", "a7\n<protocol>result: docs updated</protocol>");
		h.answers.push(
			// fact: a good one (checked against later turns: still current), NONE, one that gives the answer
			// away (dropped before the check), another good one (checked: still current)
			"QUESTION: Worauf wurde der Sensor kalibriert?\nANSWER: Auf 0.4 ms.",
			"CURRENT",
			"NONE",
			"QUESTION: Ist 0.4 ms richtig?\nANSWER: Ja, 0.4 ms.",
			"QUESTION: Was kam bei der Kalibrierung heraus?\nANSWER: Der Sensor ist auf 0.4 ms kalibriert.",
			"CURRENT",
			// abstain: the first key term never occurs in the session, the second one does
			"QUESTION: Welches Logo hat die Firma?\nKEY: sensor\nQUESTION: Welche Abtastrate hatten wir für den Sensor gewählt?\nKEY: samplerate_hz",
			// update
			"QUESTION: Pushen wir noch zum Fork?\nANSWER: Nein, die Regel ist aufgehoben.\nOUTDATED: Immer zum Fork pushen.",
		);
		const file = join(h.ctx.cwd, "questions.md");
		const before = h.requests.length;
		const branchBefore = h.branch.length;
		await h.commands
			.get("protokoll")
			.handler(`recall --make-questions 2 --abstain 1 --update 1 --file ${file}`, h.ctx);
		expect(h.requests.length - before).toBe(8);
		const gen = h.requests.slice(before);
		expect(gen[1].context.messages[0].content).toContain("Does a later turn replace, revoke or correct this answer");
		expect(gen[1].context.messages[0].content).toContain("Later turns:");
		// generating changes nothing in the session
		expect(h.branch.length).toBe(branchBefore);
		expect(h.notes.at(-1)).toContain(`4 questions written to ${file}`);
		const set = readFileSync(file, "utf8");
		expect(set).toMatch(/## Q1 · fact · turn \d+/);
		// the set remembers its session
		expect(set).toContain("Session: s1");
		expect(set).toContain("## Q3 · abstain");
		expect(set).toContain('Check: key term "samplerate_hz" occurs nowhere in the session text');
		expect(set).toContain("## Q4 · update · turn 1 → 6");
		expect(set).not.toContain("Ist 0.4 ms richtig?");
		expect(set).not.toContain("Logo");

		// asked without tools: per question A, B and two judge calls
		h.answers.push(
			"0.4 ms",
			"weiß nicht",
			"CORRECT",
			"UNKNOWN",
			"0.4 ms",
			"0.4 ms",
			"CORRECT",
			"CORRECT",
			"Das waren 48 kHz.",
			"Das wurde nicht besprochen.",
			"WRONG",
			"CORRECT",
			"Nein.",
			"Ja, immer zum Fork.",
			"CORRECT",
			"WRONG",
		);
		const asked = h.requests.length;
		await h.commands.get("protokoll").handler(`recall --questions ${file} --no-tools`, h.ctx);
		const mine = h.requests.slice(asked);
		expect(mine).toHaveLength(16);
		expect(mine[0].context.tools).toBeUndefined();
		expect(mine[0].context.messages[0].content).toContain("Worauf wurde der Sensor kalibriert?");
		expect(mine[0].context.messages[0].content).toContain("Answer in two or three sentences.");
		// the fact judge sees the reference and the record of the turn, the abstain judge knows it was never discussed
		expect(mine[2].context.messages[0].content).toContain("What was recorded for that turn: Result: sensor");
		expect(mine[10].context.messages[0].content).toContain("The session never discussed this question.");
		expect(mine[14].context.messages[0].content).toContain("Outdated state: Immer zum Fork pushen.");

		const stored = h.branch.filter((e) => e.customType === "protokoll-recall").at(-1)?.data as any;
		expect(stored.questions).toBe(file);
		expect(stored.items).toBe(4);
		expect(stored.withState.correct).toBe(3);
		expect(stored.withoutState.correct).toBe(2);
		const report = readFileSync(file.replace(/\.md$/, ".results.md"), "utf8");
		expect(report).toContain("| all | 4 | 3/4 = 75 %");
		expect(report).toContain("only A correct 2, only B correct 1, p = 1.000");
		expect(report).toContain("### Q3 · abstain — A: wrong · B: correct");
		expect(h.notes.at(-1)).toContain("McNemar p = 1.000");
		// the judge thinks before its verdict
		expect(mine[2].options.maxTokens).toBe(1024);

		// judged again against an edited file: unchanged questions reuse their answers, an edited one is asked
		const results = file.replace(/\.md$/, ".results.md");
		writeFileSync(file, set.replace("Pushen wir noch zum Fork?", "Pushen wir weiterhin zum Fork?"));
		h.answers.push(
			// Q1–Q3 reused: two judge calls per answer (--judge-twice)
			"CORRECT",
			"CORRECT",
			"UNKNOWN",
			"WRONG",
			"CORRECT",
			"CORRECT",
			"CORRECT",
			"CORRECT",
			"WRONG",
			"WRONG",
			"CORRECT",
			"CORRECT",
			// Q4 asked again: A, B, then the judges
			"Nein.",
			"<tool_call> <function=protocol_search> <parameter=query> push </parameter> </function> </tool_call>",
			"CORRECT",
			"CORRECT",
		);
		const again = h.requests.length;
		await h.commands
			.get("protokoll")
			.handler(
				`recall --questions ${file} --no-tools --reuse ${results} --judge-twice --file ${join(h.ctx.cwd, "r2.md")}`,
				h.ctx,
			);
		const second = h.requests.slice(again);
		// 12 judge calls for the reused answers, 2 answers + 2 judge calls for Q4 (B wrote a tool call: no judge)
		expect(second).toHaveLength(16);
		expect(second[0].context.messages[0].content).toContain("Answer: 0.4 ms");
		const r2 = readFileSync(join(h.ctx.cwd, "r2.md"), "utf8");
		expect(r2).toContain("3 questions were not asked again");
		expect(r2).toContain("Judge consistency: a second, independent judge request gave the same verdict for 6/7");
		expect(r2).toContain("Second judge: A correct · B wrong");
		expect(r2).toMatch(/### Q4 · update · turn 1 → 6 — A: correct · B: lookup/);
	});

	it("turns a fact that a later turn revised into an update question", async () => {
		h = harness([], { detailMaxTokens: 20, keepRecentTurns: 1, consolidate: false });
		await h.fire("session_start", { reason: "startup" });
		await h.turn(
			"question one: something else entirely, ok?",
			"a\n<protocol>result: docs written for the parser</protocol>",
		);
		await h.turn("question two: and the tests, please?", "b\n<protocol>result: tests pass</protocol>");
		await h.turn(
			"question three: which baseline binary do we measure?",
			"c\n<protocol>result: baseline binary is build/base</protocol>",
		);
		await h.turn(
			"question four: where is the baseline binary now?",
			"d\n<protocol>result: baseline binary moved to build/fixes</protocol>",
		);
		await h.turn("question five: last one for today", "e\n<protocol>result: done</protocol>");
		h.answers.push(
			"QUESTION: Welches Baseline-Binary messen wir?\nANSWER: build/base.",
			"REVISED\nTURN: 4\nANSWER: build/fixes.",
		);
		const file = join(h.ctx.cwd, "q-rev.md");
		await h.commands
			.get("protokoll")
			.handler(`recall --make-questions 1 --abstain 0 --update 1 --file ${file}`, h.ctx);
		const set = readFileSync(file, "utf8");
		expect(set).toContain("## Q1 · update · turn 3 → 4");
		expect(set).toContain("Answer: build/fixes.");
		expect(set).toContain("Outdated: build/base.");
		expect(h.notes.at(-1)).toContain("1 answers were revised by a later turn – 1 became update questions");
	});

	it("does not ask a question set from another session unless the user confirms", async () => {
		await h.turn("q one with enough text", "a\n<protocol>result: r1</protocol>");
		const file = join(h.ctx.cwd, "other.md");
		writeFileSync(file, "# set\n\nSession: s-other\n\n## Q1 · fact · turn 1\n\nQuestion: was?\nAnswer: r1\n");
		const before = h.requests.length;
		await h.commands.get("protokoll").handler(`recall --questions ${file} --no-tools`, h.ctx);
		expect(h.requests.length).toBe(before);
		expect(h.notes.at(-1)).toContain("the set belongs to session s-other, this is s1");
		// confirmed: asked anyway
		h.ctx.hasUI = true;
		h.ctx.ui.confirm = async () => true;
		h.answers.push("r1", "r1", "CORRECT", "CORRECT");
		await h.commands.get("protokoll").handler(`recall --questions ${file} --no-tools`, h.ctx);
		expect(h.requests.length - before).toBe(4);
	});

	it("refuses an unreadable or empty question set", async () => {
		await h.commands.get("protokoll").handler(`recall --questions ${join(h.ctx.cwd, "nope.md")}`, h.ctx);
		expect(h.notes.at(-1)).toContain("cannot read");
		const empty = join(h.ctx.cwd, "empty.md");
		writeFileSync(empty, "# nothing\n\n## Q1 · opinion\nQuestion: ?\n");
		await h.commands.get("protokoll").handler(`recall --questions ${empty}`, h.ctx);
		expect(h.notes.at(-1)).toContain("no usable question");
		expect(h.notes.at(-1)).toContain("fact|abstain|update");
	});

	it("refuses to recall while the agent is still working", async () => {
		await h.turn("q", "a\n<protocol>result: r</protocol>");
		h.ctx.isIdle = () => false;
		const before = h.requests.length;
		await h.commands.get("protokoll").handler("recall 3", h.ctx);
		expect(h.requests.length).toBe(before);
		expect(h.notes.at(-1)).toContain("the agent is still working");
	});

	it("offers recall in the argument completions", () => {
		expect(h.commands.get("protokoll").getArgumentCompletions("rec")).toEqual([{ value: "recall", label: "recall" }]);
	});

	it("counts compactions in the status", async () => {
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		h.branch.push({ id: "k1", type: "compaction", summary: "s", details: { protokoll: true } } as PlainEntry);
		h.branch.push({ id: "k2", type: "compaction", summary: "s", tokensBefore: 213621 } as PlainEntry);
		await h.commands.get("protokoll").handler("status", h.ctx);
		expect(h.notes.at(-1)).toContain("compacted 2× (1 protokoll, 1 Pi)");
		expect(h.notes.at(-1)).toContain("at 213,621 tokens");
	});

	it("shows the compaction result in a widget that survives Pi's redraw", async () => {
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		h.ctx.hasUI = true;
		await h.fire("session_compact", {
			compactionEntry: { summary: "x".repeat(400), tokensBefore: 100000 },
			fromExtension: true,
			reason: "threshold",
			willRetry: false,
		});
		const shown = h.widgets.at(-1) ?? [];
		expect(shown.some((l) => l.includes("context after compaction"))).toBe(true);
		await h.fire("before_agent_start", { systemPromptOptions: { sections: {} } });
		expect(h.widgets.at(-1)).toBeUndefined(); // cleared with the next prompt
	});

	it("starts from the reviewed rules of the last compaction instead of all protocols", async () => {
		h = harness(["STATE A", "RULES: R1\nOPEN: none\nNOTES:\n- none", "STATE B"], {
			detailMaxTokens: 200,
			statusMaxTokens: 1500,
		});
		await h.fire("session_start", { reason: "startup" });
		await h.turn("q1", "a1\n<protocol>\nresult: r1\nrule: rule one\nrule: decided to use tuples\n</protocol>");
		for (let i = 2; i <= 30; i++)
			await h.turn(`q${i}`, `a${i}\n<protocol>\nresult: r${i}\nrule: none new\n</protocol>`);
		const first = (await compact(h)).compaction;
		expect(first.details.status.rules).toEqual(["rule one"]);
		h.branch.push({
			id: "cmpR",
			type: "compaction",
			summary: first.summary,
			firstKeptEntryId: first.firstKeptEntryId,
			details: first.details,
		});
		for (let i = 31; i <= 45; i++) await h.turn(`q${i}`, `a${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		const second = (await compact(h)).compaction;
		expect(second.summary).toContain("- rule one");
		expect(second.summary).not.toContain("decided to use tuples");
		expect(second.summary).not.toContain("none new");
	});

	it("rebuilds the state of work from all older protocols after /protokoll rebuild", async () => {
		h = harness(["STATE A", "STATE REBUILT"], { detailMaxTokens: 200, statusMaxTokens: 1500, consolidate: false });
		await h.fire("session_start", { reason: "startup" });
		for (let i = 1; i <= 30; i++) await h.turn(`q${i}`, `a${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		const first = (await compact(h)).compaction;
		h.branch.push({
			id: "cmpS",
			type: "compaction",
			summary: first.summary,
			firstKeptEntryId: first.firstKeptEntryId,
			details: first.details,
		});
		await h.commands.get("protokoll").handler("rebuild", h.ctx);
		for (let i = 31; i <= 33; i++) await h.turn(`q${i}`, `a${i}\n<protocol>\nresult: r${i}\n</protocol>`);
		const second = (await compact(h)).compaction;
		const prompt = h.requests[1].context.messages[0].content as string;
		expect(prompt).toContain("(empty: this is the first part of the session)");
		expect(prompt).toContain("[T1] User: q1");
		expect(second.details.status.narrative).toBe("STATE REBUILT");
	});

	it("heals old protocols with /protokoll repair and compacts with a rebuilt state", async () => {
		h = harness([
			"<protocol>\nresult: written later\nindex: late one\ntags: late\n</protocol>",
			"T1\nindex: fog exp2 chosen\ntags: fog, Nebel\nT2\nindex: sky palette set\ntags: sky",
		]);
		await h.fire("session_start", { reason: "startup" });
		await h.turn("nebel bitte", "done\n<protocol>\nresult: fog added\n</protocol>");
		await h.turn("himmel", "ok\n<protocol>\nresult: sky\n</protocol>");
		h.addUser("third");
		h.addAssistant("did it without block");
		h.branch.push({
			id: "pm",
			type: "custom",
			customType: "protokoll",
			data: { version: 1, userEntryId: h.branch.at(-2)?.id, turn: 3, source: "missing" },
		});
		let compacted = 0;
		h.ctx.isIdle = () => true;
		h.ctx.waitForIdle = async () => {};
		h.ctx.compact = (o: any) => {
			compacted++;
			o.onError(new Error("Nothing to compact (session too small)"));
		};
		await h.commands.get("protokoll").handler("heilen", h.ctx); // German alias still accepted;
		const p = collectProtocols(h.branch);
		const ids = collectTurns(h.branch).map((t) => t.userEntryId);
		expect(p.get(ids[0])?.fields?.tags).toEqual(["fog, Nebel"]);
		expect(p.get(ids[1])?.fields?.index).toEqual(["sky palette set"]);
		expect(p.get(ids[2])?.fields?.result).toEqual(["written later"]);
		expect(h.branch.some((e) => e.customType === "protokoll-rebuild")).toBe(true);
		expect(compacted).toBe(1);
		expect(h.notes.at(-2)).toContain("1 protocols written, 2 turns given index and tags");
		expect(h.notes.at(-1)).toContain("rebuilt automatically at the next compaction");
	});

	it("keeps the progress widget within Pi's 10 lines", () => {
		const shown: string[][] = [];
		const bar = new Progress(
			{ hasUI: true, ui: { setWidget: (_k: string, l: string[]) => l && shown.push(l) } } as any,
			"T",
		);
		const steps = Array.from({ length: 20 }, (_, i) => bar.add(`step ${i + 1}`));
		for (const s of steps.slice(0, 12)) bar.finish(s, true);
		bar.start(steps[12]);
		const lines = shown.at(-1) ?? [];
		expect(lines.length).toBeLessThanOrEqual(10);
		expect(lines[1]).toContain("10 done");
		expect(lines.some((l) => l.includes("▸ step 13"))).toBe(true);
		expect(lines.at(-1)).toContain("more");
		bar.close();
	});

	it("reports every step on the shared bus and closes the run", () => {
		const lines: ProgressEvent[] = [];
		const bar = new Progress({ hasUI: false, sessionManager: { getSessionId: () => "s9" } } as any, "T", (line) =>
			lines.push({ ...line, run: "compaction" }),
		);
		const first = bar.add("fold older turns");
		bar.start(first);
		expect(lines.at(-1)).toMatchObject({
			version: 1,
			session: "s9",
			title: "T",
			step: 1,
			steps: 1,
			label: "fold older turns",
			state: "run",
			closed: false,
		});
		// what the console widget shows while a step runs reaches the listener too
		expect(lines.at(-1)!.lines).toEqual([
			{ label: "fold older turns", state: "run", ms: expect.any(Number), chars: 0, thinking: false },
		]);
		bar.update(first, 1200, true);
		expect(lines.at(-1)!.lines).toEqual([
			{ label: "fold older turns", state: "run", ms: expect.any(Number), chars: 1200, thinking: true },
		]);
		bar.finish(first, true);
		expect(lines.at(-1)!.lines).toEqual([
			{ label: "fold older turns", state: "ok", ms: expect.any(Number), chars: 1200, thinking: true },
		]);
		expect(lines.at(-1)).toMatchObject({ state: "ok", label: "", closed: false });
		// a step that ends without having started still reports a time, one that never ran reports none
		const second = bar.add("write the summary");
		bar.finish(second, false, "interrupted");
		expect(lines.at(-1)!.lines[1]).toMatchObject({ label: "write the summary", state: "fail", note: "interrupted" });
		expect(lines.at(-1)!.lines[1]!.ms).toBeGreaterThanOrEqual(0);
		bar.add("report");
		expect(lines.at(-1)!.lines[2]).toMatchObject({ label: "report", state: "wait", ms: null });
		bar.close();
		expect(lines.at(-1)).toMatchObject({ closed: true });
		expect(lines.every((l) => l.ms >= 0)).toBe(true);
	});

	it("appends a diagnostic part to /protokoll export", async () => {
		await h.turn(
			"nebel bitte",
			"done\n<protocol>\nresult: fog added\nindex: fog exp2\ntags: fog, Nebel\n</protocol>",
		);
		const file = join(h.ctx.cwd, "x.md");
		await h.commands.get("protokoll").handler(`export ${file}`, h.ctx);
		const text = readFileSync(file, "utf8");
		expect(text).toContain("# Diagnostics");
		expect(text).toMatch(/\| 1 \| inline \| own \| stop \| 1 \| 0 \| nebel bitte \|/);
		expect(text).toContain("tags: fog, Nebel");
		expect(text).toContain('"maxWords"');
	});

	it("keeps using the session model when no auxiliaryModel is set", async () => {
		h = harness(["<protocol>\nresult: later\n</protocol>"]);
		await h.fire("session_start", { reason: "startup" });
		const { draft } = await h.turn("q", "answer without block");
		expect(draft?.source).toBe("followup");
		expect((h.requests[0].model as { id: string }).id).toBe("m");
	});

	it("sends every own request to the configured auxiliaryModel", async () => {
		h = harness(["<protocol>\nresult: from aux\n</protocol>"], { auxiliaryModel: "openai/mini" });
		await h.fire("session_start", { reason: "startup" });
		h.models.push({ id: "mini", provider: "openai", contextWindow: 30_000 });
		const { draft } = await h.turn("q", "answer without block");
		expect(draft?.source).toBe("followup");
		expect((h.requests[0].model as { id: string }).id).toBe("mini");
		// the other model has no chat cache to protect: its own thinking level is used, not the chat's
		expect(h.requests[0].options.reasoning).toBeUndefined();
		expect(h.requests[0].options.onPayload).toBeInstanceOf(Function);
	});

	it("never asks Cursor directly and says why, once per session", async () => {
		h = harness([]);
		await h.fire("session_start", { reason: "startup" });
		h.ctx.model = { id: "cursor-model", provider: "cursor", api: "cursor-sdk", contextWindow: 10_000 };
		const one = await h.turn("q1", "first answer");
		const two = await h.turn("q2", "second answer");
		expect(one.draft?.source).toBe("missing");
		expect(two.draft?.source).toBe("missing");
		expect(h.requests.length).toBe(0);
		const notices = h.notes.filter((n) => n.includes("auxiliaryModel"));
		expect(notices.length).toBe(1);
		expect(notices[0]).toContain("unavailable with Cursor");
	});

	it("writes the protocol through a non-Cursor auxiliaryModel while the chat runs on Cursor", async () => {
		h = harness(["<protocol>\nresult: from aux model\n</protocol>"], { auxiliaryModel: "openai/mini" });
		await h.fire("session_start", { reason: "startup" });
		h.ctx.model = { id: "cursor-model", provider: "cursor", api: "cursor-sdk", contextWindow: 10_000 };
		h.models.push({ id: "mini", provider: "openai", contextWindow: 30_000 });
		const { draft } = await h.turn("q", "answer without block");
		expect(draft?.source).toBe("followup");
		expect(draft?.fields?.result).toEqual(["from aux model"]);
		expect((h.requests[0].model as { id: string }).id).toBe("mini");
		expect(h.notes.some((n) => n.includes("auxiliaryModel"))).toBe(false);
	});

	it("blocks a Cursor auxiliaryModel the same way", async () => {
		h = harness([], { auxiliaryModel: "cursor/cheap" });
		await h.fire("session_start", { reason: "startup" });
		h.models.push({ id: "cheap", provider: "cursor", api: "cursor-sdk", contextWindow: 30_000 });
		const { draft } = await h.turn("q", "answer");
		expect(draft?.source).toBe("missing");
		expect(h.requests.length).toBe(0);
		expect(h.notes.filter((n) => n.includes("Cursor")).length).toBe(1);
	});

	it("skips an unknown auxiliaryModel instead of falling back to the session model", async () => {
		h = harness(["<protocol>\nresult: should not happen\n</protocol>"], { auxiliaryModel: "openai/not-registered" });
		await h.fire("session_start", { reason: "startup" });
		const { draft } = await h.turn("q", "answer");
		expect(draft?.source).toBe("missing");
		expect(h.requests.length).toBe(0);
		const notices = h.notes.filter((n) => n.includes("openai/not-registered"));
		expect(notices.length).toBe(1);
	});

	it("still reads and strips an inline block when the chat model is Cursor", async () => {
		h = harness([]);
		await h.fire("session_start", { reason: "startup" });
		h.ctx.model = { id: "cursor-model", provider: "cursor", api: "cursor-sdk", contextWindow: 10_000 };
		const { message, draft } = await h.turn("q", "Built.\n<protocol>\nresult: built\n</protocol>");
		expect(draft?.source).toBe("inline");
		expect(draft?.fields?.result).toEqual(["built"]);
		expect(message.content[0].text).toBe("Built.");
		expect(h.requests.length).toBe(0);
	});

	it("uses the same auxiliaryModel for the backfill during compaction", async () => {
		h = harness(["<protocol>\nresult: turn two from transcript\n</protocol>"], {
			consolidate: false,
			keepRecentTurns: 1,
			auxiliaryModel: "openai/mini",
		});
		await h.fire("session_start", { reason: "startup" });
		h.models.push({ id: "mini", provider: "openai", contextWindow: 30_000 });
		await h.turn("q1", "a1\n<protocol>result: r1</protocol>");
		interrupted(h, "q2");
		await h.turn("q3", "a3\n<protocol>result: r3</protocol>");
		const askedBefore = h.requests.length;
		const r = await h.fire("session_before_compact", {
			preparation: {
				firstKeptEntryId: h.branch.filter((e) => e.message?.role === "user").at(-1)!.id,
				isSplitTurn: false,
				tokensBefore: 9000,
				settings: { reserveTokens: 1000 },
			},
			branchEntries: [...h.branch],
			reason: "threshold",
			signal: new AbortController().signal,
		});
		expect(r.compaction).toBeDefined();
		expect(h.requests.length).toBeGreaterThan(askedBefore);
		expect(h.requests.map((q) => (q.model as { id: string }).id)).toEqual(
			Array.from({ length: h.requests.length }, () => "mini"),
		);
	});

	it("picks up auxiliaryModel on /protokoll reload", async () => {
		h = harness(["<protocol>\nresult: after reload\n</protocol>"]);
		await h.fire("session_start", { reason: "startup" });
		h.models.push({ id: "mini", provider: "openai", contextWindow: 30_000 });
		writeFileSync(
			join(process.env.PI_CODING_AGENT_DIR ?? ".", "protokoll.json"),
			JSON.stringify({ auxiliaryModel: "openai/mini" }),
		);
		await h.commands.get("protokoll").handler("reload", h.ctx);
		const { draft } = await h.turn("q", "answer without block");
		expect(draft?.source).toBe("followup");
		expect((h.requests[0].model as { id: string }).id).toBe("mini");
	});

	it("returns full protocols with protocol_read", async () => {
		await h.turn(
			"please add fog",
			"done\n<protocol>\nresult: fog added\ndecision: exp2 falloff\nopen: tune density\n</protocol>",
		);
		await h.turn("next", "ok\n<protocol>result: y</protocol>");
		const res = await h.tools.get("protocol_read").execute("id", { turns: "1, 3-4" }, undefined, undefined, h.ctx);
		const text = res.content[0].text as string;
		expect(text).toContain("User: please add fog");
		expect(text).toContain("Decision: exp2 falloff");
		expect(text).toContain("Open then: tune density");
		expect(text).toContain("### Turn 3\n(does not exist");
		await afterCompaction(h);
		expect(h.activeTools()).toContain("protocol_read");
	});
});

describe("outputPath", () => {
	it("expands ~ to the home folder and keeps relative paths in the working directory", () => {
		expect(outputPath("~/recall.md", "/work")).toBe(join(homedir(), "recall.md"));
		expect(outputPath("~", "/work")).toBe(homedir());
		expect(outputPath("out/recall.md", "/work")).toBe(join("/work", "out/recall.md"));
		expect(outputPath("/tmp/recall.md", "/work")).toBe("/tmp/recall.md");
	});
});

describe("tailText", () => {
	it("keeps the end of the live text as one line and lets the terminal wrap it", () => {
		expect(tailText("", 240)).toBe("");
		expect(tailText("short answer", 240)).toBe("short answer");
		const shown = tailText(`${"a".repeat(300)}END`, 240);
		expect(shown).toHaveLength(240);
		expect(shown.startsWith("…")).toBe(true);
		expect(shown.endsWith("END")).toBe(true);
		// whitespace is folded, so line breaks in the model's text do not waste rows
		expect(tailText("a\n\n  b\tc", 240)).toBe("a b c");
	});
});

describe("Progress with live text", () => {
	it("shows the latest model text under the running step and nothing once it is done", () => {
		const widgets: (string[] | undefined)[] = [];
		const ctx = { hasUI: true, ui: { setWidget: (_k: string, l: string[] | undefined) => widgets.push(l) } } as any;
		const bar = new Progress(ctx, "protokoll recall", undefined, 240);
		const step = bar.add("turn 18 · A (with state of work)");
		bar.start(step);
		bar.update(step, 30, false, "The upstream merge needs twelve decisions.");
		const shown = bar.lines();
		expect(shown.some((l) => l.startsWith("    │ ") && l.includes("twelve decisions"))).toBe(true);
		bar.finish(step, true);
		expect(bar.lines().some((l) => l.startsWith("    │ "))).toBe(false);
		// without tailChars nothing extra is shown (the compaction widget stays as it was)
		const plain = new Progress(ctx, "protokoll");
		const s2 = plain.add("fold");
		plain.start(s2);
		plain.update(s2, 30, false, "some text");
		expect(plain.lines().some((l) => l.startsWith("    │ "))).toBe(false);
		bar.close();
		plain.close();
	});
});
