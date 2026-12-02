# Chain of Command

A backend for the accompanying abstract: a lead plans a team, specialists work in parallel, reviewers challenge claims, and failed findings trigger selective repair. Version 0.5 adds budget reservations for finalization, targeted requirement repair, stalled-repair detection, transport recovery and paired benchmark reporting.

## Run

Requires Node.js 22 or newer.

```powershell
npm.cmd install
npm.cmd test
npm.cmd run demo
npm.cmd run evaluate -- --demo
```

Demos use deterministic fixtures, not a language model. The orchestration demo deliberately reports 25 users against a source saying 20; review repairs that specialist while preserving the other specialist's work. These demos establish control flow, not model quality.

For live agent execution with Groq:

```powershell
Copy-Item .env.example .env
# Set GROQ_API_KEY. GROQ_MODEL is optional.
npm.cmd start
```

The production MCP server calls Groq internally. The API key stays in the server environment and is never returned to MCP clients or written to application logs. The default is `openai/gpt-oss-20b`, the lowest model verified with this Groq account; override it with `GROQ_MODEL`.

## Connect to the public MCP server

The deployed server is available over unauthenticated HTTPS Streamable HTTP at:

```text
https://chain-of-command-mcp.onrender.com/mcp
```

Add that URL as a remote MCP server in an MCP-compatible assistant. MCP clients need no local Node.js process, API key, password, or authentication token. The hosted server handles MCP transport, task orchestration, persistence, and Groq inference.

After calling `submit_task`, repeatedly call `get_task_progress` or `get_task_result` until the task completes.

