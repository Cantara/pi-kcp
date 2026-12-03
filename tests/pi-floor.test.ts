import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The supported Pi floor is stated three times: the optional peer range in package.json (so a package manager can warn
// about a mismatch without installing a second copy of Pi), the prerequisite line in USERGUIDE.md, and the Pi version
// the tests run against (the devDependency). They must agree.
const root = join(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  devDependencies: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};
const PI = "@earendil-works/pi-coding-agent";

describe("supported Pi floor", () => {
  it("is declared as an optional peer range, so nothing is installed for it", () => {
    expect(pkg.peerDependencies?.[PI]).toMatch(/^>=\d+\.\d+\.\d+$/);
    expect(pkg.peerDependenciesMeta?.[PI]?.optional).toBe(true);
  });

  it("is the version USERGUIDE.md tells users they need", () => {
    const floor = pkg.peerDependencies![PI]!.slice(2);
    const guide = readFileSync(join(root, "USERGUIDE.md"), "utf8");
    expect(guide).toContain(`\`>= ${floor}\``);
  });

  it("is satisfied by the Pi version the tests run against", () => {
    expect(Bun.semver.satisfies(pkg.devDependencies[PI]!, pkg.peerDependencies![PI]!)).toBe(true);
  });
});
