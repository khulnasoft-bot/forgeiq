import { createHash } from "node:crypto";
import path from "node:path";
import ts from "typescript";
import { redactSecretsFromSource } from "./redaction.js";
import type {
  ChangedLineRange,
  ReviewCategory,
  ReviewFinding,
  ReviewSeverity
} from "@forgeiq/contracts";
import type { ChangedSourceContext } from "./types.js";

interface RuleDefinition {
  id: string;
  title: string;
  severity: ReviewSeverity;
  category: ReviewCategory;
  confidence: number;
  message: string;
  recommendation: string;
}

const RULES = {
  eval: {
    id: "security/no-eval",
    title: "Dynamic code execution with eval()",
    severity: "high",
    category: "security",
    confidence: 0.99,
    message: "This code evaluates a string as executable JavaScript. If the value is influenced by user input or external data, an attacker may execute arbitrary code in the process context.",
    recommendation: "Remove eval() and use an explicit parser or a safe mapping from allowed values to known functions."
  },
  functionConstructor: {
    id: "security/no-function-constructor",
    title: "Dynamic function construction",
    severity: "high",
    category: "security",
    confidence: 0.98,
    message: "The Function constructor compiles a string into executable code, which creates an injection risk when any part of the input is untrusted.",
    recommendation: "Replace dynamic function construction with ordinary functions or a constrained expression parser."
  },
  dynamicCommand: {
    id: "security/dynamic-child-process-command",
    title: "Dynamic shell command execution",
    severity: "high",
    category: "security",
    confidence: 0.91,
    message: "A child-process shell command is built from a non-literal value. If external input reaches this command, shell metacharacters may alter the executed command.",
    recommendation: "Prefer execFile/spawn with a fixed executable and an argument array. Validate each argument and avoid shell mode."
  },
  interpolatedSql: {
    id: "security/interpolated-sql",
    title: "Interpolated SQL template string",
    severity: "high",
    category: "security",
    confidence: 0.91,
    message: "A SQL statement contains JavaScript template interpolation. Interpolated values can change query structure and may introduce SQL injection.",
    recommendation: "Use parameterized queries or the database client's query builder instead of interpolating values into SQL text."
  },
  hardcodedSecret: {
    id: "security/hardcoded-credential",
    title: "Possible hard-coded credential",
    severity: "high",
    category: "security",
    confidence: 0.84,
    message: "A credential-like variable or property appears to be assigned a literal string. Committed credentials can be exposed through repository history and logs.",
    recommendation: "Load credentials from a secret manager or environment variable and rotate any real credential that was committed."
  },
  emptyCatch: {
    id: "reliability/empty-catch",
    title: "Empty catch block suppresses an error",
    severity: "medium",
    category: "reliability",
    confidence: 0.97,
    message: "The exception is swallowed without logging, recovery, or propagation. This can hide failures and leave the application in an unexpected state.",
    recommendation: "Handle the expected failure explicitly, add useful context to logs, or rethrow the error."
  },
  tsIgnore: {
    id: "maintainability/ts-ignore",
    title: "TypeScript error suppression",
    severity: "low",
    category: "maintainability",
    confidence: 0.99,
    message: "@ts-ignore suppresses the next line's type error without checking whether the suppression is still needed.",
    recommendation: "Prefer @ts-expect-error with an explanation, or correct the underlying type mismatch."
  },
  asAny: {
    id: "correctness/unsafe-any-assertion",
    title: "Unsafe assertion to any",
    severity: "medium",
    category: "correctness",
    confidence: 0.89,
    message: "Casting a value to any disables type checking for subsequent operations and can conceal invalid assumptions about the value.",
    recommendation: "Use a concrete type, a discriminated union, or validate the value at runtime before narrowing it."
  },
  debugger: {
    id: "maintainability/debugger-statement",
    title: "Debugger statement left in source",
    severity: "low",
    category: "maintainability",
    confidence: 0.99,
    message: "A debugger statement can unexpectedly pause execution when developer tools are attached.",
    recommendation: "Remove the debugger statement before merging."
  }
} satisfies Record<string, RuleDefinition>;

