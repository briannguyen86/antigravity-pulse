---
name: pulse-lean-workflow
description: Token-lean workflow for cost/quota/context questions. Use the Pulse digest CLI (one short block) instead of reading session transcripts, big JSON reports, or UI code. Use when the user asks about cost, quota, context size, account, or "should I start a new session".
---

# Pulse Lean Workflow

Goal: answer cost / quota / context questions by reading **≤ 300 tokens**, never raw reports.

## Decision ladder (stop at the first rung that answers the question)

1. **Digest (default, ~150 tokens)**
   `node "$HOME/.gemini/config/plugins/antigravity-pulse/sidecars/pulse/scripts/pulse-cli.mjs" digest`
   Returns: account, current session cost (USD/VNĐ), context vs limit, cache hit, quota tightest pool, ≤3 actionable hints.
2. **Top cost steps (only if the digest flags a cost/bloat problem)**
   `... pulse-cli.mjs top 5`
3. **Quota / accounts (only for quota or account questions)**
   `... pulse-cli.mjs quota` · `... accounts` · `... use <hubId|auto>`
4. **Static overhead (only if the digest says static overhead is high)**
   `... pulse-cli.mjs audit`
5. **Handoff (only if the digest recommends a new session)**
   `... pulse-cli.mjs handoff` → paste the <500-token prompt into a new conversation.

Add `--lang <vi|en|zh|ja|ko|es>` (or `--en`) for localized output, `--json` only when another script must parse it.

## Never do

- Do NOT read `transcript.jsonl`, `history-index.json`, `web/index.html`, `web/app.js`, or any `/api/session` / `/api/history` JSON dump to answer these questions (hundreds of KB, no extra signal).
- Do NOT re-run the digest in the same turn; the data changes only when the user sends another message or switches account.
- Do NOT print secrets: Pulse never exposes CSRF tokens, emails (masked) or MCP env values — keep it that way.

## After the account changes

The UI/IDE extension auto-reloads on account switch. From the CLI, just re-run `digest` — it always probes the live account identity first.

## Combine with `/token-saver`

For editing work: search before reading (`rg -n`), read ≤120 lines, bound stdout, reply tersely. This skill covers *what to read about Pulse data*; `token-saver` covers *how to read code*.
