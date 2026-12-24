# Chain of Command

A backend for the accompanying abstract: a lead plans a team, specialists work in parallel, reviewers challenge claims, and failed findings trigger selective repair. Version 0.5 adds budget reservations for finalization, targeted requirement repair, stalled-repair detection, transport recovery and paired benchmark reporting.

This repository contains the MCP server, dashboard, Node orchestration engine, and optional CrewAI execution worker. Start with [CONTRIBUTING.md](CONTRIBUTING.md) for setup and contribution rules; see [CREWAI_RUN.md](CREWAI_RUN.md) for the Python worker.

## Connect to the public MCP server

The deployed server is available over unauthenticated HTTPS Streamable HTTP at:

```text
https://chain-of-command-mcp-1.onrender.com/mcp
```

Add that URL as a remote MCP server in an MCP-compatible assistant. MCP clients need no local Node.js process, API key, password, or authentication token. The hosted server handles MCP transport, task orchestration, persistence, and Groq inference.

Both configurations are in `mcp.json`: `chain-of-command-local` starts this checkout over stdio, while `chain-of-command-remote` connects to the hosted HTTPS server. Update the local entry's absolute Windows paths if the project is moved. JSON is used because MCP client configuration commonly expects an `mcpServers` object and strict JSON is broadly supported.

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

## Architecture

Production task execution has one orchestration boundary:

```text
Browser -> Dashboard service -> Streamable HTTP MCP server -> Node workflow
                                                |-> Groq
                                                |-> Exa (optional)
                                                |-> CrewAI worker (optional)
```

The dashboard is a client of the remote MCP server. It does not run a second planner, call Groq directly, or call Exa from the browser. The MCP service owns provider credentials, task persistence, orchestration, evidence validation, review, final auditing, budgets and cancellation. The dashboard owns the user interface, login/session protection, same-origin checks and MCP request proxying.

| Component | Deployment responsibility | Secrets allowed |
| --- | --- | --- |
| MCP server (`npm.cmd run start:http`) | MCP transport and all task execution | `GROQ_*`, `EXA_API_KEY`, model settings |
| Dashboard (`npm.cmd run dashboard`) | Browser UI and remote MCP client | `MCP_SERVER_URL`, dashboard settings only |
| Browser | Submit tasks and display results | No provider credentials |

For a local-only demo, `npm.cmd run dashboard:demo` uses the scripted in-memory model. That mode is intentionally separate from production remote MCP execution.


## CrewAI integration

Live MCP team jobs use five reusable CrewAI agents: **Lead**, **Research specialist**, **Analysis specialist**, **Reviewer**, and **Final auditor**. The lead plans and synthesizes; the reviewer first attempts the task independently and later checks claims. Two specialists receive assignments from the plan for any user question. These are five identities with normally seven model calls. Repairs reuse those identities.

Python executes CrewAI assignments. The Node engine retains schemas, retrieval, evidence links, quote validation, review coverage, repair, final audit, persistence and physical request accounting. Each job has its own Python worker with memory disabled. Agents execute sequentially through the shared Groq/Ollama adapter. Every retry counts toward the 12-call ceiling, and task cancellation terminates the worker. Baseline and explicit extraction retain their separate behavior.

Install Python dependencies using `uv sync --frozen`. `CREWAI_PYTHON` can select an executable; otherwise the project `.venv` is preferred. The Dockerfile installs both runtimes for Render while retaining the Node HTTP entry point and Groq provider. Redeployment is required to activate these changes. See [CREWAI_RUN.md](CREWAI_RUN.md). The standalone three-agent retrieval demo has been replaced.

CrewAI is the execution layer for assignments, not a second provider or a source of topic-specific agents. The Node workflow owns planning, dependency ordering, schemas, source retrieval, evidence validation, review, final auditing, budgets and cancellation. A short-lived Python worker receives one assignment at a time, runs it through the appropriate reusable CrewAI identity, and returns structured JSON over the local bridge. Memory and delegation are disabled so findings cannot bypass the Node evidence graph.

Run a local CrewAI job with Ollama:

```powershell
uv sync --frozen
node scripts/run-crew.mjs --input task.json --provider ollama --model mistral:latest --out results/crew-result.json
```

Run the same workflow with Groq by loading `.env` (keep all keys server-side):

```powershell
node --env-file-if-exists=.env scripts/run-crew.mjs --input task.json --provider groq --out results/crew-result.json
```

Groq failover accepts `GROQ_API_KEY`, `GROQ_API_KEY_BACKUP`, and `GROQ_API_KEY_BACKUP_2`. A backup is tried only after the preceding key receives HTTP 429, and every attempt remains within the task's physical call budget. The CLI writes a result JSON file and a matching private `.trace.jsonl` execution trace; generated files under `results/` are ignored by Git.

## Run

Execution cost is capped at **12 physical model requests per task**, including retries and backup-key requests. Smaller `maxCalls` values are honored; legacy values above 12 are capped. Progress polling does not launch another execution.

