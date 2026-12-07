import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const full = path.join(dir, f);
    return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx)$/.test(f) ? [full] : [];
  });
}

describe("no generated-code execution anywhere in the browser package", () => {
  it("contains no new Function, eval, or script action handling", () => {
    for (const file of files(srcDir)) {
      const code = readFileSync(file, "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "");
      expect(code, file).not.toMatch(/new\s+Function\s*\(/);
      expect(code, file).not.toMatch(/\beval\s*\(/);
      expect(code, file).not.toMatch(/pendingScript/);
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML/);
    }
  });

  it("the legacy ActionDefinition type no longer has a script variant", () => {
    const types = readFileSync(path.join(srcDir, "types.ts"), "utf8").replace(/\/\/.*$/gm, "");
    expect(types).not.toMatch(/type:\s*"script"/);
  });
});
