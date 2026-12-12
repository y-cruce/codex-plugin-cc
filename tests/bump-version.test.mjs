import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "bump-version.mjs");

function writeJson(filePath, json) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function makeVersionFixture() {
  const root = makeTempDir();

  writeJson(path.join(root, "package.json"), {
    name: "@openai/codex-plugin-cc",
    version: "1.0.2"
  });
  writeJson(path.join(root, "package-lock.json"), {
    name: "@openai/codex-plugin-cc",
    version: "1.0.2",
    lockfileVersion: 3,
    packages: {
      "": {
        name: "@openai/codex-plugin-cc",
        version: "1.0.2"
      }
    }
  });
  writeJson(path.join(root, "plugins", "codex", ".claude-plugin", "plugin.json"), {
    name: "codex",
    version: "1.0.2"
  });
  writeJson(path.join(root, "plugins", "heads-up", ".claude-plugin", "plugin.json"), {
    name: "heads-up",
    version: "1.0.2"
  });
  writeJson(path.join(root, ".claude-plugin", "marketplace.json"), {
    metadata: {
      version: "1.0.2"
    },
    plugins: [
      {
        name: "codex",
        version: "1.0.2",
        source: "./plugins/codex"
      },
      {
        name: "heads-up",
        version: "1.0.2",
        source: "./plugins/heads-up"
      }
    ]
  });

  return root;
}

test("bump-version updates every release manifest", () => {
  const root = makeVersionFixture();

  const result = run("node", [SCRIPT, "--root", root, "1.2.3"], {
    cwd: ROOT
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(path.join(root, "package.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "package-lock.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "package-lock.json")).packages[""].version, "1.2.3");
  assert.equal(readJson(path.join(root, "plugins", "codex", ".claude-plugin", "plugin.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "plugins", "heads-up", ".claude-plugin", "plugin.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, ".claude-plugin", "marketplace.json")).metadata.version, "1.2.3");
  assert.equal(readJson(path.join(root, ".claude-plugin", "marketplace.json")).plugins[0].version, "1.2.3");
  assert.equal(readJson(path.join(root, ".claude-plugin", "marketplace.json")).plugins[1].version, "1.2.3");
});

test("bump-version check mode reports stale metadata", () => {
  const root = makeVersionFixture();
  writeJson(path.join(root, "package.json"), {
    name: "@openai/codex-plugin-cc",
    version: "1.0.3"
  });

  const result = run("node", [SCRIPT, "--root", root, "--check"], {
    cwd: ROOT
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plugins\/codex\/\.claude-plugin\/plugin\.json version/);
  assert.match(result.stderr, /plugins\/heads-up\/\.claude-plugin\/plugin\.json version/);
  assert.match(result.stderr, /\.claude-plugin\/marketplace\.json metadata\.version/);
  assert.match(result.stderr, /\.claude-plugin\/marketplace\.json plugins\[heads-up\]\.version/);
});

test("the plugin root declares the runtime dependencies the installed copy imports", () => {
  // Claude Code installs a plugin's npm dependencies only when the plugin root
  // -- what the marketplace ships, `plugins/codex` -- holds both a package.json
  // and a supported lockfile; it then runs `npm ci --ignore-scripts` there. A
  // dependency declared only at the repository root never reaches the installed
  // copy, which is how 1.3.1 shipped an ACP driver that could not load its SDK.
  const root = readJson(path.join(ROOT, "package.json"));
  const runtime = readJson(path.join(ROOT, "plugins", "codex", "package.json"));
  const lock = readJson(path.join(ROOT, "plugins", "codex", "package-lock.json"));
  assert.deepEqual(runtime.dependencies, root.dependencies);
  assert.deepEqual(lock.packages[""].dependencies, runtime.dependencies);
  // The lockfile travels to every user, so the registry it names is theirs too.
  // A lockfile written with --omit-lockfile-registry-resolved is valid and has
  // no `resolved` at all, so every external entry must carry one or the check
  // passes by having nothing to look at.
  const external = Object.entries(lock.packages).filter(([name]) => name);
  assert.ok(external.length > 0);
  for (const [name, entry] of external) {
    assert.ok(entry.resolved?.startsWith("https://registry.npmjs.org/"), `${name} resolves to ${entry.resolved}`);
  }
  // npm 6 reads a version 2 lockfile and fails on a version 3 one; the plugin
  // asks for Node 18.18, where npm is 9, but npm is whatever is on the PATH of
  // the machine Claude Code installs on.
  assert.equal(lock.lockfileVersion, 2);
});
