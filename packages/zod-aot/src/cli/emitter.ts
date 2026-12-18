import fs from "node:fs";
import path from "node:path";
import {
  FIN_DECL,
  generateIIFE,
  MK_VALIDATOR_DECL,
  MK_VALIDATOR_LAZY_DECL,
  PFX_DECL,
  ZOD_CONFIG_IMPORT,
  ZOD_MSG_DECLARATION,
} from "#src/core/iife.js";
import type {
  CompiledSchemaBatch,
  CompiledSchemaInfo,
  SharedBatchInfo,
} from "#src/core/pipeline.js";
import type { SchemaExportKind } from "#src/core/types.js";

/**
 * Generate the content of a .compiled.ts file from multiple schemas.
 */
export interface EmitterOptions {
  /**
   * When true (default), uses Object.create for Zod-compatible output.
   * When false, produces a minimal plain object (smaller bundle).
   */
  zodCompat?: boolean | undefined;
  /**
   * When true (default), emits TypeScript-only syntax (`as any`). Set to false
   * for .js/.mjs/.cjs output, which runtimes would fail to parse otherwise.
   */
  typescript?: boolean | undefined;
  /**
   * When true, defer per-validator setup (`__rf`, preambles, shared `Set`/`RegExp`
   * pools, and shared `__srf` refs) until the first parse call on each validator.
   * @default false
   */
  lazy?: boolean | undefined;
}

const TS_OUTPUT_RE = /\.[cm]?tsx?$/;

/** Whether an output path is a TypeScript file. */
export function isTypeScriptOutput(outputPath: string): boolean {
  return TS_OUTPUT_RE.test(outputPath);
}

function zodSchemaExpr(
  exportName: string,
  exportKind: SchemaExportKind,
  typescript: boolean,
): string {
  if (exportKind === "plain") return `__src_${exportName}`;
  const srcRef = typescript ? `(__src_${exportName} as any)` : `__src_${exportName}`;
  return `${srcRef}.schema`;
}

function emitSharedSection(
  shared: SharedBatchInfo,
  lazy: boolean,
  typescript: boolean,
): { lines: string[]; hasLazyInit: boolean } {
  const lines: string[] = [];
  const hasPoolOrRefs = shared.pool.length > 0 || shared.refEntries.length > 0;
  const srfExpr =
    shared.refEntries.length > 0
      ? `[${shared.refEntries
          .map((r) => `${zodSchemaExpr(r.exportName, r.exportKind, typescript)}${r.accessPath}`)
          .join(",")}]`
      : null;

  let hasLazyInit = false;
  if (lazy && hasPoolOrRefs) {
    hasLazyInit = true;
    const varDecls = [
      ...shared.pool.map((p) => p.name),
      ...(srfExpr !== null ? ["__srf"] : []),
      "__sInit=false",
    ];
    const initAssignments = [
      ...shared.pool.map((p) => `${p.name}=${p.initExpr};`),
      ...(srfExpr !== null ? [`__srf=${srfExpr};`] : []),
    ];
    lines.push(`var ${varDecls.join(",")};`);
    lines.push(
      `function __initShared(){if(__sInit)return;__sInit=true;${initAssignments.join("")}}`,
    );
  } else {
    for (const p of shared.pool) {
      lines.push(`var ${p.name}=${p.initExpr};`);
    }
    if (srfExpr !== null) {
      lines.push(`var __srf=${srfExpr};`);
    }
  }

  for (const line of shared.preamble) {
    lines.push(line);
  }
  for (const fn of shared.slowHelpers) {
    lines.push(fn);
  }
  for (const fn of shared.fastHelpers) {
    lines.push(fn);
  }

  return { lines, hasLazyInit };
}