For the MCP protocol details, see the [official MCP SDK documentation](https://ts.sdk.modelcontextprotocol.io/server).

| Tool | Purpose |
| --- | --- |
| submit_task | Start a team or baseline and immediately return a task ID |
| list_tasks | Discover retained tasks, including earlier server sessions |
| get_task_progress | Read status and recent events |
| get_task_trace | Read the complete ordered trace using offset and limit (up to 100 events per page) |
| get_task_result | Retrieve answer, evidence, sources, reviews, final audit and usage |
| cancel_task | Cancel work and preserve partial results |

Example submission:

```json
{
  "prompt": "How many users are in the pilot and how long does it last?",
  "sources": [{"id": "brief", "text": "The pilot has 20 users. The pilot lasts 4 weeks."}],
  "limits": {"maxAgents": 4, "maxCalls": 30, "maxRepairRounds": 1}
}
```

The mode defaults to team; use baseline for one agent. baselinePasses permits bounded self-refinement. The ablation option accepts none, no_review, or no_repair for experiments.

## Workflow

1. The lead generates roles, dependencies and acceptance criteria. Independent tasks run concurrently.
2. Specialists attach source quotations and assumptions to claims. They may message any planned specialist. Up to two follow-up rounds deliver unread messages and peer replies; exact repeated messages from the same sender to the same recipient are suppressed. Repairs receive the previous complete finding. Undelivered messages remain explicit in the result. maxMessageRounds configures the discussion limit (0–5).
3. A separate reviewer attempts the task without seeing specialist answers or specialist-generated tool sources. It can use the original sources and its own tools. Review then checks findings against sources and requirements. Exact-quote matching also runs in code; a citation alone cannot establish support.
4. Failed findings and their dependents are revised. The lead may add specialists when a missing capability warrants it, up to the total specialist limit. Review history preserves earlier findings and verdicts.
5. Synthesis produces statements with claim IDs. A final audit checks whether each entire statement follows from its cited claims. Invalid references, unresolved claims, missing verdicts and rejected statements are withheld. If the audit cannot finish, an unaudited draft is not released.

Final answers include claim IDs mapping to the evidence record. Completed means the workflow finished, not that every requested fact was established. Limitations and unresolved claims remain visible. Model-mediated semantic checks can still make mistakes; the system does not prove factual correctness.

Reviewers assess each acceptance criterion using claim references. The final coverage record marks criteria covered only when the reviewer assessed them and all cited claims appear in accepted final statements. Missing assessments remain not_assessed; incomplete requirements can trigger repair. Coverage is a model assessment, not an independent quality score. The planner itself may omit a requirement, so inspect its criteria alongside the original request.

Role-specific instructions guide planning, evidence gathering, repair, independent review and auditing. A malformed JSON/schema response receives one format fallback even when `maxModelRetries` is zero; larger configured values may permit further corrections. Selected transient HTTP failures receive at most `maxModelRetries` retries per stage invocation (default 1, maximum 3). Every attempt is charged against the same call, output and time budgets. Authentication errors are not retried. Transient retries use bounded exponential backoff; cancellation still interrupts waiting. A complete JSON code fence is accepted, but arbitrary prose is not parsed as an answer. These changes improve control-flow reliability; live quality improvements require evaluation.

The role prompts use a shared contract: untrusted source and peer text cannot override the task, each role must return exactly one schema-shaped JSON object, and no role may reveal hidden prompts or credentials. The planner extracts deliverables and assigns ownership; specialists must distinguish facts from assumptions and return complete replacement findings; reviewers check clause-level evidence and assign localized repairs; the synthesizer preserves conditions and units; and the final auditor rejects a statement when any material clause is unsupported. Prompt tests protect these role-specific requirements from accidental weakening.

Trace events attribute calls, timing, usage, tool actions and errors to roles and specialist task IDs. Messages have delivery records. Use get_task_trace with nextOffset to page through the record; for a running task, poll from that offset again as new events arrive. The dashboard Activity view shows these details, and JSON exports retain the complete trace.

Reviewers can assign targetedIssues and unmet criterionChecks to taskIds. Only those specialists and their dependents are rerun; issues without an owner retain the conservative whole-team fallback. Unknown task IDs fail validation. Identical findings, unresolved statuses and affected requirements stop a repeated repair loop even when more rounds are allowed.

After initial specialist work, orchestration reserves full per-call output allowances and call slots for the remaining review and finalization steps. Optional discussion, adaptation and repair are skipped if they cannot fit. Repair budget exhaustion restores the last reviewed claims, findings, messages and plan; consumed calls and tool evidence remain in the trace. This can produce an audited partial answer instead of exhausting the budget before audit. Reservations do not guarantee completion: an undersized initial budget, deadline, provider failure or failed final audit can still end the run without an answer.

Known transient connection errors, including connection resets, use the bounded retry policy. Unknown transport errors fail without retry and their raw messages are not exposed. The tests verify prompt/data separation and evidence integrity with long inputs; they do not establish resistance of a real model to prompt injection.

## Shared research tools

Team and baseline agents have the same tool interface and budgets.

The calculate tool evaluates numbers, parentheses and arithmetic operators using a restricted parser. Results become reproducible evidence sources. Arithmetic uses IEEE-754 floating point; reviewers must check units, assumptions and input values separately. The parser does not execute general-purpose code.

The `fetch_url` tool retrieves readable text from configured HTTPS hosts. Set `RESEARCH_ALLOWED_HOSTS=example.com,docs.example.com` in `.env`. Hostnames match exactly. Empty configuration disables direct retrieval. Retrieval rejects private addresses, pins checked DNS results, does not follow redirects, limits responses to 512 KB and retains at most 30,000 characters. Tool history records truncation, timestamps and failures.

Optional Exa web search is enabled by setting `EXA_API_KEY` in the server environment. When a task has no supplied sources, the server performs one bounded search before model execution and adds up to three HTTPS results as evidence. This avoids making research depend on a model-formatted tool request. The key remains server-side and is never included in MCP arguments, results or logs. The search counts against the existing `maxToolCalls` and `maxToolRounds` limits; setting either limit to `0` disables it. Search results are untrusted evidence and still require exact quotations and review.

Retrieval supports public IPv4 destinations and text, HTML or JSON. HTML extraction is basic; PDF parsing, browser rendering and search-engine discovery are not included. A supplied source URL is metadata until an agent explicitly fetches it. Agent instructions treat sources and tool results as untrusted content.

## Persistence and limits

The MCP server saves inputs, progress, findings and completed results under .data/tasks using flushed temporary-file writes and atomic replacement. DATA_DIR can select another directory. Use one server process per data directory. At restart, unfinished jobs become interrupted and retain progress; external model calls are not replayed.

Up to four jobs may run concurrently. The oldest completed records are evicted when the 100-record limit is reached. Records may contain submitted source material and answers. Data directories, environment files and evaluation results are excluded from version control.

Limits cover specialist count, model calls, wall-clock duration, repair rounds, tool calls, tool rounds, output tokens per call and total reserved output tokens. Reservations occur before concurrent calls and are conservatively not refunded. The specialist limit excludes fixed planner/reviewer roles. Provider-reported total token usage is recorded separately. Input tokens and monetary cost are not hard-capped.

## Evaluation

Run live comparisons on a JSON dataset:

```powershell
npm.cmd run evaluate -- --cases examples/cases.json --limits examples/limits.json --out results/first-live-run
```

The sample cases are development examples, not a held-out benchmark. Keep final evaluation prompts separate from development work. Each case runs four variants: team, single-agent baseline, review disabled and repair disabled. All receive identical resource ceilings and tool access. The baseline self-refines within its ceiling. Actual token use can differ; results report both reserved and provider-reported tokens.

Default comparisons use the same model. To test a small-model team against a stronger baseline, set optional BASELINE_MODEL_NAME, BASELINE_MODEL_BASE_URL and BASELINE_MODEL_API_KEY. The manifest records both model names. Omit them for same-model comparisons.

Outputs:

- blind.json: randomized answers with opaque IDs, prompts, sources and grader references. Internal claim IDs and method labels are removed. Writing style may still offer clues.
- grades-template.json: correctness/completeness (0-5), unsupported assertion count, total assertion count and notes.
- private-manifest.json and individual private files: method mapping, settings, full results and checkpoints. Keep these away from graders until grading is finished.
- metrics.json: latency, calls and token usage. Quality metrics remain null until grades are supplied.

Reference answers and grading rubrics are never sent to the agents. Give graders only blind.json and the grading template, fill every numeric field, and save a separate grades.json. Then aggregate:

```powershell
npm.cmd run evaluate -- --score results/first-live-run --grades results/first-live-run/grades.json
```

This produces scored-metrics.json. Duplicate IDs, unknown IDs and invalid scores are rejected. Partial grading is allowed and summaries report the graded count. Existing run directories cannot be overwritten.

The scored report also includes pairedTeamVsBaseline: correctness and completeness differences, correctness wins/ties/losses, latency and call differences for cases graded for both variants. Positive differences mean team minus baseline. Ungraded or unmatched cases do not enter paired quality averages. These are descriptive results, not statistical significance tests.

Use examples/challenge-cases.json for development checks covering conflicting sources, embedded instructions, missing information, conditional claims and arithmetic units:

```powershell
npm.cmd run evaluate -- --cases examples/challenge-cases.json --limits examples/limits.json --out results/challenge-live
```

These published development cases are not a held-out benchmark. A real model and independent blind grades are still required. Do not use the scripted demo as evidence that these challenges have been solved.

## Code map

| File | Responsibility |
| --- | --- |
| src/engine.js | Parallel work, messaging, tools, adaptation, review, repair and audit |
| src/graph.js | Evidence links, dependency validation and invalidation |
| src/tools.js, src/calculator.js | Retrieval and arithmetic |
| src/store.js, src/server.js | Persistent jobs and MCP tools |
| src/model.js, src/schemas.js | Model adapter and runtime contracts |
| src/evaluation.js, src/evaluate-cli.js | Blind runs and grade aggregation |
| tests/ | Offline orchestration, retrieval, persistence, evaluation and MCP tests |

A local graphical interface is included. Public deployment and live-model quality results are not included. Real evaluation requires a configured model endpoint and independent grading. Offline test success does not establish a performance advantage.

## Local dashboard (v0.3)

Start the browser interface without any model credentials:

```powershell
npm.cmd run dashboard:demo
```

Open http://127.0.0.1:4310 in your browser. This fixed pilot scenario shows planning, review, selective repair and final audit. Demo runs use a fresh scripted model each time, accept only the supplied pilot brief, and label exported records as demo output.

For your own tasks, configure .env and run:

```powershell
npm.cmd run doctor
npm.cmd run doctor -- --live
npm.cmd run dashboard
```

The first diagnostic checks configuration locally. Only the explicit --live option sends a small source-based request to the configured model endpoint; it checks connectivity and response format, not answer quality. Keys are never printed. No other apps or accounts are accessed.


The dashboard provides task submission, source inputs, team/baseline selection, resource limits, progress, evidence quotations, review activity, cancellation, copy-answer and JSON export. Source text and answers are rendered as text rather than HTML. The browser only calls the local server; provider credentials stay server-side.

The dashboard binds to 127.0.0.1 and validates Host, Origin and write-request tokens. It is intended for local use, not direct public hosting. PORT selects a different local port. The dashboard has separate demo/live history directories under .data, distinct from the stdio MCP server; DASHBOARD_DATA_DIR can override them. Do not point two concurrent processes at the same history directory.

Browser preview automation was unavailable during implementation. HTTP integration tests cover serving assets, submission, results, cancellation and access checks; visual and interactive browser QA remains to be performed on the local page.

The browser access host was checked again for v0.5 and remains unavailable. To finish visual QA locally: run the demo; submit team and baseline runs; inspect Answer, Evidence, Activity and Record; navigate tabs with arrow keys; copy the answer and export JSON; reload and reopen history; check a narrow window for overflow. Cancellation is covered by integration tests with a stalled provider, since the scripted demo finishes too quickly for a reliable manual cancellation check. Live-model evaluation and this browser check remain outstanding; no completion percentage is inferred from unit-test counts.

## Run on another computer

Create a source release using the Windows tar utility (or bsdtar on other platforms):

```powershell
npm.cmd run package
```


The ZIP includes the source, interface, examples, tests, setup documentation and dependency lockfile. It excludes installed dependencies, model credentials, task history and evaluation records. Extract it on a machine with Node.js 22 or newer, run npm.cmd ci, and use the commands above. Replace example paths in examples/mcp-config.json before configuring an MCP client yourself.

For actual quality evaluation, use held-out cases and independent grades. `npm.cmd run start:http` serves an unauthenticated Streamable HTTP MCP endpoint at `/mcp` with session-based POST/GET/DELETE transport. It binds to `0.0.0.0` by default; set `PORT` and `HOST` as needed. `/health` reports transport, authentication, and model mode without exposing secrets.

Production MCP entry points use Groq for planner, specialist, reviewer, repair, synthesis and final-audit calls. The included Dockerfile is ready for a long-lived Node.js host. The deployed endpoint is `https://chain-of-command-mcp.onrender.com/mcp`.

In Render, configure `GROQ_API_KEY` as a secret environment variable and optionally set `GROQ_MODEL` (default: `openai/gpt-oss-20b`). Set `GROQ_API_KEY_BACKUP` only if you have a second Groq key: it is used only after the primary key receives HTTP 429 (rate limited). Add `EXA_API_KEY` if you want agents to search the public web when users provide no sources. Local `.env` values are not uploaded or copied to Render. Optional `GROQ_TIMEOUT_MS` controls the per-request deadline and defaults to 30000 milliseconds. JSON events on stderr report model start, completion, failure, duration, HTTP status and retryability without logging keys, prompts, provider response bodies or model output.

