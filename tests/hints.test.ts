import { describe, expect, it } from "vitest";
import {
	collectDeadEnds,
	collectHintStats,
	collectProtocols,
	collectTurns,
	HINT_MESSAGE,
	hintTurns,
	laterOnSameSubject,
	outdatedNote,
	type PlainEntry,
	PROTOCOL_ENTRY,
	suppressedFor,
} from "../src/core.ts";

/** A branch of turns, each with a protocol carrying the given fields. */
function session(specs: { user: string; fields: Record<string, string[]> }[]): PlainEntry[] {
	const branch: PlainEntry[] = [];
	specs.forEach((s, i) => {
		const id = `u${i + 1}`;
		branch.push({ id, type: "message", message: { role: "user", content: s.user } });
		branch.push({
			id: `a${i + 1}`,
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
		});
		branch.push({
			id: `p${i + 1}`,
			type: "custom",
			customType: PROTOCOL_ENTRY,
			data: {
				version: 1,
				userEntryId: id,
				turn: i + 1,
				source: "inline",
				fields: { result: [], decision: [], files: [], open: [], rule: [], revoke: [], other: [], ...s.fields },
			},
		});
	});
	return branch;
}

const SPECS: { user: string; fields: Record<string, string[]> }[] = [
	{
		user: "Nebel bitte exponentiell",
		fields: { result: ["fog exp2 added"], tags: ["fog, Nebel, exp2"], topic: ["terrain fog"] },
	},
	{
		user: "Blätter einfärben",
		fields: { result: ["leaf palette with 8 colours"], tags: ["DEMO_LEAFPAL, Blätter, palette"] },
	},
	{ user: "Nebel dichter", fields: { result: ["fog density 0.03"], tags: ["fog, density"], topic: ["terrain fog"] } },
	{
		user: "Blattpalette Herbst",
		fields: { result: ["autumn palette dropped"], tags: ["DEMO_LEAFPAL, palette, Herbst"] },
	},
	{ user: "Himmel blau", fields: { result: ["sky gradient"], tags: ["sky"] } },
];

describe("later turns on the same subject", () => {
	const branch = session(SPECS);
	const turns = collectTurns(branch);
	const protocols = collectProtocols(branch);

	it("finds later turns with the same topic or two shared tags", () => {
		expect(laterOnSameSubject(turns[0], turns, protocols)).toEqual([3]);
		expect(laterOnSameSubject(turns[1], turns, protocols)).toEqual([4]);
		expect(laterOnSameSubject(turns[4], turns, protocols)).toEqual([]);
		expect(laterOnSameSubject(turns[2], turns, protocols)).toEqual([]);
	});

	it("words the note, or none", () => {
		expect(outdatedNote([3, 7])).toContain("T3, T7");
		expect(outdatedNote([3, 7])).toContain("may be outdated");
		expect(outdatedNote([])).toBe("");
	});
});

describe("lookup hints", () => {
	const branch = session(SPECS);
	const turns = collectTurns(branch);
	const protocols = collectProtocols(branch);
	const all = new Set([1, 2, 3, 4, 5]);

	it("needs two distinct words of the message in a turn", () => {
		const hits = hintTurns("der Nebel soll exponentiell bleiben", turns, protocols, all, new Set(), 3);
		expect(hits.map((h) => h.turn.number)).toEqual([1]);
		expect(hintTurns("Nebel", turns, protocols, all, new Set(), 3)).toEqual([]);
		expect(hintTurns("ok, weiter so", turns, protocols, all, new Set(), 3)).toEqual([]);
	});

	it("only suggests eligible turns that were not suggested before, at most max", () => {
		const q = "die palette mit DEMO_LEAFPAL";
		expect(hintTurns(q, turns, protocols, all, new Set(), 3).map((h) => h.turn.number)).toEqual([4, 2]);
		expect(hintTurns(q, turns, protocols, new Set([2]), new Set(), 3).map((h) => h.turn.number)).toEqual([2]);
		expect(hintTurns(q, turns, protocols, all, new Set([4]), 3).map((h) => h.turn.number)).toEqual([2]);
		expect(hintTurns(q, turns, protocols, all, new Set(), 1)).toHaveLength(1);
	});

	it("ignores words that most candidate turns share", () => {
		const many = session(
			Array.from({ length: 12 }, (_, i) => ({
				user: i === 3 ? "shader Nebel exponentiell" : `shader demo step ${i}`,
				fields: { result: [`r${i}`], tags: [i === 3 ? "fog" : `t${i}`] },
			})),
		);
		const t = collectTurns(many);
		const p = collectProtocols(many);
		const all = new Set(t.map((x) => x.number));
		// "shader" and "demo" are in every turn: only "nebel" and "exponentiell" decide
		expect(hintTurns("shader demo", t, p, all, new Set(), 3)).toEqual([]);
		expect(hintTurns("shader demo Nebel exponentiell", t, p, all, new Set(), 3).map((h) => h.turn.number)).toEqual([
			4,
		]);
	});

	it("counts suggested turns and those read in the same turn", () => {
		const b = session(SPECS);
		b.push({ id: "u6", type: "message", message: { role: "user", content: "palette again" } });
		b.push({
			id: "h6",
			type: "custom_message",
			customType: HINT_MESSAGE,
			content: "…",
			details: { turns: [2, 4] },
		} as PlainEntry);
		b.push({
			id: "a6",
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "protocol_read", arguments: { turns: "4" } }],
				stopReason: "toolUse",
			},
		});
		expect(collectHintStats(b)).toEqual({ hinted: 2, read: 1, topicsLoaded: 0, unhelpful: 0 });
	});
});

describe("dead ends", () => {
	const specs = [
		...SPECS,
		{
			user: "warum flackert der Nebel am Horizont",
			fields: { result: ["fog banding fixed"], unhelpful: ["T1, Terrain fog"] },
		},
	];
	const branch = session(specs);
	const turns = collectTurns(branch);
	const protocols = collectProtocols(branch);

	it("reads turn numbers and topic names from unhelpful", () => {
		const d = collectDeadEnds(turns, protocols);
		expect(d).toHaveLength(1);
		expect([...d[0].turns]).toEqual([1]);
		expect(d[0].topics).toEqual(["Terrain fog"]);
	});

	it("suppresses them only for a similar message", () => {
		const d = collectDeadEnds(turns, protocols);
		expect([...suppressedFor("flackert der Nebel am Horizont noch", d).turns]).toEqual([1]);
		expect(suppressedFor("Nebel exponentiell machen", d).turns.size).toBe(0);
	});

	it("counts them in the stats", () => {
		expect(collectHintStats(branch).unhelpful).toBe(2);
	});
});
