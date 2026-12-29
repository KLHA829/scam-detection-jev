# Agent Tooling Eval Harness (`evals/agent-tooling`)

Empirically mined from 332 T3 Code threads across the fleet (`vmi3825441` + `DESKTOP-C1EGP38`), this eval suite recreates the recurring failure points agents hit in `scam-detection-jev` inside isolated ephemeral sandboxes — with swappable **system prompts**, **`AGENTS.md`**, **`CLAUDE.md`**, **skills** (`.cursor/skills/`), and **project tools/scripts**.

## Quick start

```bash
# List all 9 fleet-mined failure cases
npm run eval:agent-tooling -- --list

# Run the frozen pre-improvement baseline (commit 04d4f8a)
npm run eval:agent-tooling -- --profile baseline --out baseline

# Run the live project tooling (AGENTS.md, CLAUDE.md, skills, scripts, system-prompt.md)
npm run eval:agent-tooling -- --profile current --compare evals/agent-tooling/results/baseline.json --out current

# Run a single case while iterating
npm run eval:agent-tooling -- --profile current --case 01-worktree-node-modules
```

## Editing & iterating

Everything an agent sees is plain text and easy to modify:

| Surface | Where to edit |
|---|---|
| System prompt | `evals/agent-tooling/system-prompt.md` |
| General agent instructions | `AGENTS.md` |
| Claude instructions | `CLAUDE.md` |
| Project skills | `.cursor/skills/verify-formal-invariants/SKILL.md`, `.cursor/skills/scam-bot-dev-workflow/SKILL.md` |
| Developer/agent CLI tools | `scripts/agent-preflight.js`, `package.json`, `scripts/ci-static-gates.js` |
| Eval cases & graders | `evals/agent-tooling/cases/*.js` |
| Default model / concurrency | `evals/agent-tooling/config.json` |

### Creating a custom A/B profile

Create a folder `evals/agent-tooling/profiles/<my-experiment>/` with a `profile.json` and any overridden files (`system-prompt.md`, `AGENTS.md`, `CLAUDE.md`, skill files), then run:

```bash
npm run eval:agent-tooling -- --profile my-experiment --compare evals/agent-tooling/results/baseline.json
```

See `evals/agent-tooling/profiles/baseline/profile.json` for the schema.

## Results directory

Runs write timestamped JSON and Markdown reports to `evals/agent-tooling/results/` (gitignored so local eval runs do not dirty git).

Verified progression on `vercel/deepseek/deepseek-v4.1-flash-1214`:
- `baseline` (frozen `04d4f8a` snapshot): `59%` overall (`3/9` cases at `100%`, `2` failed bash commands, `412.4s`, `$0.1144`)
- `current` (with `CLAUDE.md`, updated `AGENTS.md`, fixed formal skill + new workflow skill, `scripts/agent-preflight.js`, `npm run verify`, and sharpened `system-prompt.md`): `100%` overall (`9/9` cases at `100%`, `0` failed bash commands, `225.9s`, `$0.0924`)
