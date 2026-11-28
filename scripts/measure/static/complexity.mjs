// Cyclomatic complexity per function and `any` usage, via the TypeScript compiler API.
// Complexity = 1 + decision points inside the function body, excluding nested functions
// (each nested function is measured on its own). Decision points: if, ?:, loops,
// case clauses, catch, and the short-circuit operators && || ?? (and their assignments).
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { ROOT } from '../lib/paths.mjs'
import { sourceFiles, isTs, rel, areaOf } from './source-files.mjs'
import { percentile, median } from '../lib/stats.mjs'

const require = createRequire(`${ROOT}/package.json`)
const ts = require('typescript')
const K = ts.SyntaxKind

const DECISIONS = new Set([
  K.IfStatement,
  K.ConditionalExpression,
  K.ForStatement,
  K.ForInStatement,
  K.ForOfStatement,
  K.WhileStatement,
  K.DoStatement,
  K.CaseClause,
  K.CatchClause,
])
const LOGICAL = new Set([
  K.AmpersandAmpersandToken,
  K.BarBarToken,
  K.QuestionQuestionToken,
  K.AmpersandAmpersandEqualsToken,
  K.BarBarEqualsToken,
  K.QuestionQuestionEqualsToken,
])

const isFunctionLike = (n) =>
  ts.isFunctionDeclaration(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isArrowFunction(n) ||
  ts.isFunctionExpression(n) ||
  ts.isConstructorDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) ||
  ts.isSetAccessorDeclaration(n)

/** Best-effort readable name for a function node. */
function nameOf(node, sf) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text
  if (ts.isConstructorDeclaration(node)) return 'constructor'
  const parent = node.parent
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
  if (parent && ts.isPropertyAssignment(parent)) return parent.name.getText(sf)
  if (parent && ts.isCallExpression(parent)) {
    const callee = parent.expression.getText(sf).split('.').pop()
    // useCallback(fn) / useEffect(fn): name after the enclosing variable when there is one.
    const holder = parent.parent
    if (holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name))
      return `${holder.name.text} (${callee})`
    return `<${callee} callback>`
  }
  return '<anonymous>'
}

function complexityOf(fn) {
  let score = 1
  const visit = (n) => {
    if (n !== fn && isFunctionLike(n)) return
    if (DECISIONS.has(n.kind)) score++
    else if (ts.isBinaryExpression(n) && LOGICAL.has(n.operatorToken.kind)) score++
    ts.forEachChild(n, visit)
  }
  ts.forEachChild(fn, visit)
  return score
}

/** Every function under the source roots with its cyclomatic complexity (also used by scripts/proof). */
export function functionComplexities() {
  return collect().functions
}

export function measureComplexity() {
  const { functions, anyCount, anyByArea } = collect()
  return summarizeComplexity(functions, anyCount, anyByArea)
}

function collect() {
  const functions = []
  let anyCount = 0
  const anyByArea = {}
  for (const file of sourceFiles().filter(isTs)) {
    const text = fs.readFileSync(file, 'utf8')
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    const visit = (n) => {
      if (n.kind === K.AnyKeyword) {
        anyCount++
        const area = areaOf(file)
        anyByArea[area] = (anyByArea[area] || 0) + 1
      }
      if (isFunctionLike(n) && n.body) {
        const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
        const endLine = sf.getLineAndCharacterOfPosition(n.end).line + 1
        functions.push({
          name: nameOf(n, sf),
          file: rel(file),
          line,
          lines: endLine - line + 1,
          complexity: complexityOf(n),
        })
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return { functions, anyCount, anyByArea }
}

function summarizeComplexity(functions, anyCount, anyByArea) {
  const scores = functions.map((f) => f.complexity)
  return {
    complexity: {
      functions: functions.length,
      total: scores.reduce((a, b) => a + b, 0),
      median: median(scores),
      p95: percentile(scores, 95),
      max: Math.max(...scores),
      over10: scores.filter((s) => s > 10).length,
      over20: scores.filter((s) => s > 20).length,
      top15: functions.sort((a, b) => b.complexity - a.complexity).slice(0, 15),
    },
    any: { total: anyCount, byArea: Object.fromEntries(Object.entries(anyByArea).sort((a, b) => b[1] - a[1])) },
  }
}
