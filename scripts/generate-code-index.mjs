#!/usr/bin/env node
// Generates a symbol-level code index (an AST summary) of the TypeScript sources.
// Output: docs/codebase/code-index.md (human) and docs/codebase/code-index.json (machine).
// Usage: node scripts/generate-code-index.mjs
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const SOURCE_ROOTS = ["apps/whiteboard/src", "packages/mcp/src", "packages/storage/src", "functions/src"];
const OUT_DIR = path.join(ROOT, "docs", "codebase");

const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

const files = SOURCE_ROOTS.flatMap((r) => walk(path.join(ROOT, r))).sort();
const fileSet = new Set(files.map(rel));

function resolveImport(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, base.replace(/\.js$/, ""), ];
  for (const c of candidates) {
    for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
      const r = rel(c + ext);
      if (fileSet.has(r)) return r;
    }
  }
  return rel(base);
}

const WORKSPACE_PKGS = {
  "@agentic-whiteboard/storage": "packages/storage/src/index.ts",
  "@agentic-whiteboard/mcp": "packages/mcp/src/index.ts",
};

const short = (s, n = 140) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? flat.slice(0, n - 1) + "…" : flat;
};

function signatureOf(node, sf) {
  const params = node.parameters ? node.parameters.map((p) => p.getText(sf)).join(", ") : "";
  const ret = node.type ? `: ${node.type.getText(sf)}` : "";
  return short(`(${params})${ret}`);
}

function isExported(node) {
  return !!(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export);
}

function countHooks(body, sf) {
  const counts = {};
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf);
      const name = callee.split(".").pop();
      if (/^use[A-Z]/.test(name)) counts[name] = (counts[name] || 0) + 1;
    }
    // do not descend into nested function declarations' own hooks? Hooks must be top-level in a component, so descend everywhere.
    ts.forEachChild(n, visit);
  };
  if (body) visit(body);
  return counts;
}

function innerDeclarations(body, sf) {
  // Named declarations directly inside a function body (one level): inner functions, callbacks, refs, state.
  const out = [];
  if (!body || !ts.isBlock(body)) return out;
  for (const stmt of body.statements) {
    const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      out.push({ name: stmt.name.text, kind: "function", line });
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        const init = d.initializer;
        let kind = "const";
        if (init && ts.isCallExpression(init)) {
          const callee = init.expression.getText(sf).split(".").pop();
          if (/^use[A-Z]/.test(callee)) kind = callee;
        } else if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) kind = "function";
        out.push({ name: d.name.getText(sf), kind, line });
      }
    } else if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
      const callee = stmt.expression.expression.getText(sf).split(".").pop();
      if (/^use(Layout)?Effect$/.test(callee)) {
        const deps = stmt.expression.arguments[1];
        out.push({ name: callee, kind: "effect", line, deps: deps ? short(deps.getText(sf), 100) : "(none)" });
      }
    }
  }
  return out;
}

function classify(name, node, isTsx) {
  if (/^use[A-Z]/.test(name)) return "hook";
  if (isTsx && /^[A-Z]/.test(name)) return "component";
  return "function";
}

const index = [];

