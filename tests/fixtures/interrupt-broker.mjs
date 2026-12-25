// Executed only by the interruption regression. Use the normal CLI launch
// path so the detached broker outlives the short-lived CLI process.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadBrokerSession } from "../../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { buildEnv, installFakeCodex } from "../fake-codex-fixture.mjs";
import { cleanupLeakedBrokers, initGitRepo, makeTempDir, run } from "../helpers.mjs";

const cli = fileURLToPath(new URL("../../plugins/codex/scripts/codex-companion.mjs", import.meta.url));

test("hold a real broker until interrupted", async (t) => {
  const repo = makeTempDir();
  const bin = makeTempDir();
  process.env.CLAUDE_PLUGIN_DATA = makeTempDir();
  installFakeCodex(bin);
  initGitRepo(repo);
  t.after(() => cleanupLeakedBrokers());
  const result = run(process.execPath, [cli, "task", "check the fixture"], { cwd: repo, env: buildEnv(bin) });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const session = loadBrokerSession(repo);
  assert.ok(session, "the CLI must use a real detached broker");
  const state = JSON.parse(fs.readFileSync(path.join(bin, "fake-codex-state.json"), "utf8"));
  const report = process.env.RUN_TESTS_REPORT;
  fs.writeFileSync(report + ".tmp", JSON.stringify({
    repo, session, owner: process.pid, server: state.appServerPid, parent: state.appServerParent
  }));
  fs.renameSync(report + ".tmp", report);
  await new Promise(resolve => setTimeout(resolve, 30_000));
});