const SEVERITY_RANK: Record<ReviewSeverity, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1
};

export function severityAtLeast(value: ReviewSeverity, minimum: ReviewSeverity): boolean {
  return SEVERITY_RANK[value] >= SEVERITY_RANK[minimum];
}

function lineIsChanged(line: number, ranges: ChangedLineRange[]): boolean {
  return ranges.some((range) => line >= range.start && line <= range.end);
}

function stableFingerprint(ruleId: string, filePath: string, line: number, evidence: string): string {
  return createHash("sha256")
    .update(`${ruleId}\0${filePath}\0${line}\0${evidence.trim()}`)
    .digest("hex")
    .slice(0, 20);
}

function isPlaceholderSecret(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized.length < 8 || /^(?:changeme|change-me|example|placeholder|your[-_ ]|xxx+|todo|test|dummy|none|null|undefined|process\.env\.)/.test(normalized);
}

function addFinding(
  findings: ReviewFinding[],
  context: ChangedSourceContext,
  rule: RuleDefinition,
  node: ts.Node,
  sourceFile: ts.SourceFile,
  evidenceOverride?: string
): void {
  const start = node.getStart(sourceFile);
  const end = Math.max(start, node.getEnd() - 1);
  const startLine = sourceFile.getLineAndCharacterOfPosition(start).line + 1;
  const endLine = sourceFile.getLineAndCharacterOfPosition(end).line + 1;
  if (!lineIsChanged(startLine, context.changedRanges)) return;
  const sourceLines = context.source.split(/\r?\n/);
  const evidence = redactSecretsFromSource((evidenceOverride ?? sourceLines[startLine - 1] ?? node.getText(sourceFile)).trim()).slice(0, 500);
  if (!evidence) return;
  const fingerprint = stableFingerprint(rule.id, context.path, startLine, evidence);
  findings.push({
    id: `finding_${fingerprint}`,
    fingerprint,
    ruleId: rule.id,
    title: rule.title,
    message: rule.message,
    severity: rule.severity,
    confidence: rule.confidence,
    category: rule.category,
    path: context.path,
    startLine,
    endLine: Math.min(endLine, context.source.split(/\r?\n/).length),
    evidence,
    recommendation: rule.recommendation,
    source: "static"
  });
}

function isEmptyBlock(block: ts.Block): boolean {
  return block.statements.length === 0 || block.statements.every((statement) =>
    ts.isEmptyStatement(statement) || (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression) && statement.expression.text.trim() === "")
  );
}

function isInterpolatedSql(template: ts.TemplateExpression): boolean {
  const head = template.head.text.trimStart().toLowerCase();
  return /^(select|insert|update|delete|replace|with)\b/.test(head) && template.templateSpans.length > 0;
}

function isDynamicCommandArgument(argument: ts.Expression | undefined): boolean {
  if (!argument) return false;
  if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) return false;
  // A template with no substitutions is a literal; expressions and interpolated templates are dynamic.
  return true;
}

function collectImportedChildProcessAliases(sourceFile: ts.SourceFile): Set<string> {
  const aliases = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== "node:child_process" && statement.moduleSpecifier.text !== "child_process") continue;
    const clause = statement.importClause;
    if (!clause) continue;
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) aliases.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const importedName = (element.propertyName ?? element.name).text;
        if (importedName === "exec" || importedName === "execSync") aliases.add(element.name.text);
      }
    }
  }
  return aliases;
}

function isChildProcessCommandCall(expression: ts.Expression, aliases: Set<string>): boolean {
  if (ts.isIdentifier(expression)) return aliases.has(expression.text);
  if (ts.isPropertyAccessExpression(expression) && (expression.name.text === "exec" || expression.name.text === "execSync")) {
    return ts.isIdentifier(expression.expression) && aliases.has(expression.expression.text);
  }
  return false;
}

