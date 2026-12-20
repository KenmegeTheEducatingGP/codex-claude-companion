# Codex-Claude Bridge 1.3.0 — unreleased draft

This additive development version extends durable delegation in both directions between Codex and Claude. Schema v1 jobs retain their existing artifacts and recovery path. Schema v2 introduces host-profile routing, validated configuration and extensions, live-origin delivery and opposite-family independent verification.

The existing Codex-supervised Claude coding workspace remains available. In that v1 workspace, the bridge never launches a nested Codex process; independent Codex verification uses a separate ephemeral, read-only process. V2 separately supports a Codex worker for a Claude origin.

A host profile leaves permissions to the host. Configuration, extension and verification failures must be surfaced; recovery preserves recorded decisions and avoids an automatic second turn after an ambiguous crash. See [runtime compatibility](docs/bridge-runtime-compatibility.md) and [migration](docs/bridge-migration.md).

The published 1.2.0 release remains the historical baseline. This draft is not evidence of release or completed validation. Codex-Claude Bridge by Kenmege is an independent community project, not affiliated with or endorsed by OpenAI or Anthropic; upstream notices and attribution remain applicable.

## Using the candidate

Use `codex-claude delegate --schema-version 2` with `--origin-family` and `--worker-family`, a session `--thread-id`, `--profile host`, a JSON argv `--verify-command`, and `--prompt`. `--wait` returns through the live origin; `--live-origin` enables live delivery without waiting. Claude origins can omit `--thread-id` when `CLAUDE_SESSION_ID`, `CLAUDE_CODE_SESSION_ID` or `CODEX_COMPANION_SESSION_ID` supplies the session UUID. Optional `--config` selects routing and extensions; invalid configuration or extension failures stop the request. See the README for both command examples.

V1 jobs recover in their original schema. V2 recovery checks recorded choices, and receipts record worker and verification evidence. Repository checks and opposite-family verification must succeed for successful completion.

V2 Codex workers validate supplied effort against the selected binary and
account's live model list before launch. Unsupported configured effort is
dropped with a receipt warning; unsupported explicit `--effort` fails before
launch. No model or effort is substituted. See the [migration guide](docs/bridge-migration.md#the-config-file).
