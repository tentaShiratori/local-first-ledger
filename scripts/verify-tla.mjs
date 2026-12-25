/**
 * tla2tools.jar を用意し、TLC で LedgerSync を検査する。
 * 既定は本検証（rev を見る編集優先）。--counterexample は NaiveHide の反例実験。
 */
import { spawn } from "node:child_process";
import { mkdir, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureTla2tools, tlaCacheDir } from "./ensure-tla2tools.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const specDir = path.join(root, "specs", "tla");
const counterexample = process.argv.includes("--counterexample");
const configName = counterexample ? "LedgerSyncNaive.cfg" : "LedgerSync.cfg";
const metaDir = path.join(tlaCacheDir, counterexample ? "tlc-naive" : "tlc-main");

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(text);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function combinedOutput(result) {
  return `${result.stdout}\n${result.stderr}`;
}

async function removeTraceFiles() {
  const names = await readdir(specDir);
  await Promise.all(
    names
      .filter((name) => name.includes("_TTrace_"))
      .map((name) => unlink(path.join(specDir, name))),
  );
}

const jar = await ensureTla2tools();
await mkdir(metaDir, { recursive: true });

const java = process.env.JAVA_BIN ?? "java";
const result = await run(
  java,
  [
    "-XX:+UseParallelGC",
    "-jar",
    jar,
    "-workers",
    "auto",
    "-config",
    path.join(specDir, configName),
    "-metadir",
    metaDir,
    path.join(specDir, "LedgerSync.tla"),
  ],
  { cwd: root, env: process.env },
);

const output = combinedOutput(result);
await removeTraceFiles();

if (counterexample) {
  const foundInvariantViolation =
    output.includes("Invariant EditWinsOverDelete is violated") ||
    output.includes("Error: Invariant EditWinsOverDelete is violated");
  if (result.code === 0 || !foundInvariantViolation) {
    process.stderr.write(
      "counterexample experiment failed: TLC did not report an EditWinsOverDelete violation\n",
    );
    process.exit(1);
  }
  process.stdout.write("counterexample experiment: TLC found an EditWinsOverDelete violation\n");
  process.exit(0);
}

if (result.code !== 0) {
  process.exit(result.code);
}

if (output.includes("Error:") || (output.includes("Invariant") && output.includes("violated"))) {
  process.stderr.write("TLC reported an error despite a zero exit code\n");
  process.exit(1);
}

if (!output.includes("Model checking completed. No error has been found.")) {
  process.stderr.write("TLC finished without the expected success line\n");
  process.exit(1);
}
