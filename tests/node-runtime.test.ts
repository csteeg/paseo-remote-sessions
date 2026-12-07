import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureMaterializedWrapperScript } from "../server/node-runtime";
import { WRAPPER_SCRIPT_SOURCE } from "../server/generated/wrapper-source";

describe("ensureMaterializedWrapperScript", () => {
  let parent: string | null = null;
  afterEach(async () => {
    if (parent) await rm(parent, { recursive: true, force: true });
  });

  it("writes the wrapper into a fresh private directory on every call", async () => {
    parent = await mkdtemp(path.join(os.tmpdir(), "nr-test-"));
    const a = await ensureMaterializedWrapperScript(parent);
    const b = await ensureMaterializedWrapperScript(parent);
    expect(path.dirname(a)).not.toBe(path.dirname(b));
    expect(await readFile(a, "utf8")).toBe(WRAPPER_SCRIPT_SOURCE);
  });
});
