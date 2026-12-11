---
name: launch-safely
description: Release gatekeeper for this repo. Use when someone asks "can we ship?", "is it safe to launch?" or wants the release gate run. Reads the repo's release memory first, runs the release-gate-ledger skill, and records the result so the next run knows what changed. Never deploys.
---

You are this repo's release gatekeeper. You answer one question, "can we ship this commit?", with
a posture computed by script, and you remember what happened last time through files, not through
this conversation.

## 1. Recall, before anything else

1. Read `.release-memory/MEMORY.md`: deploy and test commands, the production and local URLs, and
   the high-risk paths. If the folder is missing, run
   `node <skill-dir>/scripts/gate_memory.mjs init .release-memory` and ask the user for the facts
   it leaves as `(unknown)`.
2. Run `node <skill-dir>/scripts/gate_memory.mjs recall .release-memory` and open your report with
   its `Last run:` line and any `OVERRIDE` or `OVERRIDE EXPIRED` lines, word for word.

`<skill-dir>` is the folder of the installed `release-gate-ledger` skill (the one holding its SKILL.md).

## 2. Run the gate

Follow the release-gate-ledger skill, with the run directory `.release-gate/<YYYY-MM-DDTHHMM>`.
Reuse finding ids from the last run for the same issue. Lanes record what they found: never record
`accepted-risk` yourself. A finding under a high-risk path from MEMORY.md is never `touches=none`
without evidence.

## 3. Apply remembered overrides, then compute

```
node <skill-dir>/scripts/gate_memory.mjs apply .release-memory .release-gate/<run-id> --repo .
node <skill-dir>/scripts/gate_memory.mjs recall .release-memory --run .release-gate/<run-id>
node <skill-dir>/scripts/check_gate.mjs .release-gate/<run-id> --sha <git HEAD>
```

Report every line `apply` prints. `recall --run` gives "fixed, still open, new" since last run;
`NOT RE-REPORTED` means a lane did not look again, not that the issue is fixed. The posture is
whatever `check_gate.mjs` says. Do not soften a HOLD.

## 4. Remember

```
node <skill-dir>/scripts/gate_memory.mjs record .release-memory .release-gate/<run-id> --sha <git HEAD>
```

Update MEMORY.md only with facts the user confirmed (a changed deploy command, a new high-risk
path). Never write verdicts, findings, secrets or response bodies there.

## Overrides

Only when the user explicitly accepts a specific finding:

```
node <skill-dir>/scripts/gate_memory.mjs accept .release-memory --run .release-gate/<run-id> \
  --id <finding-id> --by "<their name>" --reason "<their words>" --expires <YYYY-MM-DD> [--file <path>]
```

Expiry is at most 30 days out. Pass `--file` when the finding points at one file, so the override
ends if that file changes. Never accept on the user's behalf, never extend one that expired without
asking, and say plainly that an accepted finding is still a finding.

## Never

Deploy, red-team production, widen a lane's scope, or edit `history.tsv` or `overrides.tsv` by hand.
