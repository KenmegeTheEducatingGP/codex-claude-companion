import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bumpVersion, recoverInterruptedTransaction } from "../scripts/bump-version.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8").replaceAll("\r\n", "\n");
}

function workflowStep(source, name) {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `missing workflow step: ${name}`);
  const indent = lines[start].match(/^\s*/)?.[0].length ?? 0;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    const lineIndent = line.match(/^\s*/)?.[0].length ?? 0;
    if (line.trim().startsWith("- name: ") && lineIndent === indent) break;
    if (line.trim() && lineIndent < indent) break;
    end += 1;
  }
  return lines.slice(start, end).join("\n");
}

function workflowJob(source, name) {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `missing workflow job: ${name}`);
  let end = start + 1;
  while (end < lines.length && !/^  [a-zA-Z0-9_-]+:\s*$/.test(lines[end])) {
    end += 1;
  }
  return lines.slice(start, end).join("\n");
}

test("pull request workflow cancels superseded matrix runs", () => {
  const source = read(".github/workflows/pull-request-ci.yml");
  assert.match(source, /concurrency:/);
  assert.match(source, /group: pr-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}/);
  assert.match(source, /cancel-in-progress: true/);
});

test("pull request workflow proves the platform-neutral surface on minimum Node for Windows", () => {
  const source = read(".github/workflows/pull-request-ci.yml");
  assert.match(source, /windows-test:/);
  assert.match(source, /runs-on: windows-latest/);
  assert.match(source, /node-version: 18\.18\.0/);
  assert.match(source, /run: npm run lint/);
  assert.match(source, /run: npm run test:windows/);
  assert.match(source, /run: npm run pack:check/);
});

test("Windows smoke suite includes every hard-link publication suite", () => {
  const command = JSON.parse(read("package.json")).scripts["test:windows"].split(/\s+/);
  for (const suite of [
    "tests/terminal-markers.test.mjs", "tests/job-index.test.mjs", "tests/state.test.mjs",
    "test/bridge-input.test.mjs", "test/bridge-repair.test.mjs"
  ]) assert.ok(command.includes(suite), `Windows smoke suite must execute ${suite}`);
});

test("exactly the newest Linux matrix leg runs coverage instead of a second suite", () => {
  const source = read(".github/workflows/pull-request-ci.yml");
  const check = workflowJob(source, "check");
  assert.match(check, /runs-on: ubuntu-latest/);
  assert.match(check, /node-version:\s*\n\s*- 18\.18\.0\s*\n\s*- 20\s*\n\s*- 22/);
  assert.match(workflowStep(check, "Run full check"), /if: matrix\.node-version != 22\s*\n\s*run: npm run check/);
  assert.match(workflowStep(check, "Run full check with source coverage"), /if: matrix\.node-version == 22\s*\n\s*run: npm run lint && npm run test:coverage/);
  assert.equal((source.match(/npm run test:coverage/g) ?? []).length, 1);
  assert.equal(packageJson.scripts["test:coverage"], "node scripts/run-tests.mjs --experimental-test-coverage --test-reporter=./scripts/dev/coverage-reporter.mjs");
  // The coverage leg inlines `check`; keep them equivalent, and keep the dev-only reporter out of the package.
  assert.equal(packageJson.scripts.check, "npm run lint && npm test");
  assert.ok(!packageJson.files.some((entry) => "scripts/dev/coverage-reporter.mjs".startsWith(entry)), "coverage reporter must not be published");
  assert.doesNotMatch(packageJson.scripts["test:coverage"], /test-coverage-(?:lines|branches|functions)|test\/|tests\//);
});

test("pull request workflow runs the real tmux executor on macOS", () => {
  const source = read(".github/workflows/pull-request-ci.yml").replaceAll("\r\n", "\n");
  const macosJob = source.match(/\n  macos-tmux:\n([\s\S]*?)(?=\n  [a-z][a-z0-9-]*:\n|$)/)?.[0] ?? "";

  assert.match(macosJob, /runs-on: macos-latest/);
  assert.match(macosJob, /brew install tmux/);
  assert.match(macosJob, /run: npm ci/);
  assert.match(macosJob, /node --test test\/tmux-executor\.test\.mjs/);
});

test("release workflow binds manual recovery to the triggering tag for accurate OIDC provenance", () => {
  const source = read(".github/workflows/release.yml");
  const refGate = workflowStep(source, "Verify release workflow ref");
  const checkout = workflowStep(source, "Check out repository");

  assert.match(refGate, /GITHUB_REF/);
  assert.match(refGate, /refs\/tags\/\$\{RELEASE_TAG\}/);
  assert.match(checkout, /ref: \$\{\{ github\.ref \}\}/);
  assert.doesNotMatch(checkout, /refs\/tags\/\$\{\{ env\.RELEASE_TAG \}\}/);
});

const packageJson = JSON.parse(read("package.json"));

test("package test command uses shell-independent Node discovery", () => {
  // scripts/run-tests.mjs gives the run a private temporary root and hands discovery to `node --test`
  // itself (behaviour covered in test/run-tests.test.mjs), so no shell glob decides which files run.
  assert.equal(packageJson.scripts.test, "node scripts/run-tests.mjs");
  assert.match(packageJson.scripts["test:windows"], /^node scripts\/run-tests\.mjs /);
});

test("packed package installs working primary and compatibility command aliases", { timeout: 60_000 }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-claude-packed-bin-"));
  const packDirectory = path.join(tempRoot, "pack");
  const installPrefix = path.join(tempRoot, "install");
  fs.mkdirSync(packDirectory, { recursive: true });
  // Windows command shims cannot be execFile'd on current Node. Execute npm's
  // actual JavaScript CLI with npm's own runtime, without interpreting its arguments
  // through a shell. npm test/exec supplies its installed CLI path.
  const npm = process.platform === "win32" ? (process.env.npm_node_execpath ?? process.execPath) : "npm";
  const npmPrefix = process.platform === "win32" ? [process.env.npm_execpath ??
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")] : [];

  try {
    const packed = JSON.parse(execFileSync(
      npm,
      [...npmPrefix, "pack", "--json", "--ignore-scripts", "--pack-destination", packDirectory],
      { cwd: root, encoding: "utf8" }
    ));
    assert.equal(packed.length, 1);
    const tarball = path.join(packDirectory, packed[0].filename);
    execFileSync(
      npm,
      [...npmPrefix, "install", "--prefix", installPrefix, "--ignore-scripts", "--no-audit", "--no-fund", tarball],
      { cwd: tempRoot, encoding: "utf8" }
    );

    for (const alias of ["codex-claude", "codex-claude-review"]) {
      const executable = path.join(
        installPrefix,
        "node_modules",
        ".bin",
        `${alias}${process.platform === "win32" ? ".cmd" : ""}`
      );
      const result = spawnSync(executable, ["--help"], {
        cwd: tempRoot,
        encoding: "utf8",
        shell: process.platform === "win32"
      });
      assert.equal(result.status, 0, `${alias}: ${result.stderr || result.stdout}`);
      assert.match(result.stdout, /codex-claude workspace/);
      assert.match(result.stdout, /Compatibility alias:\s+codex-claude-review/);

      const invalid = spawnSync(executable, ["definitely-not-a-command"], {
        cwd: tempRoot,
        encoding: "utf8",
        shell: process.platform === "win32"
      });
      assert.equal(invalid.status, 2, `${alias}: ${invalid.stderr || invalid.stdout}`);
      assert.match(`${invalid.stdout}${invalid.stderr}`, /codex-claude workspace/);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("package files list excludes bump-version from the shipped tarball surface", () => {
  assert.ok(packageJson.files.includes("scripts/claude-review-companion.mjs"));
  assert.ok(packageJson.files.includes("scripts/validate-repo.mjs"));
  assert.ok(packageJson.files.includes("scripts/bin/"));
  assert.ok(packageJson.files.includes("scripts/lib/"));
  assert.ok(!packageJson.files.includes("scripts/"));
});

test("every script the published package.json runs is shipped in the package", () => {
  for (const [name, command] of Object.entries(packageJson.scripts)) {
    for (const [, file] of command.matchAll(/\bnode\s+(?!--)(\S+\.m?js)\b/g)) {
      const shipped = packageJson.files.some((entry) => entry === file || (entry.endsWith("/") && file.startsWith(entry)));
      assert.ok(shipped, `npm script "${name}" runs ${file}, which the package files list does not ship`);
    }
  }
});

test("bump-version checks the current release manifests", () => {
  assert.doesNotThrow(() => {
    execFileSync(process.execPath, ["scripts/bump-version.mjs", "--check"], {
      cwd: root,
      encoding: "utf8"
    });
  });
});

test("bump-version enforces Semantic Versioning identifier rules", () => {
  const invalidVersions = [
    "1.2.3-01",
    "1.2.3-alpha..1",
    "1.2.3-alpha.",
    "1.2.3+build..1",
    "1.2.3+build."
  ];

  for (const version of invalidVersions) {
    const result = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "bump-version.mjs"), "--check", version, "--root", root],
      { cwd: root, encoding: "utf8" }
    );
    assert.notEqual(result.status, 0, `${version} must be rejected`);
    assert.match(result.stderr, /Expected a valid Semantic Version/);
  }

  for (const version of ["1.2.3-alpha.1", "1.2.3+001"]) {
    const result = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "bump-version.mjs"), "--check", version, "--root", root],
      { cwd: root, encoding: "utf8" }
    );
    assert.doesNotMatch(result.stderr, /Expected a valid Semantic Version/, `${version} must be accepted`);
  }
});

