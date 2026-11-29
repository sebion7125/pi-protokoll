import { describe, expect, it } from "vitest";
import {
	DEFAULT_CONFIG,
	findSections,
	focusNarrative,
	foldPrompt,
	hotSections,
	parseBlock,
	sectionRefs,
	stateSections,
	systemPromptSection,
	topicAutoloadMessage,
	topicAutoloadPicks,
	topicMatches,
} from "../src/core.ts";

const STATE = [
	"Goal: a procedural landscape demo in 64k.",
	"",
	"### Leaf palette",
	"- 8 colours per species in DEMO_LEAFPAL [T14]; autumn variant dropped [T16].",
	"",
	"### Terrain shader",
	"- exp2 fog chosen [T3]; normals from the height map [T5–T7].",
	"",
	"### Impostor atlas",
	"- 16 views per tree, rollback of the mip bias [T18, T19].",
].join("\n");

describe("topic sections", () => {
	it("reads turn references, ranges and lists", () => {
		expect(sectionRefs("a [T3] b [T5–T7] c [T12-14] d [T18, T19]")).toEqual([3, 5, 6, 7, 12, 13, 14, 18, 19]);
		expect(sectionRefs("no refs, [Tag] and [x]")).toEqual([]);
	});

	it("splits the state at its headings and keeps the preamble", () => {
		const { preamble, sections } = stateSections(STATE);
		expect(preamble).toBe("Goal: a procedural landscape demo in 64k.");
		expect(sections.map((s) => s.name)).toEqual(["Leaf palette", "Terrain shader", "Impostor atlas"]);
		expect(sections[1].refs).toEqual([3, 5, 6, 7]);
		expect(sections[0].text.startsWith("### Leaf palette\n")).toBe(true);
	});

	it("accepts ## headings and bold lines as headings", () => {
		const { sections } = stateSections("## Fog\nexp2\n**Sky**\nblue");
		expect(sections.map((s) => s.name)).toEqual(["Fog", "Sky"]);
	});

	it("matches topic names loosely but not on short fragments", () => {
		expect(topicMatches("Leaf palette", "leaf palette")).toBe(true);
		expect(topicMatches("Leaf palette (trees)", "leaf palette")).toBe(true);
		expect(topicMatches("Terrain shader", "terrain shaders fog")).toBe(false);
		expect(topicMatches("Build", "ui")).toBe(false);
		expect(topicMatches("Terrain shader", "terrain shader")).toBe(true);
	});
});

describe("hot and cold topics", () => {
	const { sections } = stateSections(STATE);

	it("heats sections of the recent topics, of just folded turns and the newest ones", () => {
		const byTopic = hotSections(sections, { topics: ["terrain shader"], folded: new Set() }, 0);
		expect([...byTopic]).toEqual(["Terrain shader"]);
		const byFold = hotSections(sections, { topics: [], folded: new Set([14]) }, 0);
		expect([...byFold]).toEqual(["Leaf palette"]);
		const newest = hotSections(sections, { topics: [], folded: new Set() }, 1);
		expect([...newest]).toEqual(["Impostor atlas"]);
	});

	it("shows hot sections in full and the rest as one line each", () => {
		const { text, cold } = focusNarrative(STATE, new Set(["Impostor atlas"]));
		expect(cold).toEqual(["Leaf palette", "Terrain shader"]);
		expect(text).toContain("Goal: a procedural landscape demo in 64k.");
		expect(text).toContain("16 views per tree");
		expect(text).not.toContain("### Terrain shader");
		expect(text).not.toContain("### Leaf palette");
		expect(text).toContain("- Terrain shader: exp2 fog chosen [T3]; normals from the height map [T5–T7]. [T3–T7]");
		expect(text).toContain('protocol_state("<topic>")');
	});

	it("leaves a state without headings, or without cold sections, unchanged", () => {
		expect(focusNarrative("plain text [T1]", new Set())).toEqual({ text: "plain text [T1]", cold: [] });
		const all = new Set(sections.map((s) => s.name));
		expect(focusNarrative(STATE, all)).toEqual({ text: STATE, cold: [] });
	});

	it("finds the full section of a topic", () => {
		expect(findSections(STATE, "terrain shader").map((s) => s.name)).toEqual(["Terrain shader"]);
		expect(findSections(STATE, "audio")).toEqual([]);
	});
});

describe("topic autoload", () => {
	const tags: Record<number, string[]> = { 14: ["DEMO_LEAFPAL", "Blätter", "Blattfarben"], 3: ["Nebel", "fog"] };
	const tagsOf = (n: number) => tags[n] ?? [];
	const cold = ["Leaf palette", "Terrain shader"];

	it("picks a cold topic named in the user message (heading or tags of its turns)", () => {
		const byTag = topicAutoloadPicks("die Blätter flimmern wieder", STATE, cold, tagsOf, new Set(), 2);
		// "blätter" matches a tag (1) – not enough alone
		expect(byTag).toEqual([]);
		const byTwoTags = topicAutoloadPicks("Blattfarben und Blätter flimmern", STATE, cold, tagsOf, new Set(), 2);
		expect(byTwoTags.map((p) => p.section.name)).toEqual(["Leaf palette"]);
		const byHead = topicAutoloadPicks("the leaf colours flicker", STATE, cold, tagsOf, new Set(), 2);
		expect(byHead.map((p) => p.section.name)).toEqual(["Leaf palette"]);
	});

	it("never picks hot or already loaded topics, nor anything for a short reply", () => {
		expect(topicAutoloadPicks("impostor atlas again", STATE, cold, tagsOf, new Set(), 2)).toEqual([]);
		expect(topicAutoloadPicks("leaf palette", STATE, cold, tagsOf, new Set(["Leaf palette"]), 2)).toEqual([]);
		expect(topicAutoloadPicks("ok, weiter", STATE, cold, tagsOf, new Set(), 2)).toEqual([]);
		expect(topicAutoloadPicks("leaf palette", STATE, cold, tagsOf, new Set(), 0)).toEqual([]);
	});

	it("builds a message that says newer turns take precedence", () => {
		const text = topicAutoloadMessage(findSections(STATE, "terrain shader"));
		expect(text).toContain("takes precedence");
		expect(text).toContain("### Terrain shader");
	});
});

describe("topic field and prompts", () => {
	it("reads topic lines", () => {
		expect(parseBlock("result: x\ntopic: leaf palette\ntopic: impostor atlas")?.topic).toEqual([
			"leaf palette",
			"impostor atlas",
		]);
	});

	it("asks for a topic only with topicFocus", () => {
		expect(systemPromptSection(DEFAULT_CONFIG)).not.toContain("topic:");
		expect(systemPromptSection({ ...DEFAULT_CONFIG, topicFocus: true })).toContain("topic: the subject");
	});

	it("asks the fold for one ### section per topic only with topicFocus", () => {
		expect(foldPrompt("", "[T1] x", 100)).not.toContain("### <topic name>");
		expect(foldPrompt("", "[T1] x", 100, true)).toContain("### <topic name>");
	});
});
