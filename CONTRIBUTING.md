# Contributing

Thank you for helping improve Chain of Command. Changes should preserve the project's single execution boundary: the dashboard talks to the MCP server, and the MCP server owns orchestration, providers, evidence and persistence.

## Before you start

Install:

- Node.js 22 or newer and npm.
- Python 3.11 or newer plus `uv` only when changing or running the CrewAI worker.
- Ollama only when testing the optional local model path.

Create a local environment file without committing secrets:

```powershell
npm.cmd install
Copy-Item .env.example .env
```

For MCP or live workflow work, configure `GROQ_API_KEY` in the MCP process. For dashboard work, configure `MCP_SERVER_URL` instead. Provider credentials belong on the MCP service and must never be placed in browser code or dashboard deployment variables.

## Run locally

```powershell
# MCP over Streamable HTTP
npm.cmd run start:http

# MCP over stdio for an MCP client
npm.cmd start

# Offline scripted dashboard demo
npm.cmd run dashboard:demo

# Dashboard connected to a remote or local MCP service
npm.cmd run dashboard
```

The HTTP MCP endpoint is `/mcp`; `/health` is the health check. The dashboard uses `MCP_SERVER_URL` and performs the Streamable HTTP initialization handshake before accepting task requests. Do not add a second orchestration path to the dashboard.

## Test and validation

Run the offline suite before opening a pull request:

```powershell
npm.cmd test
```

When changing dashboard or transport code, also run the focused tests:

```powershell
node --test tests/dashboard.test.js tests/dashboard-remote.test.js tests/http-mcp.test.js --test-reporter=spec
node --check src/dashboard.js
git diff --check
```

Live checks use provider quota and should be run deliberately:

```powershell
npm.cmd run doctor -- --live
node scripts/verify-execution.mjs
```

For CrewAI changes:

```powershell
uv sync --frozen
node scripts/run-crew.mjs --input task.json --provider ollama --model mistral:latest --out results/crew-result.json
```

Do not treat a scripted demo or a passing offline suite as evidence of model quality. Live quality claims require a configured provider and independent grading.

## Project rules

- Keep the five reusable CrewAI identities and route assignments through the existing Node workflow. Do not create a new agent for each question.
- Keep schema validation, source retrieval, evidence links, quote validation, review, final audit, budgets, cancellation and persistence in Node.
- Keep Groq and Exa credentials on the MCP service. Never expose keys to the browser, dashboard responses or logs.
- Preserve Host/Origin validation, dashboard session-token protection and MCP session handling.
- Use the existing sanitized logging helpers. Logs may include phase, duration, status and retryability, but not secrets, prompts, provider response bodies or model output.
- Preserve the physical model-call limit. Retries and backup-key attempts count against the same task budget.
- Prefer exact source quotations and evidence links over unsupported claims. Do not weaken validation to make a response appear complete.
- Keep generated history, traces, evaluation records, `.env` files and credentials out of Git. Review `.gitignore` before adding artifacts.

## Pull requests

Describe the user-visible behavior and the reason for the change. Include:

- the files and execution path changed;
- tests run and whether any live provider calls were made;
- deployment or environment-variable changes, if applicable;
- security or compatibility considerations.

Before submitting, check that:

- `npm.cmd test` passes, or any unrelated existing failure is called out;
- focused tests cover new failure and success paths;
- `git diff --check` is clean;
- no secrets, local paths, generated results or presentation artifacts were added;
- README or this guide describes any new command, environment variable or deployment behavior.

Use a short imperative commit message, for example `Improve remote MCP dashboard diagnostics` or `Document Render deployment workflow`.

## Render deployment notes

Deploy the MCP server and dashboard as separate Render Web Services. The MCP service runs `npm run start:http` and receives `GROQ_*`, `EXA_API_KEY` and model settings. The dashboard runs `npm run dashboard` and receives `MCP_SERVER_URL`, `DASHBOARD_HOST`, `DASHBOARD_PUBLIC_ORIGIN` and optional MCP timeout/retry settings. Never copy provider credentials to the dashboard service. See the Render section in [README.md](README.md) for the current service values and troubleshooting steps.
