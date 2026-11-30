#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Compaction numbers of every Pi session on this machine, without opening Pi.
 *
 *   scripts/session-stats.ts [sessions-dir] [--top N] [--min-turns N]
 *   scripts/session-stats.ts --file <session.jsonl>     full /protokoll stats report of one session
 *
 * sessions-dir defaults to ~/.pi/agent/sessions. The branch of a session is the path from its
 * last entry back to the root (the leaf Pi resumes at, unless you navigated away in the tree).
 * Read-only: nothing is written.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
	type PlainEntry,
	phaseLines,
	sessionStats,
	statsTable,
	statsTotalsLines,
	STATS_LEGEND,
} from "../src/core.ts";

function jsonlFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		const st = statSync(path);
		if (st.isDirectory()) out.push(...jsonlFiles(path));
		else if (name.endsWith(".jsonl")) out.push(path);
	}
	return out;
}

/** The entries of the session file on the path from its last entry back to the root. */
function branchOf(file: string): PlainEntry[] {
	const entries: PlainEntry[] = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const e = JSON.parse(line) as PlainEntry & { parentId?: string | null };
			if (typeof e.id === "string") entries.push(e);
		} catch {
			// a line cut off while Pi was writing: skip it
		}
	}
	const byId = new Map(entries.map((e) => [e.id, e as PlainEntry & { parentId?: string | null }]));
	const path: PlainEntry[] = [];
	let cur = entries[entries.length - 1] as (PlainEntry & { parentId?: string | null }) | undefined;
	const seen = new Set<string>();
	while (cur && !seen.has(cur.id)) {
		seen.add(cur.id);
		path.push(cur);
		cur = cur.parentId ? byId.get(cur.parentId) : undefined;
	}
	return path.reverse();
}

function duration(ms: number | undefined): string {
	if (typeof ms !== "number") return "–";
	const s = Math.round(ms / 1000);
	return s >= 60 ? `${Math.floor(s / 60)} m ${s % 60} s` : `${s} s`;
}

function main(): void {
	const args = process.argv.slice(2);
	const opt = (name: string): string | undefined => {
		const i = args.indexOf(`--${name}`);
		return i >= 0 ? args[i + 1] : undefined;
	};

	const one = opt("file");
	if (one) {
		const stats = sessionStats(branchOf(one));
		console.log(
			[`# ${basename(one)}`, "", ...statsTable(stats), "", ...statsTotalsLines(stats), "", "Legend:", ...STATS_LEGEND.map((l) => `  ${l}`)].join(
				"\n",
			),
		);
		return;
	}

	const values = new Set(["--top", "--min-turns"].map((f) => args.indexOf(f) + 1).filter((i) => i > 0));
	const dir = args.find((a, i) => !a.startsWith("--") && !values.has(i)) ?? join(homedir(), ".pi", "agent", "sessions");
	const top = Number.parseInt(opt("top") ?? "10", 10);
	const minTurns = Number.parseInt(opt("min-turns") ?? "50", 10);

	let files: string[];
	try {
		files = jsonlFiles(dir);
	} catch (error) {
		console.error(`cannot read ${dir}: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
		return;
	}

	const rows = files
		.map((file) => {
			try {
				return { file, stats: sessionStats(branchOf(file)) };
			} catch (error) {
				console.error(`skipped ${file}: ${error instanceof Error ? error.message : String(error)}`);
				return undefined;
			}
		})
		.filter((r): r is NonNullable<typeof r> => !!r && r.stats.totals.turns >= minTurns && r.stats.rows.length > 0)
		.sort((a, b) => b.stats.totals.turns - a.stats.totals.turns)
		.slice(0, top);

	if (!rows.length) {
		console.log(`no session with at least ${minTurns} turns and a compaction under ${dir}`);
		return;
	}
	console.log(`${rows.length} longest sessions with compactions under ${dir} (at least ${minTurns} turns):\n`);
	for (const { file, stats } of rows) {
		const t = stats.totals;
		const last = stats.rows[stats.rows.length - 1];
		const lastTook = stats.rows.slice(-5).map((r) => duration(r.durationMs));
		console.log(`${file}`);
		console.log(
			`  ${t.turns} turns, ${stats.rows.length} compactions (protokoll ${t.protokoll}, Pi ${t.pi}), last ${last.timestamp ?? "–"}`,
		);
		console.log(
			`  took: median ${duration(t.medians.durationMs)}, max ${duration(t.maxima.durationMs)}; last five: ${lastTook.join(", ")}`,
		);
		for (const line of phaseLines(stats.rows)) console.log(`  ${line}`);
		console.log("");
	}
	console.log("Full table of one session: scripts/session-stats.ts --file <path>");
}

main();
