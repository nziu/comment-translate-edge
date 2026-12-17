/**
 * Package the extension with vsce, even on machines where `npm` is not on PATH.
 *
 * vsce always runs `npm run vscode:prepublish` before packaging. Users who only
 * have pnpm (or who use a Node distribution without npm) hit an npm-not-found
 * error. When npm is missing we put a tiny `npm` shim on PATH that forwards to
 * pnpm, then let vsce drive the normal prepublish/build flow.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const env = { ...process.env };
const npmAvailable = spawnSync("npm", ["--version"], { stdio: "ignore", shell: false }).status === 0;
let shimDir;

if (!npmAvailable) {
  shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "comment-translate-edge-npm-"));
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(shimDir, "npm.cmd"), "@echo off\r\npnpm %*\r\n");
  } else {
    const shim = path.join(shimDir, "npm");
    fs.writeFileSync(shim, '#!/bin/sh\nexec pnpm "$@"\n');
    fs.chmodSync(shim, 0o755);
  }
  env.PATH = `${shimDir}${path.delimiter}${env.PATH ?? ""}`;
  console.log("npm was not found; using a temporary pnpm shim for vsce.");
}

const cleanupShim = () => {
  if (shimDir) {
    fs.rmSync(shimDir, { recursive: true, force: true });
    shimDir = undefined;
  }
};

let result;
try {
  const cliArgs = process.argv.slice(2);
  const hasOut = cliArgs.some(
    (arg) =>
      arg === "-o" ||
      arg === "--out" ||
      arg.startsWith("--out=") ||
      arg.startsWith("-o="),
  );

  let outArgs = [];
  if (!hasOut) {
    const root = path.resolve(import.meta.dirname, "..");
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    // Build output lives in dist/; packaged artifacts go to release/.
    const outDir = path.join(root, "release");
    fs.mkdirSync(outDir, { recursive: true });
    outArgs = ["--out", path.join(outDir, `${pkg.name}-${pkg.version}.vsix`)];
  }

  const args = [
    "exec",
    "vsce",
    "package",
    "--no-dependencies",
    "--allow-missing-repository",
    ...outArgs,
    ...cliArgs,
  ];
  result = spawnSync("pnpm", args, { stdio: "inherit", env, shell: process.platform === "win32" });
} finally {
  cleanupShim();
}

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
