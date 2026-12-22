# reelwright

- **Making a cutscene or a trailer:** follow [skills/make-cutscene/SKILL.md](skills/make-cutscene/SKILL.md).
- **Changing reelwright itself:** the rest of this file. The design is in `docs/design.md`, decisions in `docs/adr/`, measurements and dead ends in `docs/LEARNINGS.md`: read the relevant section before changing an adapter or a prompt.

## Rules

- Node runs the TypeScript directly (`node src/cli/main.ts`): only erasable syntax, no build needed to try a change.
- Tests never call a paid API; use the `offline/*` adapters. `pnpm test` and `pnpm typecheck` pass before a commit.
- **An asset key is money.** Anything that changes a request, a prompt template or an output-affecting option changes keys and makes every user pay again. When a new field is unset, the request must stay byte-identical: compare `reel plan --json` of every `examples/*` project before and after.
- A new model is one adapter (`src/core/adapter.ts`) with its licence terms, the date they were read, and honest flags. Unknown terms get `unverified`.
- `src/cli/llms.ts` is the reference agents read: update it with every change of a command, a field or a rule.
- A lasting decision gets an ADR. A measured result, good or bad, goes in `docs/LEARNINGS.md` with its date.
- Secrets come from environment variables only, and never reach a manifest, a log or a test fixture.

`shyrka` in the scripts and docs is the author's own GPU machine and `telemaque` the machine that runs `reel`. `scripts/shyrka` works with another host through `SHYRKA_HOST` and `SHYRKA_LAN_IP`.