The optional `execution` argument selects `auto` (default), `extractive`, or `sequential`. `auto` and `sequential` run the full planner → specialists → independent reviewer → reviewer → synthesis → final-audit workflow. Use `extractive` explicitly when a fast exact-quotation answer is preferred; it is not independently reviewed and completeness remains unassessed. Simple team tasks typically require six or seven requests. Groq production defaults disable optional discussion and repair rounds unless explicitly requested.

Failed specialist dependencies block downstream tasks, and `taskStates` records completed, failed, blocked or interrupted work. HTTP 429 responses apply a per-key cooldown and bounded Retry-After waits. Exhausted quota returns a terminal `limited` result with partial evidence. A backup attempt consumes another call from the same budget. When Groq rejects constrained generation with a recognized JSON-validation 400, the first format correction uses JSON-object mode and the engine still applies the complete schema validation locally; unrelated HTTP 400 errors remain terminal.

Run `node --env-file-if-exists=.env scripts/verify-execution.mjs` for live verification of both execution paths. This uses the configured Groq credentials and incurs provider usage.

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

### Local Ollama verification

With Ollama running and a model already downloaded, run:

```powershell
$env:OLLAMA_MODEL = 'mistral:latest'
$env:OLLAMA_TIMEOUT_MS = '300000'
npm.cmd run test:ollama
```

This uses only `localhost:11434`, does not load `.env`, and never downloads a model or falls back to a paid provider. `OLLAMA_TIMEOUT_MS` defaults to five minutes and can be lowered for quicker smoke tests. Without `OLLAMA_MODEL`, it selects the smallest downloaded model. Small models may produce incomplete or invalid answers even when all unit tests pass.

Ollama `auto` preserves the full team workflow. Specialists run one at a time on the local runner, including independent tasks, to avoid queue-induced request timeouts. Only explicit `mode: "baseline"` skips team review. The native Ollama API requests an 8,192-token context (override with `requestOptions.num_ctx`) and preserves token accounting and structured validation. Larger context requires more memory. Each request remains bounded to five minutes; an explicit task `limits.timeoutMs` can allow up to one hour for the whole workflow (the default remains two minutes).

The check runs two factual cases through both extraction and the full review workflow. It verifies expected counts and durations, accepted final statements, the 12-call ceiling, and criterion coverage for sequential execution. A failed check exits nonzero. Full traces and `summary.json` are saved under `results/ollama-*`. These are development smoke checks, not proof of general model accuracy.

For the longer framework-comparison task, prepare real source excerpts and run:

```powershell
node scripts/fetch-framework-sources.mjs
node scripts/prepare-framework-fixture.mjs
$env:OLLAMA_MODEL = "mistral:latest"
npm.cmd run test:ollama:team
```

This test uses only the local Ollama endpoint for inference. The separate preparation step downloads official repository documentation; raw documents and excerpt URLs are retained. The test requires multiple completed specialists, every review stage, accepted final statements, criterion coverage, and the requested comparison dimensions; it exits nonzero on failure. Requests, responses, the answer, and the result are saved under `results/ollama-team-*`. Source excerpts are evidence for this test, not a guarantee of exhaustive research or comparable performance benchmarks.

Ollama requests use schema-constrained JSON. Large string-length ceilings are omitted from its generation grammar to avoid runner failures; the original schema remains in the prompt and application validation. Invalid task dependencies, duplicate claim IDs, and invalid audit indices enter bounded correction. Extraction copies a single verified quotation directly instead of using the model's accompanying prose; replacements remain visible in the trace. Incorrect quotations can use `maxRepairRounds`; unsupported quotations remain rejected.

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


The dashboard provides task submission, source inputs, team/baseline selection, resource limits, progress, evidence quotations, review activity, cancellation, copy-answer and JSON export. Source text and answers are rendered as text rather than HTML. The browser calls the dashboard only; the dashboard calls the configured MCP service over Streamable HTTP, so Groq and Exa credentials remain exclusively on the MCP service. Set `MCP_SERVER_URL=https://chain-of-command-mcp-1.onrender.com/mcp` for the deployed workflow. `MCP_CLIENT_TIMEOUT_MS` controls the dashboard-to-MCP request deadline. Use `npm run dashboard:demo` only for the offline scripted demo.

The dashboard binds to 127.0.0.1 by default and validates Host, Origin and write-request tokens. For a public deployment, set `DASHBOARD_HOST=0.0.0.0` and `DASHBOARD_PUBLIC_ORIGIN=https://your-dashboard.onrender.com`; keep provider credentials server-side. `PORT` selects the listening port. The dashboard has separate demo/live history directories under `.data`, distinct from the MCP server; `DASHBOARD_DATA_DIR` can override them. Do not point two concurrent processes at the same history directory.

### Deploy the dashboard on Render

