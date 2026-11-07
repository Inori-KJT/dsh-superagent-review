#!/usr/bin/env node
/**
 * Publish the built package (compiled lib/ plus bundled assets) to
 * registry.npmmirror.com, the npm mirror that stays reachable inside
 * corporate networks where registry.npmjs.org is slow or blocked.
 *
 * What it does, in order:
 *   1. Preflight: node version, package name/version, clean git tree,
 *      registry reachability, and a version conflict check (the target
 *      version must not already exist on the registry).
 *   2. Build: `npm run build`, so the tarball always ships fresh artifacts.
 *   3. Publish: `npm publish` against the npmmirror registry with a
 *      throwaway userconfig that carries the auth token. Lifecycle scripts
 *      stay disabled because step 2 already produced the artifacts.
 *   4. Verify: poll `npm view <name>@<version>` until the version shows up,
 *      then print install hints.
 *
 * Packages marked `"private": true` are unpacked for publishing: the flag is
 * removed from package.json transiently and restored byte for byte in a
 * finally block, so the repository never becomes publishable by accident.
 *
 * Usage:
 *   node scripts/publish-npmmirror.mjs [--dry-run] [--tag <dist-tag>]
 *       [--registry <url>] [--skip-build] [--allow-dirty]
 *
 * Flags:
 *   --dry-run       Rehearse everything (preflight, build, pack) without
 *                   uploading. No auth token required. A version conflict is
 *                   reported as a warning instead of an error.
 *   --tag <tag>     dist-tag to publish under (default: latest).
 *   --registry <u>  Target registry (default: https://registry.npmmirror.com).
 *   --skip-build    Assume lib/ is already built (CI reuse).
 *   --allow-dirty   Publish despite uncommitted changes (not recommended).
 *
 * Auth (real publish only):
 *   export NPPMIRROR_TOKEN=<token>   # preferred
 *   export NPM_TOKEN=<token>         # fallback
 *   or log in once: npm login --registry=https://registry.npmmirror.com
 *
 * Consumers then install with:
 *   npm install <name>@<version> --registry=https://registry.npmmirror.com
 *   dsh plugin --profile web add <name>@<version>
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const DEFAULT_REGISTRY = "https://registry.npmmirror.com";

export const USAGE = `Usage: node scripts/publish-npmmirror.mjs [--dry-run] [--tag <dist-tag>]
    [--registry <url>] [--skip-build] [--allow-dirty]`;

export class UsageError extends Error {}

/** Parse CLI flags into an options object. Throws UsageError on bad input. */
export function parseArgs(argv) {
  const opts = {
    dryRun: false,
    tag: "latest",
    registry: DEFAULT_REGISTRY,
    skipBuild: false,
    allowDirty: false,
  };
  const valueAfter = (index, flagName) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${flagName} requires a value`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--skip-build") opts.skipBuild = true;
    else if (arg === "--allow-dirty") opts.allowDirty = true;
    else if (arg === "--tag") {
      opts.tag = valueAfter(i, "--tag");
      i += 1;
    } else if (arg.startsWith("--tag=")) opts.tag = arg.slice("--tag=".length);
    else if (arg === "--registry") {
      opts.registry = valueAfter(i, "--registry");
      i += 1;
    } else if (arg.startsWith("--registry=")) {
      opts.registry = arg.slice("--registry=".length);
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  try {
    new URL(opts.registry);
  } catch {
    throw new UsageError(`--registry is not a valid URL: ${opts.registry}`);
  }
  return opts;
}

/** Resolve the publish token from the environment (empty string if absent). */
export function authTokenFromEnv(env) {
  return env.NPPMIRROR_TOKEN || env.NPM_TOKEN || "";
}

/** Render the npmrc fragment that authenticates against the registry host. */
export function npmAuthConfig(registry, token) {
  const { host } = new URL(registry);
  return `//${host}/:_authToken=${token}\n`;
}

