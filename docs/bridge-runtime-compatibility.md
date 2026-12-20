# Bridge runtime compatibility

`scripts/lib/bridge-runtime.mjs` is a fail-closed integration boundary. It does
not make the current bridge runnable by substituting process-memory state for
missing broker durability.

## Current verdict

The current concrete modules expose all required integration primitives, so
`inspectBridgeRuntimeCompatibility()` reports `ready: true` with an empty
`missing` list. The runtime binds:

- broker-owned supervisor leases, starting reservations, cancellation claims,
  delivery claims, acknowledgements, receipts, and fallback inbox state;
- exact tmux worker discovery and `live`, `dead`, `missing`, or `stale` process
  classification;
- terminal worker-result normalization against the validated result contract;
- durable dispatch identity containing `executor`, `tmuxSession`, `paneId`,
  `panePid`, `workerPid`, `claudeSessionId`, `origin`, and `recordedAt`.

`codex-claude bridge-doctor --json` combines that mechanical compatibility check
with executable discovery for tmux, Claude, and Codex. Its `ready: true` verdict
does not execute a real delegation, app-server delivery, acknowledgement,
recovery, or independent verification. Use the packaged integration smoke and a
throwaway end-to-end delegation before treating a release candidate as proven.

This mechanical readiness is not an adversarial security-boundary claim.
`inspectBridgeRuntimeCompatibility().securityModel` reports:

- `trusted-autonomous` is available only as `cooperative-host-trust-only`.
  A same-UID worker using `bypassPermissions` can inspect its host environment
  and files, so it cannot be cryptographically isolated from broker authority.
  A run declaring `securityRequirements.brokerAuthorityIsolation: true` is
  rejected before supervisor or executor side effects.
- `sandbox-autonomous` is unavailable until a separately verified UID or OS
  sandbox provides the required containment. The runtime rejects this profile
  even if an invalid or legacy ledger somehow contains it.

Compatibility remains capability-based. If a caller injects an incomplete
state, coordination, executor, inspection, normalization, or identity surface,
`createBridgeRuntime().run()` returns `action: "blocked"`, classification
`incompatible-runtime`, and `safeToLaunch: false` before supervisor or executor
side effects.

## Bound guarantees

- The real bridge ledger remains the lifecycle and result authority.
- Broker authority is resolved inside the runtime and is never sent to the
  worker launch transport or returned in a receipt.
- The launch path records dispatch before it can be observed as running.
- A starting job cannot be relaunched when a uniquely attributable tmux worker
  can be discovered; ambiguous discovery returns recovery-required.
- Request, result, cancellation, delivery, and identity shapes are adapted
  explicitly. Missing data is not synthesized.
- Cancellation reconstructs only the executor-private job id and runtime
  artifact paths from the broker-owned job directory; those transport details
  are not added to the durable dispatch identity or exposed to the worker.

The coordination interface remains a durability contract, not an in-memory
convenience API. Alternate implementations should be accepted only with
crash/restart tests proving lease, reservation, cancellation, delivery, and
discovery recovery.

## Unreleased 1.3.0: schema v2

V1 remains the default without v2 options or configuration. Existing v1 jobs keep their original schema during recovery. V2 selects an origin and the opposite worker family, with explicit CLI choices taking precedence over routing configuration. `host` leaves permission settings to the host. Configuration or extension errors, inconsistent family choices and denied models are errors, not silent fallbacks. Recovery checks recorded configuration and extension decisions again; an ambiguous worker crash must not start a second turn automatically.

A v2 Codex worker with an effort supplied checks the selected binary and
account's live `model/list` before launch. Unsupported configured effort is
omitted with a receipt warning; unsupported explicit `--effort` fails before
launch. No substitution is made. `max`, `ultra`, and `persistent` depend on
the live model and account list. See [migration](bridge-migration.md#the-config-file).

For example, from a Codex origin (replace paths and IDs with those of the active session):

```sh
codex-claude delegate --schema-version 2 --origin-family codex --worker-family claude \
  --thread-id "$CODEX_THREAD_ID" --turn-id "$CODEX_TURN_ID" \
  --task-family coding --profile host --config /path/to/bridge-config.json \
  --live-origin --verify-command '["npm","test"]' -- "Implement the requested change"
```

From a Claude origin, use `--origin-family claude --worker-family codex` and run `wait <job-id>` in the same session. For `delegate`, `wait` and `status`, an explicit `--thread-id` takes precedence. Otherwise the bridge reads `CLAUDE_SESSION_ID`, then `CLAUDE_CODE_SESSION_ID`, then the session hook’s `CODEX_COMPANION_SESSION_ID`. If all are absent, supply the same session UUID explicitly. A live waiter prints before acknowledgement; absent a waiter, use the durable inbox. A failed output must remain available for retry. Claude origins are not resumed as Codex sessions.

Independent verification uses Codex for a Claude worker and a fresh Claude verifier for a Codex worker, plus requested repository checks and extension gates. Mutation during verification, a failed gate, malformed evidence or an unavailable verifier prevents successful verification. The candidate remains unreleased; validate the final integrated artifacts before publishing.

`--config` selects an explicit configuration file; a missing or invalid explicit file, invalid extension, or rejected model fails before job creation. `--wait` enables live-origin handling and waits; `--live-origin` enables that handling without waiting. An origin waiter prints before acknowledging; if output fails, delivery remains retrievable. For Claude, retain the same session ID and account context when waiting. Inspect the result and receipt for the worker family, effective worker settings, verification and delivery evidence. Recovery retains the recorded schema and revalidates recorded extension and account decisions.
