#!/usr/bin/env node
// Minimal OpenAI-compatible chat endpoint for scripts/e2e.sh: a fixed answer, with a protocol block
// only when the request asks for one (the section in the system prompt, or the extension's own
// protocol request). Usage: stub-model.mjs <port> <request-log>
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const [port, log] = process.argv.slice(2);
const plain = "Done.";
const text =
	"Done.\n\n<protocol>\nresult: answered the test prompt\nindex: test prompt answered\ntags: e2e, stub\nopen: none\n</protocol>";
const topicState = [
	"Goal: e2e.",
	"### Alpha topic",
	"- alpha works [T1].",
	"### Beta topic",
	"- beta works [T2].",
	"### Gamma topic",
	"- gamma works [T3].",
	"### Delta topic",
	"- delta works [T4].",
].join("\n");
const chunk = (delta, finish) =>
	`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`;

createServer((req, res) => {
	let body = "";
	req.on("data", (c) => {
		body += c;
	});
	req.on("end", () => {
		appendFileSync(log, `${body}\n`);
		res.writeHead(200, { "content-type": "text/event-stream" });
		const asked = body.includes("append a protocol block") || body.includes("Output only the <protocol> block");
		// topic focus: protocols name a topic, the state of work comes in ### sections
		const topicFold = body.includes("### <topic name>");
		const withTopic = asked && body.includes("topic: the subject");
		const answer = topicFold
			? topicState
			: withTopic
				? text.replace("open: none", "open: none\ntopic: stub topic")
				: asked
					? text
					: plain;
		res.write(chunk({ role: "assistant", content: answer }));
		res.write(chunk({}, "stop"));
		res.end("data: [DONE]\n\n");
	});
}).listen(Number(port), "127.0.0.1");
