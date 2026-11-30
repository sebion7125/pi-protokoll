import { describe, expect, it } from "vitest";
import {
	type CompactionStatsRow,
	foldTargetTokens,
	INITIAL_OVERSHOOT,
	nextOvershoot,
	phaseLines,
	phaseTimes,
} from "../src/core.ts";

describe("time per phase of a compaction", () => {
	const steps = [
		{ label: "turn 41: write protocol from the transcript", state: "ok" as const, ms: 20_000 },
		{ label: "update state of work: turns 30–33", state: "ok" as const, ms: 60_000, textChars: 8000 },
		{
			label: "update state of work (part 2/2): turns 34 · shorten",
			state: "ok" as const,
			ms: 30_000,
			textChars: 4000,
		},
		{
			label: "review rules and open items",
			state: "ok" as const,
			ms: 180_000,
			textChars: 800,
			thinkingChars: 24_000,
		},
	];

	it("sorts the steps into state of work, review and the rest", () => {
		expect(phaseTimes(steps)).toEqual({
			stateMs: 90_000,
			reviewMs: 180_000,
			otherMs: 20_000,
			stateText: 12_000,
			reviewText: 800,
			reviewThinking: 24_000,
		});
		expect(phaseTimes(undefined)).toBeUndefined();
		expect(phaseTimes([])).toBeUndefined();
	});

	it("prints the medians, and the model output where it was recorded", () => {
		const rows: CompactionStatsRow[] = [
			{ number: 1, by: "protokoll", phases: phaseTimes(steps) },
			{ number: 2, by: "Pi" },
		];
		const lines = phaseLines(rows);
		expect(lines[0]).toBe("took by phase (median of 1): state of work 1 m 30 s, review 3 m 0 s, other 20 s");
		expect(lines[1]).toContain("state of work 3,000 answer + – thinking tokens");
		expect(lines[1]).toContain("review 200 answer + 6,000 thinking tokens");
		// entries of older versions have times but no characters
		const old = phaseLines([
			{
				number: 1,
				by: "protokoll",
				phases: phaseTimes([{ label: "review rules and open items", state: "ok", ms: 5000 }]),
			},
		]);
		expect(old).toHaveLength(1);
		expect(phaseLines([{ number: 1, by: "Pi" }])).toEqual([]);
	});
});

describe("fold length target that follows the model", () => {
	it("is generous before anything was measured", () => {
		expect(INITIAL_OVERSHOOT).toBe(1.5);
		expect(foldTargetTokens(1000, undefined)).toBe(600);
	});

	it("aims at 90 % of the limit divided by the overshoot, never above 90 %", () => {
		expect(foldTargetTokens(1000, 1)).toBe(900);
		expect(foldTargetTokens(1000, 0.8)).toBe(900);
		expect(foldTargetTokens(1000, 1.2)).toBe(750);
		// extreme values are clamped
		expect(foldTargetTokens(1000, 9)).toBe(360);
	});

	it("smooths the measurements: half old, half new", () => {
		expect(nextOvershoot(undefined, 900, 600)).toBe(1.5);
		expect(nextOvershoot(1.5, 600, 600)).toBe(1.25);
		// a model writing shorter than asked relaxes the target again
		expect(nextOvershoot(1.25, 450, 600)).toBe(1);
		expect(nextOvershoot(1.2, 0, 600)).toBe(1.2);
	});
});
