// Scan of the core's purity (checks/core-purity.nix): the TypeScript compiler
// reads every src/core/*.ts. Specifiers come from preProcessFile (import,
// export-from, side-effect import, import() and require() with a literal) and
// from an AST walk, which also fails any import()/require() call whose argument
// is not a plain string literal. Each specifier must match ^\./[a-z-]+\.ts$.
// usage: node core-purity-scan.mjs <typescript dir> <src/core dir>
import {readdirSync, readFileSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";

const [tsDir, coreDir] = process.argv.slice(2);
if (!tsDir || !coreDir) {
  console.error("usage: core-purity-scan.mjs <typescript dir> <src/core dir>");
  process.exit(2);
}
const ts = (await import(pathToFileURL(join(tsDir, "lib", "typescript.js")).href)).default;
const allowed = /^\.\/[a-z-]+\.ts$/;
const files = readdirSync(coreDir).filter((f) => f.endsWith(".ts")).sort();
let seen = 0;
let bad = 0;
const fail = (file, line, what) => {
  console.error(`core-purity: ${file}:${line}: ${what}`);
  bad++;
};

for (const file of files) {
  const text = readFileSync(join(coreDir, file), "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const check = (spec, line) => {
    seen++;
    if (!allowed.test(spec)) fail(file, line, `'${spec}' is not ./<name>.ts`);
  };
  const viaAst = new Set();
  const walk = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier)) viaAst.add(node.moduleSpecifier.text);
      else fail(file, lineOf(node), "module specifier is not a string literal");
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const e = node.moduleReference.expression;
      if (ts.isStringLiteral(e)) viaAst.add(e.text);
      else fail(file, lineOf(node), "import = require with a non-literal specifier");
    } else if (ts.isImportTypeNode(node)) {
      const l = node.argument.literal;
      if (l && ts.isStringLiteral(l)) viaAst.add(l.text);
      else fail(file, lineOf(node), "import type with a non-literal specifier");
    } else if (ts.isCallExpression(node)) {
      const c = node.expression;
      const isImport = c.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire =
        (ts.isIdentifier(c) && c.text === "require") ||
        (ts.isPropertyAccessExpression(c) && c.name.text === "require");
      if (isImport || isRequire) {
        const a = node.arguments[0];
        if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) viaAst.add(a.text);
        else fail(file, lineOf(node), `non-literal ${isImport ? "import()" : "require()"}`);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  const pre = ts.preProcessFile(text, true, true).importedFiles;
  for (const p of pre) check(p.fileName, sf.getLineAndCharacterOfPosition(p.pos).line + 1);
  for (const s of viaAst) if (!pre.some((p) => p.fileName === s)) check(s, 0);
}
if (files.length === 0 || seen === 0) {
  console.error(`core-purity: no files or no imports under ${coreDir} (${files.length} files, ${seen} imports)`);
  process.exit(2);
}
process.exit(bad === 0 ? 0 : 1);
