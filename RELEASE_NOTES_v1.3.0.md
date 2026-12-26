# Codex-Claude Bridge v1.3.0

## Durable delegation in both directions

Schema v2 lets Claude delegate a job to Codex as well as Codex to Claude.
The bridge runs the repository checks supplied by the origin. Codex reviews
a Claude worker’s result, and a fresh Claude verifier reviews a Codex worker’s
result. The receipt records verification and delivery separately.

- Use `delegate --schema-version 2` with `--origin-family`, `--worker-family`,
  a prompt and a `--verify-command` JSON argv array. The [README](https://github.com/KenmegeTheEducatingGP/codex-claude-companion/blob/v1.3.0/README.md)
  shows both directions and how to identify the originating session.
- Use `--wait` to receive the result in the same command or `--live-origin`
  to return immediately and collect it later with `wait <job-id>`. The waiter
  prints the result before acknowledging delivery. The heading identifies
  the originating Claude session or Codex thread.
- The `host` profile leaves permissions to the worker’s host. Use `--config`
  for routing and extensions. The CLI rejects missing explicit config files
  and invalid extensions before creating a job.
- Run `codex-claude bridge-doctor --models` to inspect model and effort
  choices. For Codex workers, unsupported configured effort is omitted with
  a receipt warning. Unsupported explicit `--effort` fails before launch.

## Install the stable release

`codex-claude-companion@1.3.0` is the current stable release on npm
dist-tag `latest`. Install the stable bridge:

```bash
npm install -g codex-claude-companion
codex-claude enable
codex-claude doctor
codex-claude bridge-doctor --json
```

Or pin this release explicitly:

```bash
npm install -g codex-claude-companion@1.3.0
```

## Upgrade

Jobs created with the 1.2.0 schema keep their original artifacts and recovery
path. Without v2 options or configuration, delegation defaults to schema v1.
The Codex-supervised Claude coding workspace remains available. In that
workspace the bridge never launches a nested Codex process. Independent
verification uses a separate ephemeral, read-only Codex process.

Upgrading from `1.2.0-rc.1` automatically migrates the job-state index once.
Jobs from older versions keep their summaries. Both `codex-claude` and
`codex-claude-review` remain supported. `codex-plugin-cc@1.1.1` was the last stable release before the durable bridge.

See [runtime compatibility](https://github.com/KenmegeTheEducatingGP/codex-claude-companion/blob/v1.3.0/docs/bridge-runtime-compatibility.md) and
[migration](https://github.com/KenmegeTheEducatingGP/codex-claude-companion/blob/v1.3.0/docs/bridge-migration.md) for configuration and recovery details.

Codex-Claude Bridge by Kenmege is an independent community project, not affiliated with or endorsed by OpenAI or Anthropic. Upstream notices and attribution remain applicable.
