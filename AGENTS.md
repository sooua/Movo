# Agents

## Relay between agents

Work from other agents (Cursor, Codex and so on) reaches `master` through
Claude Code, which acts as the integrator.

- Push only your own branch (`cursor/*`, `codex/*`) and open it as a **draft**
  PR. Never merge, and never push to `master`.
- Put the handoff in the PR description: what changed, why, what you verified,
  what not to redo, and what is still open. Do not commit handoff notes or
  pointers to them (no `docs/agent-handoffs/`, no handoff links in this file).
- The integrator fetches the branch, reads the handoff, audits the diff,
  rebases onto the latest `master`, verifies, and marks the PR ready. Merging
  needs the owner's go-ahead.
- There is no CI. State in the PR which checks you ran and what they printed.