function hardcodedCredentialLine(sourceLines: string[]): Array<{ line: number; text: string }> {
  const findings: Array<{ line: number; text: string }> = [];
  const pattern = /\b(password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*(["'`])([^"'`]{8,})\2/i;
  sourceLines.forEach((line, index) => {
    const match = pattern.exec(line);
    if (match?.[3] && !isPlaceholderSecret(match[3])) findings.push({ line: index + 1, text: line.trim() });
  });
  return findings;
}

export function runStaticRules(context: ChangedSourceContext): ReviewFinding[] {
  const extension = path.extname(context.path).toLowerCase();
  if (![".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(extension)) return [];
  const scriptKind = extension.endsWith("x") ? ts.ScriptKind.TSX : [".js", ".mjs", ".cjs"].includes(extension) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(context.path, context.source, ts.ScriptTarget.Latest, true, scriptKind);
  const findings: ReviewFinding[] = [];
  const childProcessAliases = collectImportedChildProcessAliases(sourceFile);

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval") {
      addFinding(findings, context, RULES.eval, node, sourceFile);
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression) && node.expression.text === "Function") {
      addFinding(findings, context, RULES.functionConstructor, node, sourceFile);
    }
    if (ts.isDebuggerStatement(node)) addFinding(findings, context, RULES.debugger, node, sourceFile);
    if (ts.isCatchClause(node) && node.block && isEmptyBlock(node.block)) {
      addFinding(findings, context, RULES.emptyCatch, node, sourceFile);
    }
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && node.type.kind === ts.SyntaxKind.AnyKeyword) {
      addFinding(findings, context, RULES.asAny, node, sourceFile);
    }
    if (ts.isCallExpression(node) && isChildProcessCommandCall(node.expression, childProcessAliases) && isDynamicCommandArgument(node.arguments[0])) {
      addFinding(findings, context, RULES.dynamicCommand, node, sourceFile);
    }
    if (ts.isTemplateExpression(node) && !ts.isTaggedTemplateExpression(node.parent) && isInterpolatedSql(node)) {
      addFinding(findings, context, RULES.interpolatedSql, node, sourceFile);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const lines = context.source.split(/\r?\n/);
  for (const item of hardcodedCredentialLine(lines)) {
    if (!lineIsChanged(item.line, context.changedRanges)) continue;
    const safeEvidence = redactSecretsFromSource(item.text).slice(0, 500);
    const fingerprint = stableFingerprint(RULES.hardcodedSecret.id, context.path, item.line, safeEvidence);
    findings.push({
      id: `finding_${fingerprint}`,
      fingerprint,
      ruleId: RULES.hardcodedSecret.id,
      title: RULES.hardcodedSecret.title,
      message: RULES.hardcodedSecret.message,
      severity: RULES.hardcodedSecret.severity,
      confidence: RULES.hardcodedSecret.confidence,
      category: RULES.hardcodedSecret.category,
      path: context.path,
      startLine: item.line,
      endLine: item.line,
      evidence: safeEvidence,
      recommendation: RULES.hardcodedSecret.recommendation,
      source: "static"
    });
  }

  lines.forEach((line, index) => {
    if (/^\s*\/\/\s*@ts-ignore\b/.test(line) && lineIsChanged(index + 1, context.changedRanges)) {
      const fingerprint = stableFingerprint(RULES.tsIgnore.id, context.path, index + 1, line.trim());
      findings.push({
        id: `finding_${fingerprint}`,
        fingerprint,
        ruleId: RULES.tsIgnore.id,
        title: RULES.tsIgnore.title,
        message: RULES.tsIgnore.message,
        severity: RULES.tsIgnore.severity,
        confidence: RULES.tsIgnore.confidence,
        category: RULES.tsIgnore.category,
        path: context.path,
        startLine: index + 1,
        endLine: index + 1,
        evidence: line.trim(),
        recommendation: RULES.tsIgnore.recommendation,
        source: "static"
      });
    }
  });

  return findings;
}

export const REVIEW_SEVERITY_ORDER: ReviewSeverity[] = ["critical", "high", "medium", "low", "info"];
