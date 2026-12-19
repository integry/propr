#!/usr/bin/env node
// Build a standalone, publishable npm package for the CLI.
//
// The in-repo package is the scoped workspace package `@propr/cli`, which depends
// on the workspace packages `@propr/shared` and `@propr/local-setup`. These scoped
// packages are not published to npm, so we ship the CLI under the unscoped public
// name `propr-cli` with both packages vendored into `dist/vendor/` and their imports
// rewritten to relative paths. The result has no scoped dependencies and installs
// cleanly from the public registry.
//
// Usage:
//   node scripts/build-publish.mjs            # build the staging package + npm pack --dry-run
//   node scripts/build-publish.mjs --publish  # ...then `npm publish --access public`
//   node scripts/build-publish.mjs --preview-input FILE --trusted-main SHA
//     # verify, pack, smoke and record evidence only (see preview-package.md)
//
// Pass an npm 2FA code through with: PROPR_NPM_OTP=123456 node scripts/build-publish.mjs --publish
//
// The staging package is written to <repoRoot>/dist-publish/propr-cli.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readPreviewOptions, writePreviewEvidence } from "./preview-package.mjs";
import { smokePreviewPackage } from "./smoke-preview-package.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cliDir = resolve(here, "..");
const repoRoot = resolve(cliDir, "..", "..");
const sharedDir = join(repoRoot, "packages", "shared");
const localSetupDir = join(repoRoot, "packages", "local-setup");
const stageDir = join(repoRoot, "dist-publish", "propr-cli");
const CLOUDFLARED_IMAGE = "cloudflare/cloudflared:2024.12.2";
const run = (cmd, cmdArgs, cwd = repoRoot) =>
  execFileSync(cmd, cmdArgs, { cwd, stdio: "inherit" });

const readGitSha = () => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "nogit";
  }
};

const buildLauncherManifest = (version) => {
  const registry = process.env.MANIFEST_NS || process.env.DOCKERHUB_NS || "propr";
  const imagePrefix = process.env.MANIFEST_PREFIX || "";
  const image = (name) => `${registry}/${imagePrefix}${name}:${version}`;

  return {
    version,
    git_sha: readGitSha(),
    registry,
    images: {
      app: image("app"),
      ui: image("ui"),
      docs: image("docs"),
      agent: image("agent"),
      redis: "redis:7-alpine",
      cloudflared: CLOUDFLARED_IMAGE,
    },
  };
};

