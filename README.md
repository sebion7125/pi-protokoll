# pi-protokoll

![What one model request is made of after each of 24 compactions in a real 12-day session](https://raw.githubusercontent.com/sebion7125/pi-protokoll/main/docs/preview.png)

A [Pi](https://pi.dev) extension that makes very long sessions possible with local models:
the model writes a short protocol at the end of every turn, and compaction builds a bounded,
tiered summary from those protocols instead of re-reading and summarizing the whole history.

*Deutsche Fassung: [README.de.md](README.de.md)*

## Why

Pi's built-in compaction sends the old history to the model and waits while it writes a
summary. With a local model that is slow (minutes on a long session), and the summary is
written after the fact from an overfull context.

Here the expensive part happens while working: each final answer ends with a protocol block,
written while the model still has the full turn in view. At compaction time almost everything
is ready; code assembles the summary and the model only updates a short overview.

Measured in one session with Qwen3.x on a local OpenAI-compatible server (2× RTX 3090,
262k context window):

- 22 compactions over 118 turns, each about **213,000 → 35,000 tokens in about 30 s**
- resuming the session reads about 36,000–44,000 tokens
- every earlier turn stays reachable through tools

In the 12-day session shown in the chart above, also with a local Qwen model, a cut takes the context
from about 213,000 tokens to a median of about 67,000 in the next request; about 38,000 of those are the
summary, the rest is the system prompt and what stays word for word. Between cuts the server's prefix (KV) cache holds: in the
median request 99.8 % of the prompt tokens came from it. The request right after a cut has only the system
prompt cached and re-reads about 62,000 tokens once. What the extension saves is the re-summarization
pass, not that re-read.

Practical example: [64kdemo](https://github.com/sebion7125/64kdemo), a procedural forest landscape in C and OpenGL, with screenshots, a camera flight and the story of how it came about. Its first ten sessions ran without the extension and kept ending in context poisoning; with the extension, from the tree system on, it stayed a single session, the one measured above.

## How it works

A *turn* is one agent run: your message with all tool rounds up to the final answer.
Messages you send while the model is working belong to the running turn. Answers a question tool
delivers as a `custom_message` (the user's own input through a package, such as pi-web's `ask_user`)
start the turn that works with them, and their text is kept verbatim with `keepUserMessages`.

1. **Answer done.** By default (`inline: false`) the model never sees anything about the protocol
   while it works. After its final answer the extension sends one extra request: the unchanged chat
   context plus one instruction carrying the format (`result`, `decision`, `files`, `open`, `rule`,
   `revoke`, `index`, `tags`). The request starts like the one just run, so a prefix cache only reads
   the new tokens, and it runs while you read the answer. If the model ignores it, the block is written
   from the turn's transcript right away. Only the block is kept, not the exchange.
2. **Or inline** (`inline: true`). A fixed section in the system prompt asks the model to end every
   final answer with a `<protocol>` block. The text never changes, so the prefix cache stays valid. The
   block is cut out of the answer and stored; a missing one is asked for as in step 1. This saves the
   extra request whenever the model complies – in two long sessions with a local Qwen that was one turn in
   eight, which is why it is no longer the default. Either way the protocol is shown collapsed
   (`▸ protocol turn 7: …`), a tag quoted in code, a blockquote or a sentence is left alone, and the
   extension numbers the turns, not the model. Keys are read in steps, from the documented
   `key: value` to lenient spellings (see `/protokoll stats`).
3. **The system prompt** gets one fixed section in both modes (`session_context`): the session is
   compacted from protocols and can run almost indefinitely, the model has no readout of its context
   fill level (see *Known limits*), and once older turns are compacted it should look up a value,
   decision, rule or wording that is no longer visible in full with the lookup tools instead of
   guessing. The text never changes within a session.
4. **Turn interrupted** (Esc, error, output limit). Your next message goes out right away. The
   interrupted turn gets its protocol at the next compaction (`interruptedProtocol: "compaction"`) or at
   the end of the next turn (`"next-turn"`), in both cases from the chat context **up to and including
   that turn** plus one instruction, so the model sees what it saw then and nothing later. Several such
   turns go newest first: each request is a prefix of the one before, so all of them come from the cache.
   Tool calls the model makes out of habit are answered with "tools unavailable" and not executed. If
   that fails, a second attempt works from the turn's transcript.
5. **Compaction.** Pi triggers it as usual. The summary has tiers, each with a hard limit:

   | Tier | Content | Limit |
   |---|---|---|
   | verbatim | the last turns as they are | `keepRecentTurns`, at most `keepRecentPercent` % of the window |
   | detail | the next older turns: **your message verbatim** + protocol; pinned turns in full; turns without protocol as a shortened transcript | `detailMaxTokens` |
   | status | everything older | `statusMaxTokens` |

   The **status** consists of:
   - an **index**, one line per older turn: the `index` line the model wrote with that
     turn. Code assembles it again at every compaction from the stored protocols, so it cannot
     drift. When it no longer fits, the oldest turns are grouped into range lines built from
     their `tags` (`[T1–T20] leaf palette (T14, T16); DEMO_LEAFPAL (T14); impostor atlas (T18–T19)`);
   - the active **rules** (`rule` minus `revoke`), **open items** and **files touched**, all
     taken from the protocols by code;
   - a **state of work**, the only part the model rewrites: it gets the previous state and the
     protocols of the turns now leaving the detail tier. Long backlogs are folded in chunks of
     `foldChunkTokens`.

   A **review** step lets the model clean up rules and open items. It can only choose entries by
   number (`RULES: R1, R4`), so it cannot reword or invent anything.

   If anything fails, or the result would not free enough space, the extension steps back and
   Pi compacts in its own way. The chat never blocks.

6. **Lookup tools** for the model:
   - `protocol_read("12, 40-44")` returns the full stored protocols plus your message,
   - `protocol_search(query)` finds turns by keywords (tags count double),
   - `protocol_turn(n)` returns the original transcript of one turn,
   - `protocol_state(topic)` returns one topic of the state of work in full (only with `topicFocus`).

7. **Switching inside a session.** `/protokoll off` leaves the system prompt and the tool list
   byte-identical and inserts one message at the current position that withdraws the rules; the
   three `protocol_*` tools stay declared and answer `pi-protokoll is disabled`. That is what keeps
   the server's prefix cache. `/protokoll on` brings it back: the section is still in the prompt, so
   a short note applies it again. A session that ran without protokoll from the start never had the
   section in its prefix – enabling does not add it there either, it brings the rules once as a
   message, so the prefix stays untouched. Older turns have no protocols and are compacted as
   shortened transcripts; `/protokoll repair` writes theirs.
   The hard variant `/protokoll off --strip` really removes the section and unregisters the tools;
   the next request then reads the whole context again (once). Pi copies the system message of the
   branch onto the compaction entry, so the prompt (section included) outlives a compaction while a
   note can be cut away by it. At the first settle boundary after a compaction the extension retires
   notes that now contradict the state (`context_edit` with an empty replacement); if a needed
   withdrawal was cut away, the section leaves the prompt instead.

Progress is shown above the editor during compaction and backfills. Afterwards a widget shows
the new context size; it stays until the next message, because Pi redraws the chat after
compaction.

Every compaction additionally stores its own status entry (`protokoll-compact`): how it ended,
how long it took in total, the time of every step and the notification lines of the pass. The
duration is therefore readable long after the widget is gone – in the console and in anything
that renders session entries, a web view for example. `/protokoll export` lists the time of
every compaction.

While a pass runs, every step is also published on Pi's shared extension bus (channel
`pi-protokoll:progress`, see `ProgressEvent` in `src/core.ts`), so another extension can show the
running steps live. Each report carries the whole run: for every step its state, its own time, how
many characters the model has sent and whether it is thinking or writing — the same status the
console widget shows. Those lines are never stored in the session — one status entry per pass stays
the record.

## Install

```bash
pi install git:github.com/sebion7125/pi-protokoll
```

or from a local checkout:

```bash
pi install ./pi-protokoll
```

Restart Pi (or `/reload`) and run `/protokoll status`.

Configuration is optional. Copy `protokoll.example.json` to `~/.pi/agent/protokoll.json` and
adjust it; a project can override values in `<project>/.pi/protokoll.json`.

**Upgrading from the manual install** (`~/.pi/agent/extensions/protokoll/`): delete that folder,
otherwise the extension loads twice. Your `protokoll.json` and all session data stay as they are.

## Requirements and scope

- Pi ≥ 1.1. Used daily with 1.1.0; typechecked, unit-tested and run end to end (stub model) with 1.4.0.
- Built and tested with **local models behind an OpenAI-compatible server** (Qwen3.x).
  Thinking levels for the extension's own requests are written directly into the request
  (`reasoning_effort`, `chat_template_kwargs.enable_thinking`). This works for that kind of
  server only.
- Other providers and models are **untested**. The extension should work with any model that
  follows the block format, but cache behaviour and thinking control may differ.

## Commands

| Command | Effect |
|---|---|
| `/protokoll` or `/protokoll status` | state, turns, protocols, pinned turns, coverage of the state of work, compaction count |
| `/protokoll show` | preview of the summary (no model call; turns not yet folded appear as single lines) |
| `/protokoll export [file]` | the same as a Markdown file, plus a diagnostics part: effective configuration, all compactions, the stored state with reviewed rules, a table of all turns and all protocols in full |
| `/protokoll stats [--file <path>]` | numbers per compaction: what the context held before the cut, what the next request carried afterwards (system prompt, summary, turns kept word for word), how long the pass took and how that time splits into writing the state of work, the review of rules and open items and the rest (with the model's output in tokens, answer and thinking apart, for passes of this version), the turn counts, plus session totals, the prompt-cache reads and how often the model looked into earlier turns itself (`protocol_search`, `protocol_read`, `protocol_turn`, per tool, with failed calls); `--file` writes the whole table as Markdown and lists every lookup with its turn and arguments |
| `/protokoll recall [n] [--tools] [--fold] [--seed N] [--file <path>]` | measures what the summary still knows: takes n turns that left the context and are no longer quoted in the detail tier of the summary – there the protocol stands word for word, so asking would test nothing – (default 5, at most 20, spread evenly over the session), asks what their result or decision was – once against the summary as it stands (A) and once with the state of work removed (B) – and a judge request rates each answer against what the protocol recorded: correct, partial, unknown or wrong (wrong = asserts something that does not match, worse than not knowing). Without `--tools` the requests carry no tools, so only what the summary itself holds can answer (an answer that tries to call a lookup tool anyway counts as lookup); with `--tools` the model has `protocol_search`, `protocol_read` and `protocol_turn`, as in a real session, and the report counts its lookups |
| `/protokoll pin N` / `unpin N` | keep turn N verbatim at compaction |
| `/protokoll on` / `off` | enable or disable for this session. `off` keeps prompt and tool list byte-identical and withdraws the rules with one message (prefix cache stays); the protocol tools answer `pi-protokoll is disabled` |
| `/protokoll off --strip` | hard off: the section leaves the system prompt and the protocol tools are unregistered, so the next request reads the whole context again (once). Needs no withdrawal message |
| `/protokoll reload` | reread `protokoll.json` |
| `/protokoll rebuild` | rebuild the state of work from all protocols at the next compaction instead of updating it (against drift; takes longer) |
| `/protokoll recall --make-questions [N] [--abstain K] [--update K] [--seed N] [--file <path>]` | lets the model write a question set from this session and saves it as Markdown to curate (default `protokoll-questions.md`): N fact questions (default 40) about turns that left the context, asked the way the user would ask, with a reference answer – questions that give their answer away (a number or identifier of the answer in the question) are dropped; K abstain questions (default N/5) about things right next to the session's topics that were never discussed – the right answer is "not in this session", and each carries the closest keyword-search hit for the curator; K update questions (default N/5) about something that changed during the session (a revoked or restated rule, a result that replaced an earlier one, confirmed by the model) – only the newer state is right. Nothing in the session changes |
| `/protokoll recall --questions <file> [--no-tools] [--fold] [--reuse <results.md>] [--judge-twice] [--file <path>]` | asks a (curated, frozen) question set against A and B – with the lookup tools unless `--no-tools` – and lets a judge rate every answer by kind. The report (default `<file>.results.md`) gives the correct rate per kind with its 95 % Wilson interval, the paired McNemar test between A and B, all verdicts, and with tools how many correct and wrong answers came with or without a lookup (wrong without looking up = made up); it also says where the asked turns were at run time (index/state of work, detail tier, still verbatim). `--reuse` takes the answers of an earlier report for every question whose text is unchanged and only judges them again (after correcting reference answers); `--judge-twice` asks the judge twice per answer and reports how often it agrees with itself |
| `/protokoll repair` | bring an older session up to date: turns without protocol get one from their transcript, protocols without `index`/`tags` get both (8 turns per request), then compacts with a rebuild. Never replaces what the model wrote itself; running it again continues where it stopped |

The stats table separates the two "after compaction" numbers that are often mixed up: `summary` is
only the text the compaction wrote, `after total` is everything the next request carries (system
prompt + summary + turns kept word for word). Both are estimates at 4 characters per token, the same
estimate Pi uses. A compaction from an older version shows `–`, because those numbers were not
stored then; nothing is guessed.

Recall says the number of model calls before it starts: `n` items × 2 contexts, plus one judge call
per answer, plus up to six lookup rounds per answer with `--tools`. It uses the stored state of work
unless `--fold` asks for a fresh fold, and writes one `protokoll-recall` entry so later runs are comparable –
nothing else in the session changes. The same arguments pick the same turns again (`--seed` rotates
the list first).

Plain `recall` quotes the user's own message, so it measures whether the model finds a turn again.
A question set measures what it knows: the questions stay the same from version to version, so the
numbers become comparable, and their size decides how much they can say – with 10 questions and 8
correct the 95 % interval still runs from 49 % to 94 %; about 250 questions per condition narrow it
to ±5 points around 80 %. `recall --questions` has no item limit for that reason. The intervals hold
for the question set and the session they come from; a judge that is systematically too strict or
too lenient is not covered by them, so read a sample of the verdicts yourself.

The German command names of earlier versions (`zeigen`, `anheften`, `lösen`, `an`, `aus`,
`neu-laden`, `stand-neu`, `heilen`) still work.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | master switch (per session: `/protokoll on\|off`) |
| `tag` | `"protocol"` | name of the block |
| `maxWords` | `250` | length guide for the block in the system prompt (changing it invalidates the prefix cache once) |
| `strip` | `true` | remove the block from the stored answer |
| `inline` | `false` | `false`: nothing about the protocol goes into the system prompt; after every final answer one extra request (the unchanged chat context plus one instruction carrying the format) asks for the block. Costs one request per turn, which a prefix cache answers by reading only the new tokens. `true`: the system prompt asks the model to end each final answer with the block, and a request follows only when it is missing – worth it for models that reliably comply. Switching the mode in a running session changes the prompt once (prefix cache miss). Default until 0.9.14 was `true` |
| `followUp` | `true` | ask for a missing block right away (always on when `inline` is `false`) |
| `followUpReasoning` | `"off"` | thinking level of requests **without** chat context (transcript backfill, state of work, index repair). Requests that repeat the chat context always use the chat's level, otherwise the prefix cache misses |
| `consolidateReasoning` | `"low"` | thinking level of the review; comparing each rule with the later ones works much better with some thinking |
| `followUpMaxTokens` | `16384` | output limit of requests with chat context; thinking counts against it |
| `followUpTimeoutMs` | `600000` | time limit per request with chat context |
| `auxiliaryModel` | `""` | model for the extension's own requests as `"provider/model"`; empty uses the session model. Never changes the model of the normal chat |
| `compaction` | `"protocol"` | `"default"` leaves compaction entirely to Pi |
| `consolidate` | `true` | run the review of rules and open items |
| `consolidateEvery` | `1` | run the review only on every n-th compaction of this extension; in between, new rules and open items are added unreviewed and the next review sees them all. The review thinks (`consolidateReasoning`) and its lists grow with the session, so in long sessions it can take most of a compaction – `/protokoll stats` shows how much |
| `stateOfWork` | `true` | `false`: no state of work, so no fold requests at compaction (the slowest step) and nothing the model rewrites. The index takes the status budget the text would have had and keeps single lines for more turns; older turns stay reachable through the index and the lookup tools. Earlier summaries written by Pi itself are not merged then. Switching it back on folds the turns that left the detail tier in the meantime |
| `topicFocus` | `false` | experimental, needs `stateOfWork`: every protocol names its topic (`topic:`), the state of work is written as one `###` section per topic, and the summary shows only the topics of the recent turns in full; every other topic gets one line. `protocol_state` returns any topic in full. The choice is made at compaction only, so the summary does not change in between (prefix cache). See [Topic focus](#topic-focus-experimental) |
| `topicAutoload` | `false` | with `topicFocus`: a message of yours that names a topic shown as one line gets that topic's full state as a message right after it (append-only, the prefix cache stays valid); each topic at most once between two compactions |
| `topicAutoloadMax` | `2` | at most this many topics per message |
| `lookupHints` | `false` | experimental: a message of yours that matches turns no longer in the context (older than the detail tier) gets one line per such turn as a message after it; the model decides whether to read them. Append-only, each turn at most once between two compactions. See [Lookup hints](#lookup-hints-experimental) |
| `lookupHintsMax` | `3` | at most this many turns per message |
| `outdatedNotes` | `true` | `protocol_read`, `protocol_search` and lookup hints name later turns on the same subject (same `topic:`, or at least two shared tags), so an overtaken protocol is not taken for the current state |
| `keepRecentTurns` | `3` | keep this many last turns verbatim … |
| `keepRecentPercent` | `10` | … but at most this share of the context window |
| `keepUserMessages` | `true` | your messages verbatim in the detail tier, including the answers a question tool delivered as `custom_message` |
| `userMessageMaxChars` | `4000` | longer messages (pasted logs) are shortened there |
| `lookupTool` | `true` | offer `protocol_turn` and `protocol_read`; like `protocol_search` they are declared only once the session holds a compaction, because before that every turn is still in the context |
| `lookupMaxTokens` | `8000` | output limit of those tools |
| `pinnedMaxTokens` | `8000` | size limit per pinned turn |
| `digestMaxTokens` | `1500` | size limit per turn without protocol |
| `detailMaxTokens` | `30000` | hard limit of the detail tier |
| `statusMaxTokens` | `8000` | hard limit of the status (at least 800): index ≤ 35 %, rules ≤ 25 %, open items ≤ 15 %, files ≤ 5 %; the state of work gets what they leave, at least 20 %. The length target the model gets follows what it actually writes: generous before anything is measured (60 % of the state's share), then set from the measured overshoot of the previous folds so the answer lands at about 90 % without a shortening pass. Too long a state is shortened once evenly, then cut in the middle, never at the end |
| `foldChunkTokens` | `12000` | input size per call when folding turns into the state |
| `searchTool` | `true` | offer `protocol_search` |
| `searchMaxResults` | `10` | maximum hits |
| `backfill` | `true` | write protocols of interrupted turns |
| `interruptedProtocol` | `"compaction"` | when an interrupted turn gets its protocol: `"compaction"` at the next compaction (the cache is rebuilt there anyway), `"next-turn"` at the end of the following turn while its answer is read. On an engine whose cache follows only the last request (llama.cpp with one slot), `"next-turn"` makes the prompt after it read the newest turn again. Until then the turn stays in the context in full and counts as "without protocol" in `/protokoll status` |
| `backfillMaxPerCompaction` | `8` | at most this many backfills per compaction |
| `backfillTranscriptTokens` | `12000` | transcript size per backfill (at least 2000) |
| `backfillMaxTokens` | `4096` | output limit per backfill |

The whole summary is at most about `detailMaxTokens + statusMaxTokens + 400` tokens, about
38,000 with the defaults.

**When** to compact is still Pi's decision: `context > contextWindow − compaction.reserveTokens`
(`~/.pi/agent/settings.json`). Make sure `contextWindow` in `models.json` matches your server.

### Topic focus (experimental)

With `"topicFocus": true` the state of work is kept per topic. Each protocol gets a `topic:` line (a
short name the model reuses for every turn on the same subject), and the fold writes one section per
topic under a `### <topic>` heading. At compaction, sections are shown in full when they were just
written (they mention a turn folded in this pass), when their heading names a topic of the turns in the
detail tier or kept verbatim, and the two with the newest turn references in any case. All other topics
appear as one line under "Other topics" with their turn range; `protocol_state("<topic>")` returns
such a topic in full. The state itself is stored complete, only the summary is shortened.

With `"topicAutoload": true` as well, a user message is compared with the topics that are shown as one
line: a word of the message that matches the heading counts 2, one that matches a tag or topic of a
turn the section mentions counts 1, and a topic needs 2. Up to `topicAutoloadMax` such topics are added
as a message after your message, marked as the state of the last compaction (newer turns take
precedence). The message stays in the session, so nothing earlier in the context changes; a topic is
loaded at most once until the next compaction.

Both are off by default and not yet measured; compare with `/protokoll recall` before relying on them.

### Lookup hints (experimental)

With `"lookupHints": true`, every message you send is compared with the turns that are no longer in the
context: older than the detail tier of the last compaction, not pinned. A turn needs at least two
distinct words of your message (3 letters or more; the same first 5 letters count as a match) in its
user message, protocol or index line; words in its tags or topic count once more. Words that occur in
more than 30 % of those turns (from 10 turns on) do not count, so the project's name does not hint at
everything. Up to `lookupHintsMax` turns are added as one message after yours, one index line each,
with later turns on the same subject. The model still decides whether to read them. Each turn is
suggested at most once until the next compaction; `/protokoll stats` counts how many suggested turns
were read in the same turn.

Both the hint message and the topic message ask the model to list in its protocol under `unhelpful:`
what did not help (`unhelpful: T42, Terrain shader`). Such turns and topics are not offered again for a
similar message (at least 30 % shared content words with the message they were marked for), but stay
available for a different one. `/protokoll stats` counts the marks.

### Auxiliary model

`auxiliaryModel` applies to the extension's own requests only: follow-up, transcript backfill,
folding the state of work, the review of rules and `repair`. The model of your chat stays exactly as
it is.

```json
{
  "auxiliaryModel": "openai/gpt-4.1-mini"
}
```

Pi's Cursor path has no session mapping for the kind of direct request the extension makes, so
asking a Cursor model directly does not work. When your session model is a Cursor model
(`provider: "cursor"` or `api: "cursor-sdk"`) and no auxiliary model is configured, the extension
sends no request at all: it says so once per session, treats the protocol as missing and leaves
compaction and everything else working. Set `auxiliaryModel` to a model from another provider to get
the follow-up, backfill and review back. A malformed or unknown reference is reported and the request
is skipped – it never silently falls back to the session model. Note that a request which repeats the
chat context has to fit the auxiliary model's context window.

## Development

```bash
npm install
npm run check   # typecheck, lint, tests
npm run e2e     # real Pi CLI from node_modules + stub model: install, nine turns, compaction
```

The tests (`tests/`) drive the extension through a stand-in for Pi's extension API with a
scripted model. They check the wiring and the pure logic, not Pi itself.

## Known limits

- The model must write the block. Qwen3.x forgets it in roughly half of the long tool-heavy
  turns; the follow-up request fixes that at the cost of a few seconds.
- The model cannot see how full its context window is, yet occasionally invents a fill level
  (`Context left: 12 %`, `Context exhausted`) and advises a fresh chat. Nothing in Pi, in this
  extension or in any installed package prints such lines – the numbers are made up. The system
  prompt section states the facts instead: without a fill level given in the current turn the model
  says nothing about the window, and it suggests a fresh session only on a concrete verifiable
  reason. This softens it; measured effect: none yet. The text is fixed from here on so the
  prefix cache stays valid.
- Whether a model follows a withdrawal note at the end of a long transcript is model-dependent. If
  it keeps writing protocol blocks after `/protokoll off`, use `/protokoll off --strip`.
- The context rule assumes pi-protokoll does the compaction. With other compaction extensions it is
  untested. A fill level another extension hands over in the current turn is deliberately not
  denied – such a number is information the model may use.
- A soft `/protokoll off` keeps the three protocol tools declared, because the tool list is part of
  the prefix. A model can still call them and gets `pi-protokoll is disabled` back.
- `/compact <instructions>` is not yet passed on to the state of work.
- The state of work is the one part the model rewrites, so it can drift; the index, the lists
  and the stored protocols cannot. `/protokoll rebuild` rebuilds it from scratch.

## License

MIT