for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const isTsx = file.endsWith(".tsx");
  const entry = { file: rel(file), lines: text.split("\n").length, imports: [], externals: [], symbols: [] };
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) || (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const resolved = resolveImport(file, spec) ?? WORKSPACE_PKGS[spec];
      if (resolved) entry.imports.push(resolved);
      else entry.externals.push(spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);
      continue;
    }
    const exported = isExported(stmt);
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      const kind = classify(name, stmt, isTsx);
      const sym = { name, kind, exported, line: lineOf(stmt), endLine: sf.getLineAndCharacterOfPosition(stmt.end).line + 1, signature: signatureOf(stmt, sf) };
      if (kind !== "function" || sym.endLine - sym.line > 150) {
        sym.hooks = countHooks(stmt.body, sf);
        sym.inner = innerDeclarations(stmt.body, sf);
      }
      entry.symbols.push(sym);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const members = stmt.members
        .filter((m) => m.name)
        .map((m) => ({ name: m.name.getText(sf), kind: ts.isMethodDeclaration(m) ? "method" : ts.isPropertyDeclaration(m) ? "property" : ts.isConstructorDeclaration(m) ? "constructor" : "member", line: lineOf(m) }));
      entry.symbols.push({ name: stmt.name.text, kind: "class", exported, line: lineOf(stmt), endLine: sf.getLineAndCharacterOfPosition(stmt.end).line + 1, members });
    } else if (ts.isInterfaceDeclaration(stmt)) {
      entry.symbols.push({ name: stmt.name.text, kind: "interface", exported, line: lineOf(stmt), fields: stmt.members.filter((m) => m.name).map((m) => m.name.getText(sf)) });
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      entry.symbols.push({ name: stmt.name.text, kind: "type", exported, line: lineOf(stmt), signature: short(stmt.type.getText(sf), 120) });
    } else if (ts.isEnumDeclaration(stmt)) {
      entry.symbols.push({ name: stmt.name.text, kind: "enum", exported, line: lineOf(stmt), fields: stmt.members.map((m) => m.name.getText(sf)) });
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        const name = d.name.getText(sf);
        const init = d.initializer;
        let kind = "const";
        let signature;
        let fnNode;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          kind = classify(name, init, isTsx);
          signature = signatureOf(init, sf);
          fnNode = init;
        } else if (init && ts.isCallExpression(init)) {
          const callee = init.expression.getText(sf);
          if (/(^|\.)(onCall|onRequest|onSchedule|onDocument\w+|onValue\w+|onObject\w+|https\.\w+|pubsub\.\w+)/.test(callee) || /^on[A-Z]/.test(callee.split(".").pop())) kind = "cloud-function";
          else if (/createContext$/.test(callee)) kind = "context";
          else if (/^(memo|forwardRef|React\.memo|React\.forwardRef|lazy|React\.lazy)$/.test(callee)) kind = "component";
          signature = short(`= ${callee}(…)`, 80);
          const fnArg = init.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
          if (fnArg) fnNode = fnArg;
        } else if (init) {
          signature = short(`= ${init.getText(sf)}`, 80);
        }
        const sym = { name, kind, exported, line: lineOf(stmt), endLine: sf.getLineAndCharacterOfPosition(stmt.end).line + 1, signature };
        if (fnNode && (kind === "component" || kind === "hook" || sym.endLine - sym.line > 150)) {
          sym.hooks = countHooks(fnNode.body, sf);
          sym.inner = innerDeclarations(fnNode.body, sf);
        }
        entry.symbols.push(sym);
      }
    } else if (ts.isExportAssignment(stmt)) {
      entry.symbols.push({ name: "default", kind: "export-default", exported: true, line: lineOf(stmt), signature: short(stmt.expression.getText(sf), 80) });
    }
  }
  entry.imports = [...new Set(entry.imports)].sort();
  entry.externals = [...new Set(entry.externals)].sort();
  index.push(entry);
}

// Reverse dependencies.
const importedBy = {};
for (const e of index) for (const imp of e.imports) (importedBy[imp] ||= []).push(e.file);

// Folder-level module graph.
const area = (f) => {
  const parts = f.split("/");
  if (f.startsWith("apps/whiteboard/src/features/")) return "features/" + parts[4];
  if (f.startsWith("apps/whiteboard/src/")) return parts.length > 4 ? parts[3] : "app-root";
  if (f.startsWith("packages/")) return "pkg:" + parts[1];
  if (f.startsWith("functions/")) return "functions";
  return parts[0];
};
const edges = new Map();
for (const e of index) for (const imp of e.imports) {
  const a = area(e.file), b = area(imp);
  if (a === b || !fileSet.has(imp)) continue;
  const k = `${a}|${b}`;
  edges.set(k, (edges.get(k) || 0) + 1);
}

const extUsage = {};
for (const e of index) for (const x of e.externals) (extUsage[x] ||= []).push(e.file);

// ---------- Markdown ----------
const totals = { files: index.length, lines: index.reduce((s, e) => s + e.lines, 0), symbols: index.reduce((s, e) => s + e.symbols.length, 0) };
const byKind = {};
for (const e of index) for (const s of e.symbols) byKind[s.kind] = (byKind[s.kind] || 0) + 1;

