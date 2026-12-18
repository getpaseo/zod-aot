import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { generateCompiledFileContent } from "#src/cli/emitter.js";
import { MK_VALIDATOR_LAZY_DECL } from "#src/core/iife.js";
import { compileSchemas } from "#src/core/pipeline.js";
import type { DiscoveredSchema, SafeParseResult } from "#src/core/types.js";
import { loadSourceFile } from "#src/loader.js";

// Inside the package so generated files resolve zod.
const tmpRoot = fs.mkdtempSync(path.join(import.meta.dirname, ".tmp-lazy-"));

afterAll(async () => {
  await fs.promises.rm(tmpRoot, { recursive: true, force: true });
});

type MkvLazyFn = (
  init: () => (input: unknown) => SafeParseResult<unknown>,
  schema: object | null,
) => {
  parse(input: unknown): unknown;
  safeParse(input: unknown): SafeParseResult<unknown>;
  parseAsync(input: unknown): Promise<unknown>;
  safeParseAsync(input: unknown): Promise<SafeParseResult<unknown>>;
  [key: string]: unknown;
};

const __mkvLazy = new Function(`${MK_VALIDATOR_LAZY_DECL}; return __mkvLazy;`)() as MkvLazyFn;

describe("__mkvLazy runtime wrapper", () => {
  it("defers init() until first call and caches across all four methods", async () => {
    let initCount = 0;
    const inner = (input: unknown): SafeParseResult<unknown> =>
      typeof input === "string"
        ? { success: true, data: input }
        : {
            success: false,
            error: { issues: [{ code: "invalid_type", path: [], message: "bad" }] },
          };

    const validator = __mkvLazy(() => {
      initCount++;
      return inner;
    }, null);

    expect(initCount).toBe(0);

    // First call initializes once and upgrades w.safeParse directly to `inner`
    expect(validator.safeParse("ok")).toEqual({ success: true, data: "ok" });
    expect(initCount).toBe(1);
    expect(validator.safeParse).toBe(inner);

    expect(validator.parse("ok")).toBe("ok");
    expect(() => validator.parse(123)).toThrow();
    expect(await validator.safeParseAsync("ok")).toEqual({ success: true, data: "ok" });
    expect(await validator.parseAsync("ok")).toBe("ok");
    await expect(validator.parseAsync(123)).rejects.toBeDefined();
    expect(initCount).toBe(1);
  });

  it("works when safeParse is destructured before the first call", () => {
    let initCount = 0;
    const validator = __mkvLazy(() => {
      initCount++;
      return (input: unknown) => ({ success: true, data: input });
    }, null);

    const { safeParse } = validator;
    expect(initCount).toBe(0);
    expect(safeParse("a")).toEqual({ success: true, data: "a" });
    expect(safeParse("b")).toEqual({ success: true, data: "b" });
    expect(initCount).toBe(1);
  });

  it("preserves Zod schema prototype immediately when zodCompat schema is passed", () => {
    let initCount = 0;
    const zodSchema = z.object({ name: z.string() });
    const validator = __mkvLazy(() => {
      initCount++;
      return (input: unknown) => ({ success: true, data: input });
    }, zodSchema);

    expect(initCount).toBe(0);
    expect(validator["shape"]).toBe(zodSchema.shape);
    expect(validator["_zod"]).toBe(zodSchema._zod);
    expect(initCount).toBe(0);
  });
});