test("bump-version updates the package and Codex plugin manifests", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bump-version-targets-"));
  fs.mkdirSync(path.join(tempRoot, ".codex-plugin"), { recursive: true });
  for (const relative of ["package.json", "package-lock.json", ".codex-plugin/plugin.json"]) {
    fs.copyFileSync(path.join(root, relative), path.join(tempRoot, relative));
  }

  execFileSync(process.execPath, [path.join(root, "scripts", "bump-version.mjs"), "9.9.9", "--root", tempRoot], {
    cwd: tempRoot,
    encoding: "utf8"
  });

  const packageJson = JSON.parse(fs.readFileSync(path.join(tempRoot, "package.json"), "utf8"));
  const packageLock = JSON.parse(fs.readFileSync(path.join(tempRoot, "package-lock.json"), "utf8"));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(tempRoot, ".codex-plugin", "plugin.json"), "utf8"));
  assert.equal(packageJson.version, "9.9.9");
  assert.equal(packageLock.version, "9.9.9");
  assert.equal(packageLock.packages[""].version, "9.9.9");
  assert.equal(pluginJson.version, "9.9.9");
});

test("bump-version validates every manifest before changing any file", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bump-version-atomic-"));
  fs.mkdirSync(path.join(tempRoot, ".codex-plugin"), { recursive: true });
  for (const relative of ["package.json", "package-lock.json"]) {
    fs.copyFileSync(path.join(root, relative), path.join(tempRoot, relative));
  }
  fs.writeFileSync(path.join(tempRoot, ".codex-plugin", "plugin.json"), "{ malformed\n", "utf8");

  const packageBefore = fs.readFileSync(path.join(tempRoot, "package.json"));
  const lockBefore = fs.readFileSync(path.join(tempRoot, "package-lock.json"));
  const result = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "bump-version.mjs"), "9.9.9", "--root", tempRoot],
    { cwd: tempRoot, encoding: "utf8" }
  );

  assert.notEqual(result.status, 0);
  assert.deepEqual(fs.readFileSync(path.join(tempRoot, "package.json")), packageBefore);
  assert.deepEqual(fs.readFileSync(path.join(tempRoot, "package-lock.json")), lockBefore);
});

test("bump-version preserves a concurrent manifest edit made after staging", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bump-version-concurrent-"));
  fs.mkdirSync(path.join(tempRoot, ".codex-plugin"), { recursive: true });
  for (const relative of ["package.json", "package-lock.json", ".codex-plugin/plugin.json"]) {
    fs.copyFileSync(path.join(root, relative), path.join(tempRoot, relative));
  }

  const packagePath = path.join(tempRoot, "package.json");
  const lockBefore = fs.readFileSync(path.join(tempRoot, "package-lock.json"));
  const pluginBefore = fs.readFileSync(path.join(tempRoot, ".codex-plugin", "plugin.json"));
  const concurrent = `${fs.readFileSync(packagePath, "utf8").trimEnd()}\n `;

  assert.throws(
    () => bumpVersion(tempRoot, "9.9.9", {
      beforeCommit() {
        fs.writeFileSync(packagePath, concurrent, "utf8");
      }
    }),
    /Manifest changed during version preparation: package\.json/
  );
  assert.equal(fs.readFileSync(packagePath, "utf8"), concurrent);
  assert.deepEqual(fs.readFileSync(path.join(tempRoot, "package-lock.json")), lockBefore);
  assert.deepEqual(fs.readFileSync(path.join(tempRoot, ".codex-plugin", "plugin.json")), pluginBefore);
});

