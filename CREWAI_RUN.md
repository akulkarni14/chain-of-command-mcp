# CrewAI execution path

The live Node MCP server uses the integrated workflow in `src/workflow.js`.
Python provides five reusable CrewAI agents, with no topic-specific roles:

| Agent | Assignments |
| --- | --- |
| Lead | Plan, adapt if needed, synthesize supported findings |
| Research specialist | First planner-assigned task; repair that task if needed |
| Analysis specialist | Second planner-assigned task; repair that task if needed |
| Reviewer | Independent attempt, then evidence and coverage checks |
| Final auditor | Accept or reject every final statement |

The integrated planner is required to allocate both specialist slots (unless the
caller explicitly allows only one). Their identities and responsibilities are
fixed: research establishes facts across the requested subjects; analysis owns
comparisons, critique and requested conditional recommendations. Task instructions
vary with the request, but additional topic-specific agents are not created.

Five identities normally take seven model calls with two specialists. Repairs,
tools and format correction add calls up to the existing hard limit of 12.
Independent review has no specialist findings in its context. Memory and
delegation are disabled; roles persist inside a worker for one user job.
Without explicit limits, local Ollama jobs allow 15 minutes and disable optional
repair and discussion. Explicit caller limits always take precedence, including
the 180-second research fixture. Groq retains the existing default deadline.
Local specialist responses are bounded to four claims and a brief summary
to keep review context and output manageable. Local Research selects source
excerpts; Node copies each selected excerpt verbatim as a premise (up to 600
characters). It cannot inject generated text into that premise. Analysis writes
short interpreted claims (up to 512 characters), including assessments. Both
still pass through semantic review and final audit; excerpt selection is not a
single-agent execution shortcut or a guarantee of source truth or relevance.
When the supplied sources fit within the four-claim budget, Research evaluates
one named slot per source and selects a source-local excerpt or abstains. Stable
premise IDs are assigned by the adapter, preventing duplicate selections and
misleading generated claim names. Larger source sets retain bounded selection.

Node controls the dependency graph and stage order, and CrewAI executes each
assignment as a Task. The Python BaseLLM bridge requests inference through Node's
existing Groq/Ollama adapter so retries, token limits and tool budgets remain
enforced. Python does not call a provider directly. Exact quotations, semantic
review, final audit, coverage, persistence and MCP trace retrieval remain active.
Synthesis receives the reviewed criterion-to-claim coverage mapping so it can
preserve the evidence needed for each requested deliverable in its final statements.
For local models, synthesis writes a statement or abstains for each covered
criterion. Node retains that criterion's reviewed citations; the independent
final audit still accepts or rejects the generated wording. Local Analysis gets
premises and full citation IDs instead of the previous specialist's response
structure, and has no internal summary field in which to hide its conclusions.
The whole-task cancellation signal kills the worker as well as aborting inference.
Workers use separate storage directories under `.runtime/crewai`, avoiding shared
SQLite files and dependency on user-profile write permissions. The bridge rejects
overlapping assignments and results without a completed provider request.

Install dependencies:

```powershell
$env:UV_CACHE_DIR = "$PWD/.uv-cache"
uv sync --frozen
npm.cmd ci
```

For any task, create a JSON input containing `prompt`, optional `sources`, and
`limits` using the existing MCP schema. Then run:

```powershell
node scripts/run-crew.mjs --input task.json --provider ollama --model mistral:latest --out results/crew-result.json
```

For Groq, explicitly load the server environment:

```powershell
node --env-file-if-exists=.env scripts/run-crew.mjs --input task.json --provider groq
```

For a deterministic integration check with the actual Python CrewAI runtime and
scripted model responses (no live inference):

```powershell
node scripts/run-crew.mjs --demo --out results/crew-integration-demo.json
node --test tests/crewai.test.js
```

The output includes all stage events, agent assignments, model calls, findings,
review history and final audit. Missing sources remain a limitation; CrewAI does
not bypass evidence checks to release an unsupported answer.

The CLI also saves `<output>.trace.jsonl` during execution, with one run ID and
each stage's model request and response. Treat traces as private task data. The
`workflowValidation` field checks all five identities, all required stages, final
audit, coverage, an issue-free review, and absence of errors. The CLI exits nonzero if any check fails,
even when the engine finished with a partial answer. This is a workflow check,
not a guarantee that a model's semantic judgments are correct.

Ollama uses a simplified schema grammar: field types, short bounds and enumerated references
remain constrained, while large repetition bounds and regex patterns are omitted
from the native grammar. Full schema validation still happens in Node. This avoids
large grammar expansions and reduces missing-field errors seen in JSON-only mode.
`--ollama-format json` selects JSON-only transport for compatibility diagnostics.
Native Mistral sampler crashes were observed in both modes before simplification;
successful execution on another model does not establish Mistral stability.
Review and audit reasons are capped at 160 characters for local models, preserving
room for all verdicts. Responses with a saturated input context are rejected rather
than accepted after Ollama may have silently discarded part of the prompt.
Local review transport uses a required named slot for each claim, criterion, or
final statement. Node restores the engine's array representation while preserving
every model judgment; missing slots fail validation. This prevents duplicated
review IDs without automatically accepting any claim. Local recommendations must
appear as evidence-backed assessment claims, since internal specialist summaries
are not released as final answers.
Local specialist contracts require empty unresolved assumptions: cite established
premises, state conditional reasoning in assessment text, and omit claims that
need unavailable facts. This does not change the graph's refusal to release claims
with unresolved assumptions. Review task references are constrained to actual
planner task IDs, separately from claim IDs.

Run the source-backed analytical fixture with an installed model:

```powershell
node scripts/run-crew.mjs --input tests/fixtures/retrieval-task.json --model phi3:latest --out results/crew-live.json
```

This fixture uses attributed research summaries collected before execution, not
autonomous live browsing. It keeps the 180-second deadline and disables repair.
For a separate hardware diagnostic, `--timeout-ms 900000` explicitly extends the
deadline and records that limit in the trace; it is not a pass within 180 seconds.

Render Docker deployment now installs Node and Python dependencies and starts
the same MCP HTTP server with Groq. Set `GROQ_API_KEY` in Render as before. This
does not deploy automatically from a local edit: commit/push and redeploy using
the Dockerfile. Native Node-only Render services need a Docker runtime change.

`CREWAI_PYTHON` overrides the Python executable. The local `.venv` is preferred.
The worker module is an internal IPC service, not a standalone question runner.
The previous three-agent BM25 demo and its 292-second report are historical;
they do not establish accuracy or speed for this integrated workflow.