export async function buildStandalonePackage(preview) {
  // 1. Build the workspace packages we depend on.
  // Remove ignored compiler leftovers so only this source is vendored.
  for (const directory of [sharedDir, localSetupDir]) {
    rmSync(join(directory, "dist"), { recursive: true, force: true });
  }
  run("npm", ["run", "build", "-w", "@propr/shared"]);
  run("npm", ["run", "build", "-w", "@propr/local-setup"]);
  // TypeScript does not remove outputs for deleted source files. Start the
  // publishable CLI build from an empty output directory so retired authority
  // implementations cannot survive as stale package-controlled executables or JS.
  rmSync(join(cliDir, "dist"), { recursive: true, force: true });
  run("npm", ["run", "build", "-w", "@propr/cli"]);

  // 2. Stage the CLI dist + README.
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  cpSync(join(cliDir, "dist"), join(stageDir, "dist"), { recursive: true });
  cpSync(join(cliDir, "README.md"), join(stageDir, "README.md"));
  for (const requiredSkillFile of ["SKILL.md", join("agents", "openai.yaml")]) {
    const bundled = join(stageDir, "dist", "skill", "propr", requiredSkillFile);
    if (!existsSync(bundled)) throw new Error(`Bundled ProPR Agent Skill file is missing: ${bundled}`);
  }
  const nativeArtifacts = {
    "darwin-arm64": "88f07c0c7a4371f4fb227a4691009d09517de582ba49297d28d03ac94e586615",
    "darwin-x64": "62183c0f4083cb8c98e09e2d2c688f8f81703e12b0f22320c335b51e927eaf53",
    "linux-arm64": "916679f413251c4b23c51167987a874bbbdd9d96991882bfac9093e0ea5fa051",
    "linux-x64": "7199378f1c7b443a05c596eae7c66f9a77cc01b4a493c07748df0df1083950f6",
  };
  for (const [platformArch, expected] of Object.entries(nativeArtifacts)) {
    const artifact = join(stageDir, "dist", "native", "prebuilds", platformArch, "directory-operations.node");
    if (!existsSync(artifact)) throw new Error(`Native directory-operations artifact is missing: ${artifact}`);
    const actual = createHash("sha256").update(readFileSync(artifact)).digest("hex");
    if (actual !== expected) throw new Error(`${platformArch} directory-operations artifact failed integrity verification`);
  }
  const authorityArtifacts = {
    "darwin-arm64/connect-authority-broker": "75fda2624bf093555e726b968401321fef61ea7ae0479f4c1892be0dfc6554c0",
    "darwin-x64/connect-authority-broker": "e5a49be0db85655b9ff1d0614de9d61defd41a0a1b2eff8f11571407f10d809b",
  };
  for (const [relativeArtifact, expected] of Object.entries(authorityArtifacts)) {
    const artifact = join(stageDir, "dist", "native", "prebuilds", relativeArtifact);
    if (!existsSync(artifact)) throw new Error(`Native authority broker is missing: ${artifact}`);
    const actual = createHash("sha256").update(readFileSync(artifact)).digest("hex");
    if (actual !== expected) throw new Error(`${relativeArtifact} failed integrity verification`);
  }
  for (const auditedFile of [
    "directory-operations.c",
    "darwin-authority-broker.c",
    "README.md",
  ]) {
    const bundled = join(stageDir, "dist", "native", auditedFile);
    if (!existsSync(bundled)) throw new Error(`Audited native helper file is missing: ${bundled}`);
  }

  // 3. Vendor the compiled workspace packages into dist/vendor.
  const vendorRoot = join(stageDir, "dist", "vendor");
  const vendorPackages = [
    { source: sharedDir, destination: join(vendorRoot, "shared") },
    { source: localSetupDir, destination: join(vendorRoot, "local-setup") },
  ];
  for (const { source, destination } of vendorPackages) {
    // Preserve nested modules and runtime JSON assets; declarations/maps are
    // stripped below. A top-level JS-only copy fails outside the workspace.
    cpSync(join(source, "dist"), destination, { recursive: true });
  }

  // 4. Strip .d.ts / source maps — this is a CLI binary, not a library.
  const stripMaps = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stripMaps(full);
      else if (entry.name.endsWith(".d.ts") || entry.name.endsWith(".map")) unlinkSync(full);
    }
  };
  stripMaps(join(stageDir, "dist"));

  // 5. Rewrite private workspace imports to their vendored relative paths.
  const vendoredImports = new Map([
    ["@propr/shared", join(vendorRoot, "shared", "index.js")],
    ["@propr/shared/dist/egressBridge.js", join(vendorRoot, "shared", "egressBridge.js")],
    ["@propr/shared/dist/runnerEgress.js", join(vendorRoot, "shared", "runnerEgress.js")],
    ["@propr/local-setup", join(vendorRoot, "local-setup", "index.js")],
  ]);
  const rewriteVendoredImports = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        rewriteVendoredImports(full);
      } else if (entry.name.endsWith(".js")) {
        let src = readFileSync(full, "utf8");
        for (const [specifier, target] of vendoredImports) {
          let vendorPath = relative(dirname(full), target).split(sep).join("/");
          if (!vendorPath.startsWith(".")) vendorPath = `./${vendorPath}`;
          src = src.replaceAll(`"${specifier}"`, `"${vendorPath}"`);
          src = src.replaceAll(`'${specifier}'`, `'${vendorPath}'`);
        }
        writeFileSync(full, src);
      }
    }
  };
  rewriteVendoredImports(join(stageDir, "dist"));

  // 6. Write the unscoped package.json (no scoped deps, no build scripts).
  const cliPkg = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8"));
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  // copy-assets copies docker/launcher/manifest.json into dist during the CLI
  // workspace build. That checked-in manifest is refreshed by image releases, but
  // npm publishing must not depend on an image build having just dirtied the
  // worktree. Regenerate the staged package manifest from the current commit so
  // `npm run cli:publish` always ships a launcher manifest that matches the
  // commit being published.
  writeFileSync(
    join(stageDir, "dist", "orchestrator", "manifest.json"),
    JSON.stringify(preview?.manifest ?? buildLauncherManifest(cliPkg.version), null, 2) + "\n"
  );

  // Vendored modules retain their public runtime dependencies. Omitting these
  // can pass in a workspace yet fail immediately after a clean global install.
  const vendorDependencies = {};
  for (const { source } of vendorPackages) {
    const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
      if (vendoredImports.has(name)) continue;
      if (name.startsWith("@propr/")) throw new Error(`Unvendored private dependency: ${name}`);
      vendorDependencies[name] = range;
    }
  }

  // Every public runtime dependency of the CLI itself ships too. A hand-picked
  // list here once dropped `ssh2` and `ws` (runner commands), so the packed
  // CLI failed on every command, `--version` included.
  const cliDependencies = {};
  for (const [name, range] of Object.entries(cliPkg.dependencies ?? {})) {
    if (vendoredImports.has(name)) continue;
    if (name.startsWith("@propr/")) throw new Error(`Unvendored private dependency: ${name}`);
    cliDependencies[name] = range;
  }

  const stagePkg = {
    name: "propr-cli",
    version: preview?.version ?? cliPkg.version,
    description: cliPkg.description,
    type: cliPkg.type,
    bin: cliPkg.bin,
    main: cliPkg.main,
    files: ["dist"],
    engines: cliPkg.engines,
    dependencies: {
      ...vendorDependencies,
      ...cliDependencies,
    },
    keywords: ["propr", "cli", "github", "ai", "code-review", "automation"],
    license: rootPkg.license || "ISC",
    repository: rootPkg.repository,
  };
  writeFileSync(join(stageDir, "package.json"), JSON.stringify(stagePkg, null, 2) + "\n");

  // 7. Sanity check: no scoped imports may survive in the shipped JS.
  const grepScoped = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) grepScoped(full);
      else if (entry.name.endsWith(".js")) {
        // Only flag real import/export statements (line starts with the keyword),
        // not `@propr/*` mentions inside JSDoc comments.
        const offending = readFileSync(full, "utf8")
          .split("\n")
          .find((line) => /^\s*(import|export)\b[^/]*\bfrom\s+["']@propr\//.test(line));
        if (offending) throw new Error(`Unresolved scoped import in ${full}: ${offending.trim()}`);
      }
    }
  };
  grepScoped(join(stageDir, "dist"));

  console.log(`\nStaged propr-cli@${stagePkg.version} at ${stageDir}`);

  return { stageDir, stagePkg };
}

