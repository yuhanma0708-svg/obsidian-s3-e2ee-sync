import { readdir, readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const forbidden = new Set(builtinModules);
const nodeGlobals = new Set(['Buffer', 'process', 'global', '__dirname', '__filename', 'setImmediate']);
const hostModule = /^(?:obsidian|electron|@(?:codemirror|lezer)\/.+)$/;

async function sources(dir) {
  const results = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) results.push(...await sources(path));
    else if (/\.[cm]?[jt]sx?$/.test(item.name)) results.push(path);
  }
  return results;
}

export async function verifyMobileBundle(root) {
  const issues = [];
  const bundlePath = join(root, 'main.js');
  const paths = [bundlePath, ...await sources(join(root, 'src'))];
  // Resolve lexical bindings without importing the build machine's ambient Node types.
  const program = ts.createProgram(paths, { allowJs: true, noLib: true, noResolve: true,
    types: [], moduleDetection: ts.ModuleDetectionKind.Force });
  const checker = program.getTypeChecker();
  for (const path of paths) {
    const file = program.getSourceFile(path);
    function report(node, message) {
      const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
      issues.push(relative(root, path) + ':' + line + ' ' + message);
    }
    function check(node, specifier) {
      const literal = specifier && ts.isStringLiteralLike(specifier);
      if (literal && !specifier.text.startsWith('node:') && !forbidden.has(specifier.text) &&
          !forbidden.has(specifier.text.split('/')[0]) &&
          (path !== bundlePath || hostModule.test(specifier.text))) return;
      report(node, literal ? specifier.text : 'dynamic module lookup');
    }
    function visit(node) {
      if (ts.isIdentifier(node) && nodeGlobals.has(node.text)) {
        const parent = node.parent;
        const shorthand = ts.isShorthandPropertyAssignment(parent) && parent.name === node;
        const reference = shorthand || (parent.name !== node && parent.propertyName !== node &&
          !ts.isQualifiedName(parent) && !ts.isTypeQueryNode(parent) && !ts.isPartOfTypeNode(node) &&
          !ts.isLabeledStatement(parent) && !ts.isBreakOrContinueStatement(parent));
        if (reference) {
          const symbol = shorthand ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
          if (!symbol?.declarations?.some(decl => !(ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Ambient))) {
            report(node, 'free Node global ' + node.text);
          }
        }
      }
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        check(node, node.moduleSpecifier);
      } else if (ts.isExternalModuleReference(node)) {
        check(node, node.expression);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        check(node, node.argument.literal);
      } else if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (expr.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(expr) && ['require', '__require'].includes(expr.text)) ||
            (ts.isPropertyAccessExpression(expr) && expr.name.text === 'require')) check(node, node.arguments[0]);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  if (manifest.isDesktopOnly !== false) issues.push('manifest.json must enable mobile');
  if (issues.length) throw new Error(issues.join('\n'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifyMobileBundle(fileURLToPath(new URL('../', import.meta.url)));
  console.log('Verified src/, main.js and manifest.json for mobile. Zero Node.js built-in imports or free Node globals.');
}