describe("lazy compiled file emission (lazy: true)", () => {
  it("defers shared pool, __srf, and per-export __rf initialization until first use", async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, "lazy-dedupe-"));
    const sourcePath = path.join(dir, "schemas.ts");
    const compiledPath = path.join(dir, "schemas.compiled.ts");

    const Shared = z.object({
      a: z.string(),
      b: z.number(),
      c: z.enum(["one", "two", "three", "four"]),
      d: z.email(),
      flag: z.boolean().default(true),
    });
    const Used = z.object({ item: Shared });
    const Unused = z.object({
      item: Shared,
      ownDefault: z.string().default("unused"),
    });

    const accesses: string[] = [];
    const regKey = `__zodAotLazyTest_${path.basename(dir)}`;
    const wrappedExports = {
      Used: new Proxy(Used, {
        get(target, prop, receiver) {
          accesses.push(`Used.${String(prop)}`);
          return Reflect.get(target, prop, receiver);
        },
      }),
      Unused: new Proxy(Unused, {
        get(target, prop, receiver) {
          accesses.push(`Unused.${String(prop)}`);
          return Reflect.get(target, prop, receiver);
        },
      }),
    };
    (globalThis as Record<string, unknown>)[regKey] = wrappedExports;

    fs.writeFileSync(
      sourcePath,
      [
        `export const Used = (globalThis as any)[${JSON.stringify(regKey)}].Used;`,
        `export const Unused = (globalThis as any)[${JSON.stringify(regKey)}].Unused;`,
        "",
      ].join("\n"),
    );

    const discovered: DiscoveredSchema[] = [
      { exportName: "Used", schema: Used, exportKind: "plain" },
      { exportName: "Unused", schema: Unused, exportKind: "plain" },
    ];
    const compiled = compileSchemas(discovered, { mode: "inline", dedupe: true });
    const content = generateCompiledFileContent(compiled, "./schemas.ts", {
      zodCompat: false,
      lazy: true,
    });
    fs.writeFileSync(compiledPath, content);

    expect(content).toContain("function __mkvLazy(");
    expect(content).not.toContain("function __mkv(");
    expect(content).toContain("/* @__PURE__ */ __mkvLazy(() => {");
    expect(content).toContain("function __initShared()");

    const mod = await loadSourceFile(compiledPath, { cacheBust: true });
    delete (globalThis as Record<string, unknown>)[regKey];

    // Importing the module must touch ZERO schema properties (no eager __srf / __rf evaluation)
    expect(accesses).toEqual([]);

    // Validating with `Used` initializes __srf (anchored on Used), never touching `Unused`
    const UsedValidator = mod["Used"] as { safeParse(x: unknown): SafeParseResult<unknown> };
    const result = UsedValidator.safeParse({
      item: { a: "hi", b: 1, c: "two", d: "a@b.co" },
    });
    expect(result).toEqual({
      success: true,
      data: { item: { a: "hi", b: 1, c: "two", d: "a@b.co", flag: true } },
    });
    expect(accesses.some((a) => a.startsWith("Used."))).toBe(true);
    expect(accesses.some((a) => a.startsWith("Unused."))).toBe(false);
  });

  it("works with lazy: true alone (dedupe: false)", async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, "lazy-only-"));
    const sourcePath = path.join(dir, "schemas.ts");
    const compiledPath = path.join(dir, "schemas.compiled.ts");

    const Role = z.enum(["admin", "user", "editor", "viewer"]);
    const regKey = `__zodAotLazyOnly_${path.basename(dir)}`;
    (globalThis as Record<string, unknown>)[regKey] = { Role };
    fs.writeFileSync(
      sourcePath,
      `export const Role = (globalThis as any)[${JSON.stringify(regKey)}].Role;\n`,
    );

    const compiled = compileSchemas([{ exportName: "Role", schema: Role, exportKind: "plain" }], {
      mode: "inline",
      dedupe: false,
    });
    const content = generateCompiledFileContent(compiled, "./schemas.ts", {
      zodCompat: false,
      lazy: true,
    });
    fs.writeFileSync(compiledPath, content);

    expect(content).toContain("function __mkvLazy(");
    expect(content).not.toContain("function __initShared()");

    const mod = await loadSourceFile(compiledPath, { cacheBust: true });
    delete (globalThis as Record<string, unknown>)[regKey];

    const validator = mod["Role"] as { safeParse(x: unknown): SafeParseResult<unknown> };
    expect(validator.safeParse("admin")).toEqual({ success: true, data: "admin" });
    expect(validator.safeParse("unknown").success).toBe(false);
  });
});