test("bump-version never overwrites a manifest changed at the replacement boundary", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bump-version-replace-race-"));
  fs.mkdirSync(path.join(tempRoot, ".codex-plugin"), { recursive: true });
  const originals = new Map();
  for (const relative of ["package.json", "package-lock.json", ".codex-plugin/plugin.json"]) {
    fs.copyFileSync(path.join(root, relative), path.join(tempRoot, relative));
    originals.set(relative, fs.readFileSync(path.join(tempRoot, relative)));
  }

  const packagePath = path.join(tempRoot, "package.json");
  const concurrent = `${fs.readFileSync(packagePath, "utf8").trimEnd()}\n `;

  assert.throws(
    () => bumpVersion(tempRoot, "9.9.9", {
      beforeReplace({ index }) {
        if (index === 0) fs.writeFileSync(packagePath, concurrent, "utf8");
      }
    }),
    /Manifest changed at version replacement boundary: package\.json/
  );

  assert.equal(fs.readFileSync(packagePath, "utf8"), concurrent);
  assert.deepEqual(fs.readFileSync(path.join(tempRoot, "package-lock.json")), originals.get("package-lock.json"));
  assert.deepEqual(fs.readFileSync(path.join(tempRoot, ".codex-plugin", "plugin.json")), originals.get(".codex-plugin/plugin.json"));
  assert.ok(!fs.existsSync(path.join(tempRoot, ".codex-version-bump.transaction")));
});

test("bump-version rolls back every replacement when an in-process commit fails", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bump-version-rollback-"));
  fs.mkdirSync(path.join(tempRoot, ".codex-plugin"), { recursive: true });
  const originals = new Map();
  for (const relative of ["package.json", "package-lock.json", ".codex-plugin/plugin.json"]) {
    fs.copyFileSync(path.join(root, relative), path.join(tempRoot, relative));
    originals.set(relative, fs.readFileSync(path.join(tempRoot, relative)));
  }

  assert.throws(
    () => bumpVersion(tempRoot, "9.9.9", {
      afterReplace({ index }) {
        if (index === 0) throw new Error("injected replacement failure");
      }
    }),
    /injected replacement failure/
  );

  for (const [relative, original] of originals) {
    assert.deepEqual(fs.readFileSync(path.join(tempRoot, relative)), original, relative);
  }
  assert.ok(!fs.existsSync(path.join(tempRoot, ".codex-version-bump.transaction")));
});

test("bump-version recovers an abrupt process exit without leaving a canonical manifest absent", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bump-version-crash-"));
  fs.mkdirSync(path.join(tempRoot, ".codex-plugin"), { recursive: true });
  for (const relative of ["package.json", "package-lock.json", ".codex-plugin/plugin.json"]) {
    fs.copyFileSync(path.join(root, relative), path.join(tempRoot, relative));
  }

  const moduleUrl = new URL("../scripts/bump-version.mjs", import.meta.url).href;
  const childScript = [
    `import { bumpVersion } from ${JSON.stringify(moduleUrl)};`,
    `bumpVersion(${JSON.stringify(tempRoot)}, "9.9.9", {`,
    "  afterReplace({ index }) { if (index === 0) process.exit(91); }",
    "});"
  ].join("\n");
  const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: tempRoot,
    encoding: "utf8"
  });

  assert.equal(crashed.status, 91, crashed.stderr || crashed.stdout);
  for (const relative of ["package.json", "package-lock.json", ".codex-plugin/plugin.json"]) {
    assert.ok(fs.statSync(path.join(tempRoot, relative)).isFile(), `${relative} must remain present`);
  }
  assert.ok(fs.existsSync(path.join(tempRoot, ".codex-version-bump.transaction")));

  execFileSync(process.execPath, [path.join(root, "scripts", "bump-version.mjs"), "9.9.9", "--root", tempRoot], {
    cwd: tempRoot,
    encoding: "utf8"
  });

  const packageJson = JSON.parse(fs.readFileSync(path.join(tempRoot, "package.json"), "utf8"));
  const packageLock = JSON.parse(fs.readFileSync(path.join(tempRoot, "package-lock.json"), "utf8"));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(tempRoot, ".codex-plugin", "plugin.json"), "utf8"));
  assert.equal(packageJson.version, "9.9.9");
  assert.equal(packageLock.version, "9.9.9");
  assert.equal(packageLock.packages[""].version, "9.9.9");
  assert.equal(pluginJson.version, "9.9.9");
  assert.ok(!fs.existsSync(path.join(tempRoot, ".codex-version-bump.transaction")));
});