/**
 * Classify the registry document for a package/version pair. `doc` is the
 * parsed `npm view <name> --json` document, or null when the name is not
 * taken (npm answered E404). Registries answer in two shapes (versions as an
 * object keyed by version, or as an array of version strings), so every
 * check tolerates both. Returns one of:
 *   { state: "not-found" }                       - name not taken yet
 *   { state: "available", latest }               - name taken, version free
 *   { state: "already-published", latest }       - version exists
 */
export function classifyRegistryDocument(doc, version) {
  if (doc === null) return { state: "not-found" };
  const distTags = doc["dist-tags"];
  const latest = distTags && typeof distTags.latest === "string" ? distTags.latest : "";
  const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);
  const versions = doc.versions;
  const published =
    hasOwn(versions, version) ||
    (Array.isArray(versions) && versions.includes(version)) ||
    hasOwn(doc.time, version);
  return published ? { state: "already-published", latest } : { state: "available", latest };
}

/**
 * Remove `"private": true` from <pkgDir>/package.json so npm/pnpm agree to
 * pack it. Returns the original file text for restoration, or null when the
 * flag was absent (nothing written).
 */
export function stripPrivateField(pkgDir) {
  const pkgPath = join(pkgDir, "package.json");
  const original = readFileSync(pkgPath, "utf8");
  const manifest = JSON.parse(original);
  if (manifest.private !== true) return null;
  delete manifest.private;
  writeFileSync(pkgPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return original;
}

function fail(message) {
  console.error(`✗ ${message}`);
  return false;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  return result;
}

/**
 * Query the registry for the package document via `npm view --json`.
 * Going through npm (instead of a bare fetch) keeps proxy handling
 * (https_proxy env / npm config) identical to the publish and verify steps.
 * Returns the parsed document, or null when the name is not taken (E404).
 */
function queryRegistryDocument(registry, name, env) {
  const result = run(
    "npm",
    ["view", name, "--json", `--registry=${registry}`, "--fetch-timeout=30000"],
    { env },
  );
  if (result.status !== 0) {
    const output = `${result.stderr}\n${result.stdout}`;
    if (output.includes("E404")) return null;
    throw new Error(`npm view ${name} failed: ${output.trim()}`);
  }
  return JSON.parse(result.stdout);
}

/** Publish flow. Returns true on success (dry-run included), false on failure. */
export async function publishNpmmirror(opts, env, io = console) {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor < 22) {
    return fail(`node >= 22 required (running ${process.versions.node})`);
  }

  // Locate the repo root: prefer the git toplevel, fall back to cwd.
  let root = process.cwd();
  const gitTop = run("git", ["rev-parse", "--show-toplevel"]);
  if (gitTop.status === 0) root = gitTop.stdout.trim();
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) {
    return fail(`package.json not found (looked in ${root})`);
  }
  const manifest = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (!manifest.name || !manifest.version) {
    return fail("package.json must define both name and version");
  }
  io.log(`• package ${manifest.name}@${manifest.version} (root: ${root})`);

  const dirty = run("git", ["status", "--porcelain"], { cwd: root });
  if (dirty.status === 0 && dirty.stdout.trim() !== "" && !opts.allowDirty) {
    return fail(
      `working tree has uncommitted changes (pass --allow-dirty to override):\n${dirty.stdout.trim()}`,
    );
  }

  const token = authTokenFromEnv(env);
  if (!opts.dryRun && token === "") {
    return fail(
      `no auth token in NPPMIRROR_TOKEN / NPM_TOKEN (a real publish needs one).\n` +
        `  dry-run rehearsal needs none; interactive alternative:\n` +
        `  npm login --registry=${opts.registry}`,
    );
  }

  io.log(`• checking ${opts.registry} for ${manifest.name}@${manifest.version}…`);
  let outcome;
  try {
    outcome = classifyRegistryDocument(
      queryRegistryDocument(opts.registry, manifest.name, env),
      manifest.version,
    );
  } catch (error) {
    return fail(`cannot query ${opts.registry} (${String(error)})`);
  }
  if (outcome.state === "already-published") {
    const message = `${manifest.name}@${manifest.version} already exists on ${opts.registry} (latest: ${outcome.latest || "n/a"})`;
    if (opts.dryRun) {
      io.warn(`! ${message} - a real publish would abort here; continuing the rehearsal`);
    } else {
      return fail(`${message} - bump the version before publishing`);
    }
  } else if (outcome.state === "available") {
    io.log(
      `• registry has ${manifest.name} up to ${outcome.latest || "n/a"}; ${manifest.version} is free`,
    );
  } else {
    io.log(`• ${manifest.name} is not taken yet on ${opts.registry}`);
  }

  let originalPkgText = null;
  if (manifest.private === true) {
    originalPkgText = stripPrivateField(root);
    io.log(
      "• package.json is private:true - flag removed transiently for packaging (restored after)",
    );
  }

  const tempNpmrc = join(tmpdir(), `dsh-publish-npmmirror-${process.pid}.npmrc`);
  try {
    if (!opts.skipBuild) {
      io.log("• npm run build…");
      const build = run("npm", ["run", "build"], { cwd: root, stdio: "inherit", env });
      if (build.status !== 0) return fail(`npm run build exited with code ${build.status}`);
    } else {
      io.log("• --skip-build: reusing existing lib/ artifacts");
    }

    writeFileSync(tempNpmrc, npmAuthConfig(opts.registry, token || "dry-run"), { mode: 0o600 });
    // Dry-run rehearses with `npm pack` (purely local, no registry contact,
    // no auth) because `npm publish --dry-run` still rejects versions that
    // already exist on the registry, which would defeat the rehearsal for
    // every already-released version.
    const publishArgs = opts.dryRun
      ? ["pack", "--dry-run", "--ignore-scripts"]
      : [
          "publish",
          `--registry=${opts.registry}`,
          `--userconfig=${tempNpmrc}`,
          `--tag=${opts.tag}`,
          "--ignore-scripts",
        ];
    io.log(
      opts.dryRun
        ? "• npm pack --dry-run (rehearsal, local only)"
        : `• npm publish --tag=${opts.tag} → ${opts.registry}`,
    );
    const published = run("npm", publishArgs, { cwd: root, stdio: "inherit", env });
    if (published.status !== 0) {
      return fail(`npm ${opts.dryRun ? "pack" : "publish"} exited with code ${published.status}`);
    }
  } finally {
    if (originalPkgText !== null) writeFileSync(pkgPath, originalPkgText);
    rmSync(tempNpmrc, { force: true });
  }

  if (opts.dryRun) {
    io.log("✓ dry-run complete - nothing was uploaded");
    return true;
  }

  io.log(`• waiting for ${manifest.name}@${manifest.version} to appear on ${opts.registry}…`);
  const deadline = Date.now() + 60_000;
  for (;;) {
    const view = run("npm", [
      "view",
      `${manifest.name}@${manifest.version}`,
      "version",
      `--registry=${opts.registry}`,
    ]);
    if (view.status === 0 && view.stdout.trim() === manifest.version) break;
    if (Date.now() > deadline) {
      return fail(
        `${manifest.name}@${manifest.version} not visible on ${opts.registry} within 60s - check the registry`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }

  io.log(`✓ published ${manifest.name}@${manifest.version} (tag: ${opts.tag})`);
  io.log(`  npm install ${manifest.name}@${manifest.version} --registry=${opts.registry}`);
  io.log(`  dsh plugin --profile web add ${manifest.name}@${manifest.version}`);
  return true;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`✗ ${error.message}\n\n${USAGE}`);
      process.exit(2);
    }
    throw error;
  }
  const ok = await publishNpmmirror(opts, process.env);
  if (!ok) process.exit(1);
}

const invokedDirectly =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
