import { describe, expect, it } from "vitest";
import {
	extractBlock,
	hasProtocolKeys,
	hideBlocks,
	type KeyLevel,
	type ProtocolFields,
	readBlock,
} from "../src/core.js";

/**
 * Synthetic copies of the answer shapes a headless consumer really received (issue #4): a block
 * written with `|`, values that carry separators themselves, blocks that stop being readable, and
 * answers that only quote the tag. Every case goes through all three paths that have to agree —
 * `extractBlock` (what is stored), `hideBlocks` (what the TUI shows) and `readBlock` /
 * `hasProtocolKeys` (what the protocol of the turn becomes).
 */
const TAG = "protocol";
const TAGGED = `<${TAG}>`;
const END = `</${TAG}>`;

/** What a shape must produce: a readable block with these fields, or none at all. */
interface Shape {
	name: string;
	text: string;
	/** expected fields of the block, or undefined when the answer holds no readable block */
	fields?: Partial<Record<keyof ProtocolFields, string[]>>;
	level?: KeyLevel;
	/** separator name recorded for a lenient read */
	spelling?: string;
}

const block = (...lines: string[]) => `${TAGGED}\n${lines.join("\n")}\n${END}`;

const SHAPES: Shape[] = [
	{
		name: "a block written with '|'",
		text: `Fixed the parser.\n\n${block("result| read the block", "decision| keep the convention per block", "open| none")}`,
		fields: { result: ["read the block"], decision: ["keep the convention per block"], open: ["none"] },
		level: 2,
		spelling: "|",
	},
	{
		name: "values that carry separators themselves",
		text: `Notes.\n\n${block(
			"result| done",
			"open| internal/persist/event.go: finish the cap",
			"open| #general:example.org - the fork is still open",
			"open| https://example.org/a/b/issues/4",
			"tags| protocol leak, separator |, bridge",
		)}`,
		fields: {
			result: ["done"],
			open: [
				"internal/persist/event.go: finish the cap",
				"#general:example.org - the fork is still open",
				"https://example.org/a/b/issues/4",
			],
			tags: ["protocol leak, separator |, bridge"],
		},
		level: 2,
		spelling: "|",
	},
	{
		name: "a documented block",
		text: `Fixed the parser.\n\n${block("result: read the block", "decision: keep it", "open: none")}`,
		fields: { result: ["read the block"], decision: ["keep it"], open: ["none"] },
		level: 0,
	},
	{
		name: "one documented line pins the convention",
		text: `Notes.\n\n${block("result: fixed the loop", "- index = 0 was the off-by-one", "- files - see above", "open: none")}`,
		fields: {
			result: ["fixed the loop", "index = 0 was the off-by-one", "files - see above"],
			open: ["none"],
		},
		level: 0,
	},
	{
		name: "a block truncated after the key",
		text: `Work done.\n\n${TAGGED}\nresult`,
	},
	{
		name: "a block that ends in a leaked tool-call tail",
		text: `Work done.\n\n${TAGGED}\nresult\n</parameter>\n</function>\n</tool_call>`,
	},
	{
		name: "a key written with a stray bracket",
		text: `Work done.\n\n${TAGGED}\nresult>\nAdded a heartbeat, both committed.`,
	},
	{
		name: "a key without any separator",
		text: `Work done.\n\n${TAGGED}\nresult\nFound it: the 500 came from one dangling row.`,
	},
	{
		name: "an answer that only mentions the tag",
		text: "Its section asks for a `protocol` block, so write `result: …` at the end. Nothing to hide here.",
	},
	{
		name: "an answer that quotes a fenced block",
		text: `The shape is:\n\n\`\`\`markdown\n${block("result: example", "open: none")}\n\`\`\`\n\nthat is all.`,
	},
	{
		name: "an answer that quotes an indented block",
		text: "The shape is:\n\n    <protocol>\n    result: example\n    open: none\n    </protocol>\n\nthat is all.",
	},
	{
		name: "an answer that quotes a blockquote",
		text: "The shape is:\n\n> <protocol>\n> result: example\n> open: none\n> </protocol>\n\nthat is all.",
	},
];

const fieldNames = (fields: ProtocolFields) =>
	(Object.keys(fields) as (keyof ProtocolFields)[]).filter((k) => (fields[k]?.length ?? 0) > 0);

describe("answer shapes from a headless consumer", () => {
	for (const shape of SHAPES) {
		it(shape.name, () => {
			const { body, rest } = extractBlock(shape.text, TAG);
			const read = body === undefined ? undefined : readBlock(body);
			const readable = read !== undefined && hasProtocolKeys(body!);

			if (!shape.fields) {
				// no readable block: either nothing to cut, or a block that is cut but not stored
				expect(readable, `${shape.name}: must not be read as a protocol`).toBe(false);
				if (body !== undefined) expect(rest).not.toContain(TAGGED);
				return;
			}

			expect(body, `${shape.name}: block must be found`).toBeDefined();
			expect(readable, `${shape.name}: block must be readable`).toBe(true);
			expect(read!.level).toBe(shape.level);
			if (shape.spelling) expect(read!.spelling).toContain(shape.spelling);
			else expect(read!.spelling).toBeUndefined();

			const fields = read!.fields;
			const got: Partial<Record<keyof ProtocolFields, string[]>> = {};
			for (const k of fieldNames(fields)) got[k] = fields[k as keyof typeof fields];
			expect(got).toEqual(shape.fields);
			expect(fields.other).toEqual([]);

			// the answer that remains is the visible part, without the block
			expect(rest).not.toContain(TAGGED);
			const visible = shape.text.slice(0, shape.text.indexOf(TAGGED)).trimEnd();
			expect(rest).toBe(visible);
		});
	}

	it("extraction and hiding never disagree about there being a block", () => {
		for (const shape of SHAPES) {
			const found = extractBlock(shape.text, TAG).body !== undefined;
			const hidden = hideBlocks(shape.text, TAG, false) !== shape.text;
			expect(hidden, `${shape.name}: hideBlocks and extractBlock disagree`).toBe(found);
		}
	});

	it("nothing that is not a block ever loses a character", () => {
		const quoted = SHAPES.filter((s) => !s.text.includes(TAGGED) || s.name.startsWith("an answer that quotes"));
		expect(quoted.length).toBeGreaterThanOrEqual(4);
		for (const shape of quoted) {
			expect(hideBlocks(shape.text, TAG, false)).toBe(shape.text);
			expect(extractBlock(shape.text, TAG).body).toBeUndefined();
		}
	});
});