const md = [];
md.push("# Code index (AST summary)");
md.push("");
md.push("Generated by `node scripts/generate-code-index.mjs` from the TypeScript compiler AST. Do not edit by hand; rerun the script after code changes. Machine-readable version: [code-index.json](code-index.json).");
md.push("");
md.push(`Scope: ${SOURCE_ROOTS.map((r) => "`" + r + "`").join(", ")}. **${totals.files} files, ${totals.lines.toLocaleString("en-US")} lines, ${totals.symbols} top-level symbols.**`);
md.push("");
md.push("| Symbol kind | Count |\n|---|---|");
for (const [k, v] of Object.entries(byKind).sort((a, b) => b[1] - a[1])) md.push(`| ${k} | ${v} |`);
md.push("");
md.push("## Module dependency graph (by area)");
md.push("");
md.push("Edge labels are the number of import statements from one area into another.");
md.push("");
md.push("```mermaid\nflowchart LR");
const nodeId = (n) => n.replace(/[^A-Za-z0-9]/g, "_");
const nodes = new Set();
for (const k of edges.keys()) k.split("|").forEach((n) => nodes.add(n));
for (const n of [...nodes].sort()) md.push(`  ${nodeId(n)}["${n}"]`);
for (const [k, v] of [...edges.entries()].sort()) {
  const [a, b] = k.split("|");
  md.push(`  ${nodeId(a)} -->|${v}| ${nodeId(b)}`);
}
md.push("```");
md.push("");
md.push("## External packages");
md.push("");
md.push("| Package | Used by (files) |\n|---|---|");
for (const [x, fs_] of Object.entries(extUsage).sort((a, b) => b[1].length - a[1].length)) md.push(`| \`${x}\` | ${fs_.length} |`);
md.push("");
md.push("## Largest files");
md.push("");
md.push("| File | Lines | Top-level symbols | Imported by |\n|---|---|---|---|");
for (const e of [...index].sort((a, b) => b.lines - a.lines).slice(0, 20)) md.push(`| [${e.file}](../../${e.file}) | ${e.lines} | ${e.symbols.length} | ${(importedBy[e.file] || []).length} |`);
md.push("");
md.push("## Per-file symbols");
md.push("");
const linkTo = (f, line) => `[${line}](../../${f}#L${line})`;
const escape = (s) => (s || "").replace(/\|/g, "\\|").replace(/</g, "&lt;");
let currentRoot = "";
for (const e of index) {
  const root = SOURCE_ROOTS.find((r) => e.file.startsWith(r));
  if (root !== currentRoot) {
    md.push(`### ${root}`);
    md.push("");
    currentRoot = root;
  }
  md.push(`#### [${e.file.slice(root.length + 1)}](../../${e.file}) — ${e.lines} lines`);
  md.push("");
  if (e.imports.length) md.push(`- Imports: ${e.imports.map((i) => "`" + i.replace(/^apps\/whiteboard\/src\//, "") + "`").join(", ")}`);
  if (e.externals.length) md.push(`- External: ${e.externals.map((i) => "`" + i + "`").join(", ")}`);
  const ib = importedBy[e.file] || [];
  if (ib.length) md.push(`- Imported by: ${ib.map((i) => "`" + i.replace(/^apps\/whiteboard\/src\//, "") + "`").join(", ")}`);
  md.push("");
  if (e.symbols.length) {
    md.push("| Line | Kind | Name | Exported | Signature / shape |\n|---|---|---|---|---|");
    for (const s of e.symbols) {
      let shape = s.signature || "";
      if (s.fields) shape = `{ ${s.fields.slice(0, 12).join(", ")}${s.fields.length > 12 ? ", …" : ""} }`;
      if (s.members) shape = s.members.filter((m) => m.kind !== "property").map((m) => m.name).join(", ");
      md.push(`| ${linkTo(e.file, s.line)} | ${s.kind} | \`${s.name}\` | ${s.exported ? "yes" : ""} | ${escape(shape)} |`);
    }
    md.push("");
  }
  for (const s of e.symbols.filter((s) => s.inner && s.inner.length)) {
    const hookSummary = Object.entries(s.hooks || {}).sort((a, b) => b[1] - a[1]).map(([h, c]) => `${h}×${c}`).join(", ");
    md.push(`<details><summary><code>${s.name}</code> internals (lines ${s.line}–${s.endLine})${hookSummary ? ": " + hookSummary : ""}</summary>`);
    md.push("");
    md.push("| Line | Kind | Name | Effect deps |\n|---|---|---|---|");
    for (const i of s.inner) md.push(`| ${linkTo(e.file, i.line)} | ${i.kind} | \`${escape(i.name)}\` | ${i.deps ? "`" + escape(i.deps) + "`" : ""} |`);
    md.push("");
    md.push("</details>");
    md.push("");
  }
}

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, "code-index.md"), md.join("\n") + "\n");
fs.writeFileSync(path.join(OUT_DIR, "code-index.json"), JSON.stringify({ generatedBy: "scripts/generate-code-index.mjs", totals, files: index, importedBy, areaEdges: Object.fromEntries(edges) }, null, 2) + "\n");
console.log(`Indexed ${totals.files} files, ${totals.lines} lines, ${totals.symbols} symbols -> docs/codebase/code-index.{md,json}`);