export function generateCompiledFileContent(
  schemas: CompiledSchemaBatch,
  sourceRelPath: string,
  options?: EmitterOptions,
): string {
  // A ".js" path is kept so callers targeting Node ESM can pre-convert it.
  // Other extensions are stripped rather than rewritten to ".js": webpack/rspack
  // without `resolve.extensionAlias` cannot resolve "./x.js" to x.ts.
  // getpaseo/paseo detects this exact `endsWith(".js")` shape in dist to skip
  // its own monkeypatch, so keep the expression textually intact.
  let importPath = sourceRelPath.endsWith(".js")
    ? sourceRelPath
    : sourceRelPath.replace(/\.[cm]?[jt]sx?$/, "");
  if (!importPath.startsWith(".")) {
    importPath = `./${importPath}`;
  }

  const zodCompat = options?.zodCompat !== false;
  const typescript = options?.typescript !== false;
  const lazy = options?.lazy === true;
  const shared = schemas.shared;

  // A schema needs the source import when:
  //   - zodCompat: true (uses Object.create(schema))
  //   - has own refEntries (fallback/default schemas referenced via __rf[])
  //   - is referenced as an anchor by shared helper refEntries (__srf[])
  const sharedAnchorNames = new Set(shared?.refEntries.map((r) => r.exportName) ?? []);
  const schemasNeedingImport = schemas.filter(
    (s) => zodCompat || s.refEntries.length > 0 || sharedAnchorNames.has(s.exportName),
  );

  const sharedSection = shared ? emitSharedSection(shared, lazy, typescript) : null;
  const sharedInitCall = sharedSection?.hasLazyInit ? "__initShared" : undefined;

  const exports = schemas.map((schema) => {
    const needsImport = zodCompat || schema.refEntries.length > 0;
    const schemaExpr = needsImport
      ? zodSchemaExpr(schema.exportName, schema.exportKind, typescript)
      : "";
    const annotation = typescript ? `: ${exportType(schema.exportName, zodCompat)}` : "";
    return `export const ${schema.exportName}${annotation} = ${generateIIFE(schemaExpr, schema, { zodCompat, lazy, sharedInitCall })};`;
  });

  const importLine = [
    ...sourceImports(schemas, schemasNeedingImport, importPath, typescript),
    ...(typescript && !zodCompat ? [TYPE_HELPER_IMPORTS] : []),
  ];

  const usesPfx =
    schemas.some((s) => s.codegenResult.functionDef.includes("__pfx(")) ||
    (shared?.slowHelpers.some((h) => h.includes("__pfx(")) ?? false);

  return [
    // The emitted code is untyped JavaScript; checking it under a strict
    // tsconfig reports thousands of errors in a file the user cannot edit.
    // The export annotations still give importers real types.
    "// @ts-nocheck",
    "// AUTO-GENERATED by zod-aot — DO NOT EDIT",
    `// Source: ${sourceRelPath}`,
    "",
    ZOD_CONFIG_IMPORT,
    ZOD_MSG_DECLARATION,
    lazy ? MK_VALIDATOR_LAZY_DECL : MK_VALIDATOR_DECL,
    FIN_DECL,
    ...(usesPfx ? [PFX_DECL] : []),
    "",
    ...(importLine.length > 0 ? [...importLine, ""] : []),
    ...(sharedSection && sharedSection.lines.length > 0 ? [...sharedSection.lines, ""] : []),
    ...exports,
    "",
  ].join("\n");
}

const TYPE_HELPER_IMPORTS = [
  'import type { output as __ZodOutput } from "zod";',
  'import type { CompiledSchema as __CompiledSchema } from "zod-aot";',
].join("\n");

/**
 * The type an export is annotated with. With zodCompat the validator sits on
 * the source schema's prototype chain, so it has the source export's type;
 * without it, it is a bare object holding only the four parse methods.
 */
function exportType(exportName: string, zodCompat: boolean): string {
  const src = `typeof __src_${exportName}`;
  return zodCompat ? src : `__CompiledSchema<__ZodOutput<${src}>>`;
}

/**
 * Value imports for the sources the runtime code reads, plus type-only imports
 * for the rest, which only the export annotations reference. A type-only
 * import is erased, so zodCompat: false keeps the source out of the bundle.
 */
function sourceImports(
  schemas: CompiledSchemaInfo[],
  valueSchemas: CompiledSchemaInfo[],
  importPath: string,
  typescript: boolean,
): string[] {
  const alias = (s: CompiledSchemaInfo) => `${s.exportName} as __src_${s.exportName}`;
  const lines: string[] = [];
  if (valueSchemas.length > 0) {
    lines.push(`import { ${valueSchemas.map(alias).join(", ")} } from "${importPath}";`);
  }
  const typeSchemas = typescript ? schemas.filter((s) => !valueSchemas.includes(s)) : [];
  if (typeSchemas.length > 0) {
    lines.push(`import type { ${typeSchemas.map(alias).join(", ")} } from "${importPath}";`);
  }
  return lines;
}

/**
 * Resolve the output file path for a given input file.
 */
export function resolveOutputPath(inputPath: string, outputFlag: string | undefined): string {
  if (outputFlag) {
    // If output flag ends with / or is a directory, put the compiled file inside it
    if (outputFlag.endsWith("/") || outputFlag.endsWith(path.sep)) {
      const baseName = path.basename(inputPath, path.extname(inputPath));
      return path.join(outputFlag, `${baseName}.compiled.ts`);
    }
    return outputFlag;
  }

  // Default: replace .ts with .compiled.ts
  const dir = path.dirname(inputPath);
  const baseName = path.basename(inputPath, path.extname(inputPath));
  return path.join(dir, `${baseName}.compiled.ts`);
}

/**
 * Write the compiled file content to disk.
 */
export async function writeCompiledFile(outputPath: string, content: string): Promise<void> {
  const dir = path.dirname(outputPath);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(outputPath, content, "utf-8");
}
