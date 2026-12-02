import { access, mkdir, rename, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { WRAPPER_SCRIPT_HASH, WRAPPER_SCRIPT_SOURCE } from "./generated/wrapper-source";

export interface NodeRuntimeResolution {
  nodePath: string | null;
  error: string | null;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (process.platform !== "win32") {
      await access(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a standalone Node.js executable suitable for `agent.open.before` `wrap`.
 *
 * When Paseo Desktop runs the plugin worker inside Electron, `process.execPath` is
 * `Paseo.exe` and Paseo strips `ELECTRON_RUN_AS_NODE` from external child environments.
 * Returning `Paseo.exe` as a launch wrapper would spawn another Electron instance instead
 * of running the wrapper script, so we resolve a real `node` binary from PATH instead.
 */
export async function resolveNodeExecutable(
  options: {
    execPath?: string;
    isElectron?: boolean;
    envPath?: string;
    platform?: NodeJS.Platform;
  } = {},
): Promise<NodeRuntimeResolution> {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const isElectron =
    options.isElectron ??
    (typeof process.versions.electron === "string" && process.versions.electron.length > 0);

  if (!isElectron && path.isAbsolute(execPath) && (await isExecutableFile(execPath))) {
    return { nodePath: execPath, error: null };
  }

  const binaryNames = platform === "win32" ? ["node.exe"] : ["node"];
  const rawPath = options.envPath ?? process.env.PATH ?? process.env.Path ?? "";
  const separator = platform === "win32" ? ";" : ":";
  const dirs = rawPath
    .split(separator)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  const fallbackDirs =
    platform === "win32"
      ? [
          path.join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs"),
          path.join(process.env.LOCALAPPDATA ?? "", "Programs", "nodejs"),
          path.join(os.homedir(), ".nvm", "current"),
        ]
      : ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin"];

  const seen = new Set<string>();
  for (const dir of [...dirs, ...fallbackDirs]) {
    if (!dir) continue;
    const normalizedDir = path.resolve(dir);
    const key = platform === "win32" ? normalizedDir.toLowerCase() : normalizedDir;
    if (seen.has(key)) continue;
    seen.add(key);

    for (const binaryName of binaryNames) {
      const candidate = path.join(normalizedDir, binaryName);
      if (await isExecutableFile(candidate)) {
        return { nodePath: candidate, error: null };
      }
    }
  }

  return {
    nodePath: null,
    error:
      "Could not find a standalone Node.js executable on PATH (required for launch wrappers when running inside Paseo Desktop).",
  };
}

/**
 * Materializes the bundled launch wrapper script atomically to a deterministic content-hashed path
 * inside the OS temp directory so it works identically for local, Git, and npm plugin installs.
 */
export async function ensureMaterializedWrapperScript(
  baseDir: string = path.join(os.tmpdir(), "paseo-remote-sessions"),
): Promise<string> {
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(baseDir, `launch-wrapper-${WRAPPER_SCRIPT_HASH}.mjs`);
  try {
    const info = await stat(targetPath);
    if (info.isFile() && info.size === Buffer.byteLength(WRAPPER_SCRIPT_SOURCE, "utf8")) {
      return targetPath;
    }
  } catch {
    // materialize below
  }

  const tempPath = `${targetPath}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tempPath, WRAPPER_SCRIPT_SOURCE, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(tempPath, targetPath);
  } catch {
    // Another process may have materialized the exact same content-hashed file concurrently.
    const info = await stat(targetPath).catch(() => null);
    if (!info?.isFile()) {
      throw new Error(`Failed to materialize launch wrapper at ${targetPath}`);
    }
  }
  return targetPath;
}
