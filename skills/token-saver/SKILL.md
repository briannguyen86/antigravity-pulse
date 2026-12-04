---
name: token-saver
description: Economize input and output tokens during routine edits, file lookups, and command checks without skipping verification or tests.
---

# Token Saver Mode

Apply these rules whenever the user invokes `/token-saver` or asks to minimize token usage on routine implementation and debugging tasks:

1. **Search before reading (`input` savings)**:
   - Use targeted search (`rg -n`, `Select-String`, `grep`) to locate exact symbols and line numbers first.
   - Read only the relevant block with `StartLine` and `EndLine` (<= 120 lines). Never read entire large files or re-read unchanged lines.
2. **Bound terminal stdout (`input` savings)**:
   - Pipe verbose output through `Select-Object -First`, `Select-Object -Last`, or `--quiet` / concise summary flags so large logs do not bloat `Chat Messages`.
3. **Batch independent calls (`cache + round-trip` savings)**:
   - Group independent reads or independent edits in parallel tool calls to minimize turn count (each extra turn re-sends the accumulated prompt).
4. **Delegate heavy exploration**:
   - When researching >5 unfamiliar files or broad docs, spawn a read-only `research` subagent (prefer `flash`) and return only a short summary to the main conversation.
5. **Terse replies (`output` savings — highest cost per token)**:
   - Keep `thinking` focused on actual decisions; avoid restating user instructions or repeating file contents verbatim.
   - Report only modified file paths, verified symbols/behavior, and observed check results in concise bullets.
6. **Quality & Safety Guardrail**:
   - Never skip tests, silence lint/type errors, weaken assertions, or fabricate results to save tokens.
