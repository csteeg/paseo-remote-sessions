import { access, mkdtemp, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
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
 * Writes the bundled launch wrapper script into a fresh private (0700) directory created by
 * mkdtemp, using an exclusive create, so a pre-existing file in a shared temp dir is never reused.
 */
export async function ensureMaterializedWrapperScript(
  parentDir: string = os.tmpdir(),
): Promise<string> {
  const dir = await mkdtemp(path.join(parentDir, "paseo-remote-sessions-"));
  const targetPath = path.join(dir, `launch-wrapper-${WRAPPER_SCRIPT_HASH}.mjs`);
  await writeFile(targetPath, WRAPPER_SCRIPT_SOURCE, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return targetPath;
}
