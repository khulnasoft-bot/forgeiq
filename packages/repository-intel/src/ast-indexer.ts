import { readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import type { IndexedSourceFile, SourceLanguage, SourceSymbol, SymbolKind } from "@repo-intel/contracts";
import type { WalkedFile } from "./walk.js";
import { isTestPath } from "./walk.js";

function languageFor(filePath: string): SourceLanguage {
  switch (path.extname(filePath).toLowerCase()) {
    case ".ts": case ".mts": case ".cts": return "typescript";
    case ".tsx": return "tsx";
    case ".js": case ".mjs": case ".cjs": return "javascript";
    case ".jsx": return "jsx";
    default: return "unknown";
  }
}

function scriptKindFor(language: SourceLanguage): ts.ScriptKind {
  switch (language) {
    case "tsx": return ts.ScriptKind.TSX;
    case "jsx": return ts.ScriptKind.JSX;
    case "javascript": return ts.ScriptKind.JS;
    default: return ts.ScriptKind.TS;
  }
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function hasAsyncModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword);
}

function nodeLines(node: ts.Node, source: ts.SourceFile): { line: number; endLine: number } {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const end = source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
  return { line: start, endLine: end };
}

function namedSymbol(
  node: ts.Node,
  nameNode: ts.PropertyName | ts.BindingName | undefined,
  kind: SymbolKind,
  source: ts.SourceFile,
  async = false
): SourceSymbol | null {
  if (!nameNode || !ts.isIdentifier(nameNode)) return null;
  const lines = nodeLines(node, source);
  return {
    name: nameNode.text,
    kind,
    ...lines,
    exported: hasExportModifier(node),
    async
  };
}

function collectAst(source: ts.SourceFile): { imports: string[]; exports: string[]; symbols: SourceSymbol[] } {
  const imports = new Set<string>();
  const exports = new Set<string>();
  const symbols: SourceSymbol[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      imports.add(node.moduleSpecifier.text);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      imports.add(node.moduleSpecifier.text);
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      if (expression && ts.isStringLiteralLike(expression)) imports.add(expression.text);
    }

    if (ts.isFunctionDeclaration(node)) {
      const symbol = namedSymbol(node, node.name, "function", source, hasAsyncModifier(node));
      if (symbol) symbols.push(symbol);
    } else if (ts.isClassDeclaration(node)) {
      const symbol = namedSymbol(node, node.name, "class", source);
      if (symbol) symbols.push(symbol);
    } else if (ts.isInterfaceDeclaration(node)) {
      const symbol = namedSymbol(node, node.name, "interface", source);
      if (symbol) symbols.push(symbol);
    } else if (ts.isTypeAliasDeclaration(node)) {
      const symbol = namedSymbol(node, node.name, "type", source);
      if (symbol) symbols.push(symbol);
    } else if (ts.isEnumDeclaration(node)) {
      const symbol = namedSymbol(node, node.name, "enum", source);
      if (symbol) symbols.push(symbol);
    } else if (ts.isMethodDeclaration(node)) {
      const symbol = namedSymbol(node, node.name, "method", source, hasAsyncModifier(node));
      if (symbol) symbols.push(symbol);
    } else if (ts.isVariableDeclaration(node)) {
      const initializer = node.initializer;
      if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
        const parent = node.parent.parent;
        const symbol = namedSymbol(parent, node.name, "variable", source, hasAsyncModifier(initializer));
        if (symbol) symbols.push(symbol);
      }
    }

    if (hasExportModifier(node) && "name" in node) {
      const maybeName = (node as ts.NamedDeclaration).name;
      if (maybeName && ts.isIdentifier(maybeName)) exports.add(maybeName.text);
    }
    if (ts.isExportAssignment(node)) exports.add("default");
    ts.forEachChild(node, visit);
  };

  visit(source);
  return {
    imports: [...imports].sort(),
    exports: [...exports].sort(),
    symbols: symbols.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name))
  };
}

export async function indexSourceFile(
  file: WalkedFile,
  suppliedContent?: string,
  contentHash = ""
): Promise<IndexedSourceFile> {
  const content = suppliedContent ?? await readFile(file.absolutePath, "utf8");
  if (content.includes("\0")) {
    return {
      path: file.relativePath,
      language: "unknown",
      bytes: file.bytes,
      contentHash,
      lineCount: 0,
      isTestFile: isTestPath(file.relativePath),
      packageName: null,
      imports: [], exports: [], symbols: [], resolvedImports: [], unresolvedLocalImports: []
    };
  }
  const language = languageFor(file.relativePath);
  const source = ts.createSourceFile(
    file.relativePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(language)
  );
  const indexed = collectAst(source);
  return {
    path: file.relativePath,
    language,
    bytes: file.bytes,
    contentHash,
    lineCount: content.length === 0 ? 0 : content.split(/\r?\n/).length,
    isTestFile: isTestPath(file.relativePath),
    packageName: null,
    imports: indexed.imports,
    exports: indexed.exports,
    symbols: indexed.symbols,
    resolvedImports: [],
    unresolvedLocalImports: []
  };
}