The frontend is compatible with a Render Web Service after setting the public host variables above. Create a second Render service from this repository, use Node 22, set the build command to `npm ci`, and set the start command to `npm run dashboard`. Add `DASHBOARD_HOST=0.0.0.0`, `DASHBOARD_PUBLIC_ORIGIN=https://<dashboard-service>.onrender.com`, and `MCP_SERVER_URL=https://<mcp-service>.onrender.com/mcp`. Do not add Groq, Exa or model-provider credentials to the dashboard service. Set `PORT` only if Render supplies a different port; the process reads Render's `PORT` automatically. Deploy the MCP service separately with `npm run start:http` and configure its provider credentials there.

Use these service-specific settings on Render:

| MCP service | Dashboard service |
| --- | --- |
| `GROQ_API_KEY` (secret) | `MCP_SERVER_URL=https://chain-of-command-mcp-1.onrender.com/mcp` |
| `GROQ_MODEL` (optional) | `DASHBOARD_HOST=0.0.0.0` |
| `GROQ_API_KEY_BACKUP` and `GROQ_API_KEY_BACKUP_2` (optional) | `DASHBOARD_PUBLIC_ORIGIN=https://chain-of-command-dashboard.onrender.com` |
| `EXA_API_KEY` (optional) | `MCP_CLIENT_TIMEOUT_MS=30000` (optional) |
| `RESEARCH_ALLOWED_HOSTS` (optional) | `MCP_CONNECT_RETRIES=2` and `MCP_CONNECT_RETRY_DELAY_MS=500` (optional) |

The dashboard starts by performing an MCP `initialize` handshake over `POST /mcp`. It retries transient connection failures and reports a sanitized `dashboard_start_failed` event with the phase, HTTP status and endpoint host in Render logs. The browser should use the dashboard URL; opening `/mcp` directly in a browser is not an MCP client workflow.

### Troubleshooting

- **Dashboard says `Remote MCP server request failed`:** confirm the dashboard `MCP_SERVER_URL` ends in `/mcp`, the MCP service is running, and the dashboard log's `phase`, `httpStatus` or `networkCode`. Increase `MCP_CLIENT_TIMEOUT_MS` only when the MCP service is reachable but slow.
- **Dashboard returns 503 for task requests:** `MCP_SERVER_URL` is missing or the remote MCP session has not initialized. Set the variable on the Dashboard service and redeploy.
- **MCP root URL returns 404:** use `/mcp` for Streamable HTTP and `/health` for a health check. The dashboard root is the browser UI.
- **Origin is not allowed:** set `DASHBOARD_PUBLIC_ORIGIN` to the exact browser origin, including `https://` and the Render hostname. Do not allow every origin.

Browser preview automation was unavailable during implementation. HTTP integration tests cover serving assets, submission, results, cancellation and access checks; visual and interactive browser QA remains to be performed on the local page.

The browser access host was checked again for v0.5 and remains unavailable. To finish visual QA locally: run the demo; submit team and baseline runs; inspect Answer, Evidence, Activity and Record; navigate tabs with arrow keys; copy the answer and export JSON; reload and reopen history; check a narrow window for overflow. Cancellation is covered by integration tests with a stalled provider, since the scripted demo finishes too quickly for a reliable manual cancellation check. Live-model evaluation and this browser check remain outstanding; no completion percentage is inferred from unit-test counts.

## Run on another computer

Create a source release using the Windows tar utility (or bsdtar on other platforms):

```powershell
npm.cmd run package
```


The ZIP includes the source, interface, examples, tests, setup documentation and dependency lockfile. It excludes installed dependencies, model credentials, task history and evaluation records. Extract it on a machine with Node.js 22 or newer, run npm.cmd ci, and use the commands above. Replace example paths in examples/mcp-config.json before configuring an MCP client yourself.

For actual quality evaluation, use held-out cases and independent grades. `npm.cmd run start:http` serves an unauthenticated Streamable HTTP MCP endpoint at `/mcp` with session-based POST/GET/DELETE transport. It binds to `0.0.0.0` by default; set `PORT` and `HOST` as needed. `/health` reports transport, authentication, and model mode without exposing secrets.

Production MCP entry points use Groq for planner, specialist, reviewer, repair, synthesis and final-audit calls. The included Dockerfile is ready for a long-lived Node.js host. The deployed endpoint is `https://chain-of-command-mcp-1.onrender.com/mcp`.

In Render, configure `GROQ_API_KEY` as a secret environment variable and optionally set `GROQ_MODEL` (default: `openai/gpt-oss-20b`). Set `GROQ_API_KEY_BACKUP` and `GROQ_API_KEY_BACKUP_2` for independent failover keys; they are used only after the preceding key receives HTTP 429 (rate limited). Duplicate keys are ignored. Add `EXA_API_KEY` if you want agents to search the public web when users provide no sources. Local `.env` values are not uploaded or copied to Render. Optional `GROQ_TIMEOUT_MS` controls the per-request deadline and defaults to 30000 milliseconds. JSON events on stderr report model start, completion, failure, duration, HTTP status and retryability without logging keys, prompts, provider response bodies or model output.