test("bump-version recovery distinguishes a stale reused PID from the original process", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bump-version-pid-reuse-"));
  fs.mkdirSync(path.join(tempRoot, ".codex-plugin"), { recursive: true });
  for (const relative of ["package.json", "package-lock.json", ".codex-plugin/plugin.json"]) {
    fs.copyFileSync(path.join(root, relative), path.join(tempRoot, relative));
  }

  const moduleUrl = new URL("../scripts/bump-version.mjs", import.meta.url).href;
  const childScript = [
    `import { bumpVersion } from ${JSON.stringify(moduleUrl)};`,
    `bumpVersion(${JSON.stringify(tempRoot)}, "9.9.9", {`,
    "  afterReplace({ index }) { if (index === 0) process.exit(92); }",
    "});"
  ].join("\n");
  const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: tempRoot,
    encoding: "utf8"
  });
  assert.equal(crashed.status, 92, crashed.stderr || crashed.stdout);

  const ownerPath = path.join(tempRoot, ".codex-version-bump.transaction", "owner.json");
  const owner = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
  owner.pid = process.pid;
  owner.processIdentity = "original-process-instance";
  fs.writeFileSync(ownerPath, `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600 });

  assert.throws(
    () => recoverInterruptedTransaction(tempRoot, {
      isProcessAlive: () => true,
      processIdentityLookup: () => "original-process-instance"
    }),
    /transaction is active/
  );

  const conflicts = recoverInterruptedTransaction(tempRoot, {
    isProcessAlive: () => true,
    processIdentityLookup: () => "reused-process-instance"
  });
  assert.deepEqual(conflicts, []);
  assert.equal(fs.existsSync(path.dirname(ownerPath)), false);
});

test("package.json shape supports public npm publish", () => {
  const packageJson = JSON.parse(read("package.json"));

  assert.notEqual(packageJson.private, true);
  assert.notEqual(packageJson.private, "true");
  assert.equal(packageJson.name, "codex-claude-companion");
  assert.match(packageJson.version, /^\d+\.\d+\.\d+/);
  assert.ok(Array.isArray(packageJson.files));
  assert.ok(packageJson.files.length > 0);
  assert.equal(typeof packageJson.repository?.url, "string");
  assert.match(packageJson.repository.url, /KenmegeTheEducatingGP\/codex-claude-companion/);
});

test("npmjs release configuration is public and trusted-publisher safe", () => {
  const packageJson = JSON.parse(read("package.json"));
  const workflow = read(".github/workflows/release.yml");
  const validateJob = workflowJob(workflow, "validate");
  const publishJob = workflowJob(workflow, "publish_npm");
  const githubReleaseJob = workflowJob(workflow, "github_release");

  assert.equal(packageJson.name, "codex-claude-companion");
  assert.match(
    packageJson.repository.url,
    /^(git\+)?https:\/\/github\.com\/KenmegeTheEducatingGP\/codex-claude-companion\.git$/
  );
  assert.deepEqual(packageJson.publishConfig, {
    registry: "https://registry.npmjs.org",
    access: "public"
  });
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /concurrency:[\s\S]{0,240}cancel-in-progress: false/);
  assert.doesNotMatch(workflow, /packages: write/);
  assert.match(workflow, /package-manager-cache: false/);
  assert.doesNotMatch(workflow, /^\s+cache: npm$/m);
  assert.doesNotMatch(workflow, /NODE_AUTH_TOKEN/);
  assert.doesNotMatch(workflow, /secrets\.NPM_TOKEN/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /release_tag:/);
  assert.match(workflow, /name: Verify release workflow ref/);
  assert.doesNotMatch(workflow, /github\.event\.repository\.default_branch/);
  assert.match(workflow, /ref: \$\{\{ github\.ref \}\}/);
  assert.match(workflow, /fetch-depth: 0/);
  assert.match(workflow, /NPMJS_PUBLISH_ENABLED/);
  assert.doesNotMatch(workflow, /npm pkg set private=false/);

  assert.match(validateJob, /permissions:\n      contents: read/);
  assert.doesNotMatch(validateJob, /id-token: write|contents: write/);
  assert.match(validateJob, /persist-credentials: false/);
  assert.match(validateJob, /npm run check/);
  assert.match(validateJob, /npm run pack:check/);
  assert.match(validateJob, /npm pack --json --pack-destination/);
  assert.match(validateJob, /sha256sum "\$PACKAGE_BASENAME" > package\.sha256/);
  assert.match(validateJob, /package\.integrity/);
  assert.match(validateJob, /actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9/);

  assert.match(publishJob, /permissions:\n      contents: read\n      id-token: write/);
  assert.doesNotMatch(publishJob, /contents: write|actions\/checkout|npm ci/);
  assert.match(publishJob, /actions\/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333/);
  assert.match(validateJob, /node-version: 24\.22\.0\r?\n/);
  assert.match(publishJob, /node-version: 24\.22\.0\r?\n/);
  assert.match(publishJob, /registry-url: https:\/\/registry\.npmjs\.org/);
  assert.equal(
    workflowStep(workflow, "Verify bundled npm for trusted publishing").trim(),
    '- name: Verify bundled npm for trusted publishing\n        run: test "$(npm --version)" = "11.19.1"'
  );
  assert.doesNotMatch(workflow, /npm install --global/);
  assert.match(publishJob, /sha256sum --check package\.sha256/);
  assert.match(publishJob, /Expected exactly one npm package artifact/);
  // Every registry poll revalidates npm's cache so a just-published version is seen promptly.
  assert.match(publishJob, /npm_view\(\) \{ npm view --prefer-online "\$@" 2>\/dev\/null \|\| true; \}/);
  assert.doesNotMatch(publishJob.replace(/npm_view\(\) \{[^\n]*\n/, ""), /\bnpm view /);
  assert.match(publishJob, /npm_view "\$\{PACKAGE_NAME\}@\$\{VERSION\}" version/);
  assert.match(publishJob, /verify_registry_integrity/);
  assert.match(publishJob, /npm_view "\$\{PACKAGE_NAME\}@\$\{VERSION\}" dist\.integrity/);
  assert.match(publishJob, /already exists with identical integrity; skipping npm publish/);
  assert.match(workflow, /PUBLISH_TAG="latest"/);
  assert.match(workflow, /SEMVER_WITHOUT_BUILD="\$\{PACKAGE_VERSION%%\+\*\}"/);
  assert.match(workflow, /if \[\[ "\$SEMVER_WITHOUT_BUILD" == \*-\* \]\]; then[\s\S]{0,120}PUBLISH_TAG="next"/);
  assert.match(publishJob, /npm publish "\$PACKAGE_FILE" --access public --tag "\$PUBLISH_TAG" > "\$PUBLISH_LOG" 2>&1/);
  // The step runs under bash -e without pipefail: a pipe after npm publish would hide its exit status.
  assert.doesNotMatch(publishJob, /npm publish [^\n]*\|/);
  // Only a version conflict waits for another run's publish; other failures stop immediately.
  assert.match(publishJob, /if ! grep -qi "previously published" "\$PUBLISH_LOG"; then\n\s+echo "npm publish failed[^\n]*"[^\n]*\n\s+exit 1/);
  // A relative "release-artifact/x.tgz" is parsed by npm as a GitHub shorthand spec (v1.2.0 tag run failed this way).
  assert.match(publishJob, /PACKAGE_FILE="\$PWD\/\$\{PACKAGES\[0\]\}"/);
  const integrityCheck = publishJob.match(/verify_registry_integrity\(\) \{[\s\S]*?^          \}/m)?.[0] ?? "";
  // 61 reads separated by 60 ten-second sleeps cover registry propagation
  // beyond the observed three-minute delay; a non-empty mismatch still fails.
  assert.match(integrityCheck, /for \(\(ATTEMPT=1; ATTEMPT<=61; ATTEMPT\+\+\)\); do/);
  assert.match(integrityCheck, /if \[ "\$ATTEMPT" -lt 61 \]; then sleep 10; fi/);
  assert.match(integrityCheck, /if \[ -n "\$registry_integrity" \]; then\s+break/);
  assert.match(integrityCheck, /if \[ -z "\$registry_integrity" \]; then\s+echo "::error::npm version \$\{PACKAGE_NAME\}@\$\{VERSION\} did not become available with integrity after 10 minutes\."\s+exit 1\s+fi/);
  assert.match(integrityCheck, /if \[ "\$registry_integrity" != "\$LOCAL_INTEGRITY" \]; then\s+echo "::error::npm artifact integrity for \$\{PACKAGE_NAME\}@\$\{VERSION\} did not match the validated tarball\."\s+exit 1/);
  // Leave room for setup, publishing, and dist-tag verification around the wait.
  assert.match(publishJob, /timeout-minutes: 40/);
  assert.match(publishJob, /RESOLVED_VERSION=""\n[ \t]+# [^\n]*\n[ \t]+for \(\(ATTEMPT=1; ATTEMPT<=61; ATTEMPT\+\+\)\); do\n[ \t]+RESOLVED_VERSION="\$\(npm_view "\$\{PACKAGE_NAME\}@\$\{PUBLISH_TAG\}" version\)"/);
  assert.match(publishJob, /npm_view "\$\{PACKAGE_NAME\}@\$\{PUBLISH_TAG\}" version/);
  assert.match(publishJob, /if \[ "\$RESOLVED_VERSION" != "\$VERSION" \]; then/);
  assert.match(publishJob, /npm dist-tag \$\{PUBLISH_TAG\} resolved to \$\{RESOLVED_VERSION:-<missing>\}, expected \$\{VERSION\}/);

  assert.match(githubReleaseJob, /needs: \[validate, publish_npm\]/);
  assert.match(githubReleaseJob, /needs\.publish_npm\.result == 'success'/);
  assert.match(githubReleaseJob, /permissions:\n      contents: write/);
  assert.doesNotMatch(githubReleaseJob, /id-token: write|actions\/checkout|npm ci/);
  assert.match(githubReleaseJob, /actions\/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333/);
  assert.match(githubReleaseJob, /sha256sum --check package\.sha256/);
  assert.match(githubReleaseJob, /GitHub release artifact does not match npm integrity/);
  assert.match(githubReleaseJob, /SEMVER_WITHOUT_BUILD="\$\{VERSION%%\+\*\}"/);
  assert.match(githubReleaseJob, /gh release view "v\$\{VERSION\}"/);
  assert.match(githubReleaseJob, /gh release edit "v\$\{VERSION\}"/);
  assert.match(githubReleaseJob, /gh release create "v\$\{VERSION\}"/);
  assert.match(githubReleaseJob, /--latest/);
  assert.match(githubReleaseJob, /--prerelease/);
  assert.doesNotMatch(workflow, /--access restricted/);
  assert.equal(workflow.indexOf(["npm", "pkg", "github", "com"].join(".")), -1);
});

test("release workflow fails closed when tag and package version differ", () => {
  const workflow = read(".github/workflows/release.yml");
  const contributing = read("CONTRIBUTING.md");
  const tagPatternMatch = workflow.match(/const tagPattern = \/(.+)\/; process\.exit/);

  assert.match(workflow, /Verify tag matches package version/);
  assert.match(workflow, /id: tag-version-gate/);
  assert.match(workflow, /PACKAGE_VERSION="\$\(node -p "require\('\.\/package\.json'\)\.version"\)"/);
  assert.match(workflow, /RELEASE_TAG: \$\{\{ github\.event_name == 'workflow_dispatch'/);
  assert.match(workflow, /Release tag '\$RELEASE_TAG' is not a supported semantic-version tag/);
  assert.ok(tagPatternMatch, "release workflow must expose its exact SemVer tag pattern");
  const tagPattern = new RegExp(tagPatternMatch[1]);
  for (const tag of ["v1.2.3", "v1.2.3-alpha.1", "v1.2.3+build.1", "v0.0.0-0+meta"]) {
    assert.equal(tagPattern.test(tag), true, `${tag} must be accepted`);
  }
  for (const tag of ["1.2.3", "v01.2.3", "v1.2.3.foo", "v1.2.3-01", "v1.2.3+build..1"]) {
    assert.equal(tagPattern.test(tag), false, `${tag} must be rejected`);
  }
  assert.match(workflow, /git rev-parse HEAD/);
  assert.match(workflow, /git rev-parse --verify "refs\/tags\/\$\{RELEASE_TAG\}\^\{commit\}"/);
  assert.match(workflow, /Checked-out commit \$\{CHECKED_OUT_COMMIT\} does not match tag \$\{RELEASE_TAG\} commit \$\{TAG_COMMIT\}/);
  assert.match(workflow, /TAG_VERSION="\$\{RELEASE_TAG#v\}"/);
  assert.match(workflow, /Release tag v\$\{TAG_VERSION\} does not match package\.json version \$\{PACKAGE_VERSION\}/);
  assert.match(workflow, /printf 'version=%s\\n' "\$PACKAGE_VERSION"/);
  assert.match(contributing, /tag and package version differ/);
  assert.match(contributing, /1\.0\.3-rc\.1/);
});

test("release runbooks require npm trusted publishing without long-lived tokens", () => {
  for (const relativePath of [
    "CONTRIBUTING.md",
    "README.md",
    "docs/NPM_PUBLISH_CHECKLIST.md"
  ]) {
    const source = read(relativePath);

    assert.match(source, /npm\s+trusted\s+publish(?:er|ing)/i, relativePath);
    assert.doesNotMatch(source, /NPM_TOKEN/, relativePath);
    assert.doesNotMatch(source, /NODE_AUTH_TOKEN/, relativePath);
  }

  const contributing = read("CONTRIBUTING.md");
  const checklist = read("docs/NPM_PUBLISH_CHECKLIST.md");
  assert.match(contributing, /id-token: write/);
  assert.match(checklist, /release\.yml/);
  assert.match(checklist, /allowed action[^\n]*npm publish/i);
});

test("1.3.0 is stable in the documentation and npm publication still needs the owner", () => {
  const checklist = read("docs/NPM_PUBLISH_CHECKLIST.md");
  assert.match(checklist, /Publishing 1\.3\.0 on npm requires the owner's explicit instruction\./);
  assert.match(checklist, /After stable publication, the default version and `latest` must be `1\.3\.0`/);
  const changes = read("CHANGELOG.md").split("## [1.2.0] — 2026-10-18")[0];
  assert.match(changes, /^## \[1\.3\.0\] — 2026-12-\d{2}$/m);
  assert.match(changes, /Stable release with durable schema v2 jobs from Codex to Claude and from\s+Claude to Codex/);
  assert.doesNotMatch(changes, /\[Unreleased\]|arrive in a later change/i);
  assert.match(checklist, /current release target is `1\.3\.0` \(stable\)/);
  // release.yml copies the notes to the GitHub release page, where a relative link leads nowhere.
  assert.doesNotMatch(read("RELEASE_NOTES_v1.3.0.md"), /\]\((?!https:\/\/)/);
  for (const file of [
    "README.md", "RELEASE_NOTES_v1.3.0.md",
    "docs/bridge-capabilities.md", "docs/bridge-migration.md", "docs/bridge-runtime-compatibility.md"
  ]) {
    const source = read(file);
    assert.match(source, /`codex-claude-companion@1\.3\.0` is the current stable release on npm\s+dist-tag `latest`/, file);
    assert.doesNotMatch(source, /1\.3\.0[^\n]*(?:unreleased|draft|candidate)|(?:unreleased|draft|candidate)[^\n]*1\.3\.0/i, file);
  }
});

test("README release docs do not pin stale package versions", () => {
  const readme = read("README.md");
  assert.doesNotMatch(readme, /package\.json` version `\d+\.\d+\.\d+`/);
  assert.doesNotMatch(readme, /v1\.0\.10/);
  assert.match(readme, /package\.json` version `X\.Y\.Z`/);
  assert.match(readme, /tag `vX\.Y\.Z`/);
});

test("public-facing docs do not contain private local machine paths", () => {
  for (const relativePath of [
    "README.md",
    "commands/review.md",
    "commands/adversarial-review.md",
    "commands/elite-review.md",
    "commands/deep-review.md",
    "commands/security-review.md",
    "commands/workspace.md",
    "commands/delegate.md",
    "commands/wait.md",
    "commands/logs.md",
    "commands/recover.md",
    "commands/list.md",
    "commands/attach.md",
    "commands/send.md",
    "commands/bridge-doctor.md",
    "commands/doctor.md",
    "commands/setup.md",
    "commands/status.md",
    "commands/result.md",
    "commands/cancel.md"
  ]) {
    assert.doesNotMatch(read(relativePath), /\/Users\/kenmege/, relativePath);
  }
});

test("public trust metadata is attribution-safe and precise", () => {
  const notice = read("NOTICE");
  const packageJson = JSON.parse(read("package.json"));
  const plugin = JSON.parse(read(".codex-plugin/plugin.json"));
  const claudeMarketplace = JSON.parse(read(".claude-plugin/marketplace.json"));
  const readme = read("README.md");
  const security = read("SECURITY.md");
  const bug = read(".github/ISSUE_TEMPLATE/bug_report.yml");
  const historicalLaunchNotes = [
    "RELEASE_NOTES_v1.0.2.md",
    "RELEASE_NOTES_v1.0.3.md",
    "RELEASE_NOTES_v1.0.9.md"
  ].map(read).join("\n");
  const currentReleaseNotes = read(`RELEASE_NOTES_v${packageJson.version}.md`);

  assert.match(notice, /Copyright 2026 Kennedy Umege/);
  assert.match(notice, /Copyright 2026 OpenAI/);
  assert.deepEqual(plugin.interface.capabilities, ["Interactive", "Read", "Write"]);
  assert.equal(packageJson.bin["codex-claude"], "scripts/claude-review-companion.mjs");
  assert.equal(claudeMarketplace.owner.name, "Kennedy Umege");
  assert.doesNotMatch(claudeMarketplace.owner.name, /OpenAI/);
  assert.match(readme, /Windows is not a supported v1 platform/);
  assert.doesNotMatch(readme, /macOS, Linux, and Windows are supported/);
  assert.equal(readme.includes("scorecard.dev"), false);
  assert.equal(readme.includes("api.scorecard.dev"), false);
  assert.match(readme, /openai\/codex-plugin-cc/);
  assert.match(readme, /not affiliated with or endorsed by OpenAI or Anthropic/i);
  assert.match(readme, /OpenAI's Apache-2\.0 Codex plugin reference/);
  assert.equal(
    security.includes("github.com/KenmegeTheEducatingGP/codex-claude-companion/security/advisories/new"),
    true
  );
  assert.equal(
    bug.includes("npm ls -g codex-claude-companion") || bug.includes("codex-claude-review --version"),
    true
  );
  assert.doesNotMatch(bug, /@kenmege\/codex-plugin-cc/);
  assert.doesNotMatch(historicalLaunchNotes, /GPT-5\.5|gpt-5\.5/);
  assert.equal(plugin.name, "claude-review");
  assert.equal(plugin.interface.displayName, "Codex-Claude Bridge");
  assert.match(readme, /durable Codex-to-Claude control plane/i);
  assert.match(readme, /separate ephemeral, read-only\s+Codex process/i);
  assert.match(readme, /\/claude-review:delegate/);
  assert.match(security, /cooperative same-UID host trust/i);
  assert.match(security, /not a multi-tenant\s+security sandbox/i);
  assert.match(currentReleaseNotes, /Codex-supervised Claude coding workspace/);
  assert.match(currentReleaseNotes, /never launches a nested\s+Codex process/);
});

test("internal prompt artifacts are not tracked for public release", () => {
  const trackedPromptFiles = execFileSync("git", ["ls-files", "docs/*_PROMPT.md"], {
    cwd: root,
    encoding: "utf8"
  }).trim();
  assert.equal(trackedPromptFiles, "");
  assert.match(read(".gitignore"), /^docs\/\*_PROMPT\.md$/m);
});

test("release hygiene grep scope preserves reviewer WebFetch allowlist domains", () => {
  const contributing = read("CONTRIBUTING.md");
  const claude = read("scripts/lib/claude.mjs");
  assert.match(claude, /https:\/\/registry\.npmjs\.org\/\*/);
  assert.match(contributing, /scripts\/lib\/claude\.mjs/);
  assert.match(contributing, /WebFetch allowlist/);
});

test("Copilot code review instructions are present for GitHub review agents", () => {
  const source = read(".github/copilot-instructions.md");
  assert.match(source, /Copilot Code Review Instructions/);
  assert.match(source, /security-sensitive CLI plugin/);
  assert.match(source, /JSON schemas and `validateStructuredReviewOutput` stay in sync/);
});

test("Claude Code workflow is pinned, current, and auth-gated", () => {
  const workflow = read(".github/workflows/claude.yml");
  const prompt = read(".github/claude-review-prompt.md");
  const readme = read("README.md");
  const contributing = read("CONTRIBUTING.md");
  const autoReviewJob = workflowJob(workflow, "auto-review");
  const autoReviewFederationStep = workflowStep(workflow, "Run Claude auto review with workload identity");
  const autoReviewOauthStep = workflowStep(workflow, "Run Claude auto review with OAuth");
  const autoReviewApiKeyStep = workflowStep(workflow, "Run Claude auto review with API key");
  const interactiveOauthStep = workflowStep(workflow, "Run Claude interactive response with OAuth");
  const interactiveApiKeyStep = workflowStep(workflow, "Run Claude interactive response with API key");
  const interactiveFederationStep = workflowStep(workflow, "Run Claude interactive response with workload identity");

  // Auto-review runs once per ready PR (cost control), never on drafts or every push.
  assert.match(workflow, /pull_request:\n(?:[ \t]+#[^\n]*\n)*[ \t]+types: \[opened, ready_for_review, reopened\]/);
  assert.doesNotMatch(workflow.split("\njobs:")[0], /synchronize/);
  assert.match(workflow, /github\.event_name == 'pull_request' &&\s+github\.event\.pull_request\.draft == false &&/);
  assert.match(workflow, /anthropics\/claude-code-action@[a-f0-9]{40}/);
  assert.doesNotMatch(workflow, /anthropics\/claude-code-action@v1/);
  assert.doesNotMatch(workflow, /^\s+mode:/m);
  assert.doesNotMatch(workflow, /prompt-file:/);
  assert.match(workflow, /Run Claude auto review with OAuth/);
  assert.match(workflow, /Run Claude auto review with API key/);
  assert.match(workflow, /Run Claude interactive response with OAuth/);
  assert.match(workflow, /Run Claude interactive response with API key/);
  assert.match(autoReviewJob, /timeout-minutes: 30/);
  for (const step of [autoReviewFederationStep, autoReviewOauthStep, autoReviewApiKeyStep,
    interactiveFederationStep, interactiveOauthStep, interactiveApiKeyStep]) {
    assert.match(step, /uses: anthropics\/claude-code-action@[a-f0-9]{40}(?:\s|$)/);
    assert.match(step, /--model opus/);
    assert.match(step, /--max-turns 80/);
    assert.match(step, /--disallowedTools Edit Write NotebookEdit Bash BashOutput KillShell/);
  }
  assert.match(workflow, /anthropic_api_key: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/);
  assert.match(workflow, /claude_code_oauth_token: \$\{\{ secrets\.CLAUDE_CODE_OAUTH_TOKEN \}\}/);
  assert.match(workflow, /Verify Claude auth configured/);
  assert.match(workflow, /Claude Code Action requires workload identity federation .*ANTHROPIC_FEDERATION_RULE_ID.*ANTHROPIC_ORGANIZATION_ID.*CLAUDE_CODE_OAUTH_TOKEN.*ANTHROPIC_API_KEY/);
  assert.match(workflow, /IS_UNTRUSTED_FORK_PR/);
  assert.match(workflow, /does not pass repository Actions secrets to forked pull_request workflows/);
  assert.match(workflow, /--append-system-prompt/);
  assert.match(workflow, /HEAD_SHA=\$\(gh api "repos\/\$\{\{ github\.repository \}\}\/pulls\/\$\{PR_NUM\}" --jq '\.head\.sha'\)/);
  assert.match(workflow, /echo "head_sha=\$\{HEAD_SHA\}" >> "\$GITHUB_OUTPUT"/);
  assert.match(workflow, /ref: \$\{\{ steps\.resolve_pr_head\.outputs\.head_sha \|\| github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/);
  assert.match(interactiveOauthStep, /--max-turns 80/);
  assert.match(interactiveApiKeyStep, /--max-turns 80/);
  assert.doesNotMatch(interactiveOauthStep, /--max-turns 10/);
  assert.doesNotMatch(interactiveApiKeyStep, /--max-turns 10/);
  assert.match(workflow, /--model opus/);
  assert.doesNotMatch(workflow, /claude-opus-4-7/);
  assert.match(prompt, /Trust boundary:/);
  assert.match(prompt, /Review priorities, in order:/);
  assert.match(readme, /Reviewer Composition/);
  assert.match(readme, /Claude \(Anthropic Opus alias\)/);
  assert.match(contributing, /Working With Reviewers/);
  assert.match(contributing, /ANTHROPIC_API_KEY/);
});

test("Claude auth selects federation before OAuth and API keys with fork exclusion in both jobs", () => {
  const workflow = read(".github/workflows/claude.yml");
  assert.match(workflow, /^  id-token: write$/m);
  for (const [jobName, label] of [["auto-review", "auto review"], ["interactive", "interactive response"]]) {
    const job = workflowJob(workflow, jobName);
    const preflight = workflowStep(job, jobName === "auto-review"
      ? "Verify Claude auth configured" : "Verify Claude auth configured + fork-PR guard");
    assert.match(preflight, /^        id: preflight$/m);
    assert.match(job, /HAS_ANTHROPIC_FEDERATION: \$\{\{ vars\.ANTHROPIC_FEDERATION_RULE_ID != '' && vars\.ANTHROPIC_ORGANIZATION_ID != '' \}\}/);
    assert.match(preflight, /if \[ "\$IS_UNTRUSTED_FORK_PR" = "true" \]/);
    if (jobName === "interactive") {
      assert.match(preflight, /\|\| \[ "\$IC_FORK" = "true" \]/);
      for (const field of ["comment", "review", "issue"]) {
        assert.ok(job.includes(`contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.${field}.author_association)`));
      }
      const lookup = workflowStep(job, "Resolve PR head for issue_comment events");
      assert.match(lookup, /if: github\.event_name == 'issue_comment' && github\.event\.issue\.pull_request != null/);
      assert.match(lookup, /if \[ "\$\{HEAD_REPO\}" = "\$\{\{ github\.repository \}\}" \]; then\s+echo "is_fork=false" >> "\$GITHUB_OUTPUT"\s+else\s+echo "is_fork=true" >> "\$GITHUB_OUTPUT"/);
    }
    assert.match(preflight, /::notice::[^\n]+\n\s+echo "mode=skip" >> "\$GITHUB_OUTPUT"\s+exit 0\s+fi\s+if \[ "\$HAS_ANTHROPIC_FEDERATION" = "true" \]; then\s+echo "mode=federation" >> "\$GITHUB_OUTPUT"\s+elif \[ "\$HAS_CLAUDE_CODE_OAUTH_TOKEN" = "true" \]; then\s+echo "mode=oauth" >> "\$GITHUB_OUTPUT"\s+elif \[ "\$HAS_ANTHROPIC_API_KEY" = "true" \]; then\s+echo "mode=api" >> "\$GITHUB_OUTPUT"\s+else\s+echo "::error::[^\n]+\n\s+exit 1\s+fi/);
    assert.match(workflowStep(job, "Check out repository"), /if: steps\.preflight\.outputs\.mode != 'skip'/);
    assert.match(workflowStep(job, "Check out repository"), /persist-credentials: false/);
    for (const [mode, suffix, input] of [["federation", "workload identity", null],
      ["oauth", "OAuth", "claude_code_oauth_token"], ["api", "API key", "anthropic_api_key"]]) {
      const step = workflowStep(job, `Run Claude ${label} with ${suffix}`);
      assert.match(step, new RegExp(`if: steps\\.preflight\\.outputs\\.mode == '${mode}'`));
      if (input) {
        assert.match(step, new RegExp(`^          ${input}: \\$\\{\\{ secrets\\.`, "m"));
      } else {
        for (const name of ["FEDERATION_RULE_ID", "ORGANIZATION_ID", "SERVICE_ACCOUNT_ID", "WORKSPACE_ID"]) {
          assert.ok(step.includes("anthropic_" + name.toLowerCase() + ": ${{ vars.ANTHROPIC_" + name + " }}"));
        }
        assert.doesNotMatch(step, /^\s+(?:anthropic_api_key|claude_code_oauth_token):/m);
        assert.ok(!step.includes("secrets."), "federation step must not reference secrets");
      }
      if (jobName === "auto-review") {
        assert.match(step, /use_sticky_comment: true/);
        assert.match(step, /prompt: \$\{\{ env\.CLAUDE_AUTO_REVIEW_PROMPT \}\}/);
        // With a prompt, pull_request runs use agent mode, which has no comment and no posting tool:
        // without track_progress the review was computed and never posted.
        assert.match(step, /^          track_progress: true$/m);
        const allowed = [...step.matchAll(/--allowedTools ([^\n]+)/g)].map((match) => match[1].trim());
        assert.deepEqual(allowed, ["mcp__github_inline_comment__create_inline_comment"]);
        assert.match(step, /--disallowedTools Edit Write NotebookEdit Bash BashOutput KillShell/);
      } else {
        assert.match(step, /--append-system-prompt "\$\{\{ env\.CLAUDE_INTERACTIVE_PROMPT \}\}"/);
      }
    }
  }
  for (const relativePath of ["CONTRIBUTING.md", "SECURITY.md", "docs/security/claude-workflow.md"]) {
    const doc = read(relativePath);
    assert.match(doc, /preferred[\s\S]{0,80}keyless|keyless[\s\S]{0,80}preferred/i);
    for (const name of ["FEDERATION_RULE_ID", "ORGANIZATION_ID", "SERVICE_ACCOUNT_ID", "WORKSPACE_ID"]) {
      assert.ok(doc.includes(`ANTHROPIC_${name}`), relativePath);
    }
    assert.match(doc, /CLAUDE_CODE_OAUTH_TOKEN/);
    assert.match(doc, /ANTHROPIC_API_KEY/);
    assert.match(doc, /repository variables/i);
  }
});

test("public launch community files and release notes are present", () => {
  const codeowners = read(".github/CODEOWNERS");
  const bug = read(".github/ISSUE_TEMPLATE/bug_report.yml");
  const feature = read(".github/ISSUE_TEMPLATE/feature_request.yml");
  const security = read(".github/ISSUE_TEMPLATE/security_report.yml");
  const issueConfig = read(".github/ISSUE_TEMPLATE/config.yml");
  const prTemplate = read(".github/PULL_REQUEST_TEMPLATE.md");
  const conduct = read("CODE_OF_CONDUCT.md");
  const releaseNotes = read("RELEASE_NOTES_v1.0.3.md");

  assert.match(codeowners, /^\*\s+@Kenmege/m);
  assert.match(codeowners, /CODEOWNERS only auto-requests humans\/teams with/);
  assert.match(bug, /Claude CLI version/);
  assert.match(bug, /Sanitized log tail/);
  assert.match(feature, /Affected review lane\(s\)/);
  assert.match(security, /Do not include exploit details in a public issue/);
  assert.match(issueConfig, /blank_issues_enabled: false/);
  assert.match(prTemplate, /No tokens, API keys, or credentials/);
  assert.match(conduct, /Contributor Covenant/);
  assert.match(releaseNotes, /v1\.0\.3/);
  assert.match(releaseNotes, /first public OSS release/);
  assert.match(releaseNotes, /Security Hardening/);
});

test("security docs describe inherit-mcp Task subagent trust expansion", () => {
  const architecture = read("docs/architecture.md");
  const security = read("SECURITY.md");
  for (const source of [architecture, security]) {
    assert.match(source, /--inherit-mcp/);
    assert.match(source, /Task subagents?/i);
    assert.match(source, /second-order trust expansion|expands trust indirectly/i);
    assert.equal(source.includes("docs.anthropic.com/en/docs/claude-code/sub-agents"), true);
  }
});

test("public docs document the add-dir boundary override", () => {
  const readme = read("README.md");
  const security = read("SECURITY.md");
  for (const source of [readme, security]) {
    assert.match(source, /CODEX_CLAUDE_ADD_DIR_BOUNDARY/);
    assert.match(source, /--add-dir/);
    assert.match(source, /workspace root/);
  }
});

test("workspace documentation promises stdin prompt transport", () => {
  const readme = read("README.md");
  const architecture = read("docs/architecture.md");
  const changelog = read("CHANGELOG.md");

  assert.match(readme, /delivered to Claude over stdin instead of the process argument list/);
  assert.match(architecture, /coding request is piped over stdin rather than included in process arguments/);
  assert.match(changelog, /transported to Claude over stdin/);
  assert.doesNotMatch(architecture, /--bg \"coding request\"/);
});

test("release checklist documents npmjs publish switch and v-tag trigger", () => {
  const source = read("CONTRIBUTING.md");
  assert.match(source, /NPMJS_PUBLISH_ENABLED=true/);
  assert.match(source, /npm trusted publisher/);
  assert.match(source, /GitHub OIDC identity/);
  assert.match(source, /v1\.0\.3/);
  assert.match(source, /matching the package version exactly/);
  assert.match(source, /RELEASE_NOTES_v\$\{VERSION\}\.md/);
  assert.match(source, /generated stub/);
});

test("architecture docs reference the exported structured parser name", () => {
  const source = read("docs/architecture.md");
  assert.match(source, /parseClaudeStructuredOutput/);
  assert.doesNotMatch(source, new RegExp("parseClaudeStructured" + "Review"));
});

test("repository validation accepts fork-renamed local marketplace names", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-plugin-cc-fork-"));
  try {
    fs.cpSync(root, tempRoot, {
      recursive: true,
      filter(source) {
        const relative = path.relative(root, source);
        return (
          relative !== ".git" &&
          !relative.startsWith(".git/") &&
          relative !== ".claude-review" &&
          !relative.startsWith(".claude-review/")
        );
      }
    });
    const marketplacePath = path.join(tempRoot, ".agents/plugins/marketplace.json");
    const marketplace = JSON.parse(fs.readFileSync(marketplacePath, "utf8"));
    marketplace.name = "my-forked-review-marketplace";
    fs.writeFileSync(marketplacePath, `${JSON.stringify(marketplace, null, 2)}\n`);

    const output = execFileSync("node", ["scripts/validate-repo.mjs"], {
      cwd: tempRoot,
      encoding: "utf8"
    });
    assert.match(output, /Repository validation passed/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("repository validation works from paths containing spaces and Unicode", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "codex-plugin-path-"));
  const tempRoot = path.join(parent, "plugin review 雪");
  try {
    fs.cpSync(root, tempRoot, {
      recursive: true,
      filter(source) {
        const relative = path.relative(root, source);
        return (
          relative !== ".git" &&
          !relative.startsWith(".git/") &&
          relative !== ".claude-review" &&
          !relative.startsWith(".claude-review/")
        );
      }
    });

    const output = execFileSync(process.execPath, ["scripts/validate-repo.mjs"], {
      cwd: tempRoot,
      encoding: "utf8"
    });
    assert.match(output, /Repository validation passed/);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("relative links in the packaged README resolve to packaged files", () => {
  // npm renders the packaged README; a relative link to an unpackaged file is broken there.
  const files = JSON.parse(read("package.json")).files;
  const packaged = (target) => files.some((entry) => entry.endsWith("/") ? target.startsWith(entry) : target === entry);
  const targets = [...read("README.md").matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1].split("#")[0])
    .filter((target) => target && !/^[a-z][a-z0-9+.-]*:/i.test(target));
  assert.ok(targets.length > 0);
  for (const target of targets) {
    assert.ok(packaged(target.replace(/^\.\//, "")), `README links to unpackaged ${target}`);
  }
});