async function main() {
  // Verify every input before building or removing any staging output.
  const preview = readPreviewOptions(process.argv.slice(2), repoRoot);
  const destination = preview && join(repoRoot, "dist-publish", "preview", preview.version);
  if (destination && existsSync(destination)) throw new Error(`Preview output already exists: ${destination}`);
  const { stageDir } = await buildStandalonePackage(preview);
  if (preview) {
    mkdirSync(dirname(destination), { recursive: true });
    const output = mkdtempSync(join(dirname(destination), ".prepare-"));
    try {
      const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", output], {
        cwd: stageDir, encoding: "utf8",
      }));
      const tarball = packed[0].filename;
      const smoke = await smokePreviewPackage(join(output, tarball), preview);
      writePreviewEvidence(output, tarball, preview, preview.trustedMain, smoke);
      renameSync(output, destination);
      console.log(`Prepared and smoke-tested preview artifacts at ${destination}`);
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
    return;
  }

  // 8. Pack (dry-run) or publish; stable behavior is unchanged.
  const publish = process.argv.includes("--publish");
  if (publish) {
    const otp = process.env.PROPR_NPM_OTP;
    run("npm", ["publish", "--access", "public", ...(otp ? [`--otp=${otp}`] : [])], stageDir);
  } else {
    run("npm", ["pack", "--dry-run"], stageDir);
    console.log("\nDry run only. Re-run with --publish to publish to npm.");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
