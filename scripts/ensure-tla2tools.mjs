/**
 * 公式リリースの tla2tools.jar を .tla/ に置き、SHA-256 を照合する。
 * 大きな jar は git に含めない。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TLA2TOOLS_VERSION = "1.8.0";
export const TLA2TOOLS_URL =
  "https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar";
export const TLA2TOOLS_SHA256 = "b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const tlaCacheDir = path.join(root, ".tla");
export const tla2toolsJar = path.join(tlaCacheDir, `tla2tools-${TLA2TOOLS_VERSION}.jar`);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readIfPresent(filePath) {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function ensureTla2tools() {
  await mkdir(tlaCacheDir, { recursive: true });
  const existing = await readIfPresent(tla2toolsJar);
  if (existing !== null) {
    const digest = sha256(existing);
    if (digest !== TLA2TOOLS_SHA256) {
      throw new Error(
        `cached tla2tools.jar SHA-256 mismatch: got ${digest}, expected ${TLA2TOOLS_SHA256}`,
      );
    }
    return tla2toolsJar;
  }

  const response = await fetch(TLA2TOOLS_URL);
  if (!response.ok) {
    throw new Error(`failed to download tla2tools.jar: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = sha256(bytes);
  if (digest !== TLA2TOOLS_SHA256) {
    throw new Error(
      `downloaded tla2tools.jar SHA-256 mismatch: got ${digest}, expected ${TLA2TOOLS_SHA256}`,
    );
  }
  await writeFile(tla2toolsJar, bytes);
  return tla2toolsJar;
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const jar = await ensureTla2tools();
  process.stdout.write(`${jar}\n`);
}
