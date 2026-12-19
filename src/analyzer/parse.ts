import * as path from 'node:path';
import ts from 'typescript';

export interface ImportBinding {
  /** Name as exported by the target module; 'default' for default imports. */
  imported: string;
  /** Local alias in this file - what JSX would reference. */
  local: string;
  isNamespace?: boolean;
}

export interface ImportRef {
  /** For unanalyzable specifiers this is the raw source text of the argument. */
  specifier: string;
  kind: 'imports' | 'imports-type' | 'reexports' | 'dynamic-imports' | 'requires';
  at: { line: number; character: number };
  bindings: ImportBinding[];
  /**
   * The specifier is not a string literal, e.g. import(`./locale/${lang}`).
   * Statically undecidable rather than a resolution failure - the two must be
   * counted separately or the accuracy metric lies.
   */
  unanalyzable?: boolean;
}

export interface ReExport {
  /** Module specifier being re-exported from. */
  specifier: string;
  /** True for `export * from "./x"`. */
  star: boolean;
  /** For named re-exports: exported name plus the name in the source module. */
  names: Array<{ exported: string; imported: string }>;
}

/** One parameter or object-destructured prop a symbol receives. */
export interface PropInfo {
  name: string;
  /** Declared type, trimmed. Absent when the source gives no annotation. */
  type?: string;
  optional?: boolean;
}

/**
 * What an exported symbol takes and gives back, read syntactically.
 *
 * No type checker: building a ts.Program over a large repo costs seconds per
 * scan, and the annotations people actually write are right there in the AST.
 * So a prop list is "what the source says", never an inferred type - and a
 * missing `type` is honest about that rather than guessed.
 */
export interface ExportSignature {
  /** Export name; 'default' for a default export. */
  name: string;
  kind: 'component' | 'hook' | 'function' | 'class' | 'const' | 'type';
  /** Component props, or plain parameters for anything else. */
  props: PropInfo[];
  /** Name of the annotated props/first-param type, when there is one. */
  propsType?: string;
  /** Declared return type, or 'JSX.Element' when inferred from a JSX body. */
  returns?: string;
  at: { line: number; character: number };
}

export interface ParseResult {
  imports: ImportRef[];
  reExports: ReExport[];
  /** Names exported and defined in this file (not re-exported). */
  localExports: string[];
  /** Props and return value of each locally-defined export. */
  signatures: ExportSignature[];
  directive?: 'use client' | 'use server';
  /** Local identifiers used as JSX element names - powers the `renders` badge. */
  jsxNames: Set<string>;
  callsCreateContext: boolean;
  definesComponent: boolean;
  definesHook: boolean;
  /** True when every export is type-only (interface/type/.d.ts). */
  typeOnlyModule: boolean;
  hasSyntaxError: boolean;
}

function scriptKind(file: string): ts.ScriptKind {
  switch (path.extname(file)) {
    case '.tsx': return ts.ScriptKind.TSX;
    case '.jsx': return ts.ScriptKind.JSX;
    case '.js': case '.mjs': case '.cjs': return ts.ScriptKind.JS;
    default: return ts.ScriptKind.TS;
  }
}

/** Leading 'use client' / 'use server' directive, if any. */
function readDirective(sf: ts.SourceFile): ParseResult['directive'] {
  for (const stmt of sf.statements) {
    if (!ts.isExpressionStatement(stmt)) break;
    const e = stmt.expression;
    if (!ts.isStringLiteral(e) && !ts.isNoSubstitutionTemplateLiteral(e)) break;
    if (e.text === 'use client' || e.text === 'use server') return e.text;
  }
  return undefined;
}

/**
 * Root identifier of a JSX tag name: Foo -> Foo, Foo.Bar -> Foo.
 * `dotted` matters because a dotted tag (`<ns.Thing/>`) is never an intrinsic
 * HTML element, so the lowercase filter must not apply to it.
 */
function jsxRootName(tag: ts.JsxTagNameExpression): { name: string; dotted: boolean } | undefined {
  if (ts.isIdentifier(tag)) return { name: tag.text, dotted: false };
  if (ts.isPropertyAccessExpression(tag)) {
    let e: ts.Expression = tag;
    while (ts.isPropertyAccessExpression(e)) e = e.expression;
    return ts.isIdentifier(e) ? { name: e.text, dotted: true } : undefined;
  }
  return undefined;
}

function bindingsOf(clause: ts.ImportClause | undefined): ImportBinding[] {
  const out: ImportBinding[] = [];
  if (!clause) return out;
  if (clause.name) out.push({ imported: 'default', local: clause.name.text });
  const nb = clause.namedBindings;
  if (nb && ts.isNamespaceImport(nb)) {
    out.push({ imported: '*', local: nb.name.text, isNamespace: true });
  } else if (nb && ts.isNamedImports(nb)) {
    for (const el of nb.elements) {
      out.push({ imported: (el.propertyName ?? el.name).text, local: el.name.text });
    }
  }
  return out;
}

/** Does this node contain JSX anywhere inside it? */
function containsJsx(node: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
  return found;
}

/** Type text is for reading at a glance, not for re-parsing - so it gets cut. */
const MAX_TYPE_LEN = 56;

function typeText(node: ts.Node | undefined, sf: ts.SourceFile): string | undefined {
  if (!node) return undefined;
  const t = node.getText(sf).replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > MAX_TYPE_LEN ? `${t.slice(0, MAX_TYPE_LEN - 1)}…` : t;
}

type TypeDecls = Map<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>;
type FnLike = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration;

/** Every interface/type alias in the file, so `props: Props` can be opened up. */
function collectTypeDecls(sf: ts.SourceFile): TypeDecls {
  const decls: TypeDecls = new Map();
  const walk = (n: ts.Node): void => {
    if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) decls.set(n.name.text, n);
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(sf, walk);
  return decls;
}

function propsFromMembers(members: readonly ts.TypeElement[], sf: ts.SourceFile): PropInfo[] {
  const out: PropInfo[] = [];
  for (const m of members) {
    if (!m.name) continue;
    if (!ts.isPropertySignature(m) && !ts.isMethodSignature(m)) continue;
    out.push({
      name: m.name.getText(sf),
      type: ts.isMethodSignature(m) ? 'function' : typeText(m.type, sf),
      optional: m.questionToken ? true : undefined,
    });
  }
  return out;
}

/**
 * Property members of a type node, following locally declared aliases and
 * intersections. An imported type stops the walk: its members live in another
 * file and guessing them would be worse than saying nothing.
 */
function membersOf(
  type: ts.TypeNode | undefined,
  sf: ts.SourceFile,
  decls: TypeDecls,
  seen = new Set<string>(),
): PropInfo[] {
  if (!type) return [];
  if (ts.isTypeLiteralNode(type)) return propsFromMembers(type.members, sf);
  if (ts.isIntersectionTypeNode(type)) {
    return type.types.flatMap((t) => membersOf(t, sf, decls, seen));
  }
  if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
    const name = type.typeName.text;
    if (seen.has(name)) return []; // self-referential alias
    seen.add(name);
    const d = decls.get(name);
    if (!d) return [];
    return ts.isInterfaceDeclaration(d)
      ? propsFromMembers(d.members, sf)
      : membersOf(d.type, sf, decls, seen);
  }
  return [];
}

/**
 * What a symbol receives.
 *
 * One rule covers components and plain functions alike: a single parameter
 * that is an object - destructured, or annotated with a type whose members we
 * can see - is a props bag and gets expanded. Anything else is listed as the
 * parameters it literally is.
 */
function propsOf(
  fn: FnLike | undefined,
  sf: ts.SourceFile,
  decls: TypeDecls,
  /** Props type from a declaration-site annotation, e.g. `const C: FC<Props>`. */
  annotated?: ts.TypeNode,
): { props: PropInfo[]; propsType?: string } {
  const params = fn?.parameters ?? ([] as readonly ts.ParameterDeclaration[]);
  const first = params[0];
  const typeNode = first?.type ?? annotated;
  const members = membersOf(typeNode, sf, decls);
  const propsType = typeNode && ts.isTypeReferenceNode(typeNode) ? typeText(typeNode, sf) : undefined;

  if (first && ts.isObjectBindingPattern(first.name)) {
    const byName = new Map(members.map((m) => [m.name, m]));
    const props = first.name.elements.map((el) => {
      const name = el.dotDotDotToken
        ? `...${el.name.getText(sf)}`
        : (el.propertyName ?? el.name).getText(sf);
      return byName.get(name) ?? { name };
    });
    return { props, propsType };
  }

  if (params.length <= 1 && members.length > 0) return { props: members, propsType };

  return {
    props: params.map((p) => ({
      name: p.name.getText(sf),
      type: typeText(p.type, sf),
      optional: p.questionToken || p.initializer ? true : undefined,
    })),
  };
}

/** The declared return type, or the one thing a JSX/async body tells us for free. */
function returnsOf(fn: FnLike | undefined, sf: ts.SourceFile): string | undefined {
  if (!fn) return undefined;
  if (fn.type) return typeText(fn.type, sf);
  if (fn.body && containsJsx(fn)) return 'JSX.Element';
  const isAsync = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
  return isAsync ? 'Promise<…>' : undefined;
}

/** The function behind an export, unwrapping the forms people actually write. */
function asFunction(node: ts.Node | undefined): FnLike | undefined {
  if (!node) return undefined;
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
  // React.memo(Comp), forwardRef((props, ref) => ...), observer(Comp)
  if (ts.isCallExpression(node)) {
    for (const arg of node.arguments) {
      const inner = asFunction(arg);
      if (inner) return inner;
    }
  }
  if (ts.isParenthesizedExpression(node)) return asFunction(node.expression);
  return undefined;
}

function kindOf(name: string, fn: FnLike | undefined, hasJsx: boolean): ExportSignature['kind'] {
  if (/^use[A-Z]/.test(name)) return 'hook';
  if (hasJsx && (name === 'default' || /^[A-Z]/.test(name))) return 'component';
  return fn ? 'function' : 'const';
}

export function parseFile(file: string, text: string): ParseResult {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const diags = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;

  const res: ParseResult = {
    imports: [],
    reExports: [],
    localExports: [],
    signatures: [],
    directive: readDirective(sf),
    jsxNames: new Set(),
    callsCreateContext: false,
    definesComponent: false,
    definesHook: false,
    typeOnlyModule: false,
    hasSyntaxError: (diags?.length ?? 0) > 0,
  };

  const pos = (n: ts.Node) => {
    const lc = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    return { line: lc.line + 1, character: lc.character };
  };

  const isExported = (n: ts.Node): boolean =>
    !!(ts.getCombinedModifierFlags(n as ts.Declaration) & ts.ModifierFlags.Export);

  // Collected up front: a props interface is often declared below the
  // component that uses it, so the walk below must not be the one discovering it.
  const typeDecls = collectTypeDecls(sf);

  const addSignature = (
    name: string,
    node: ts.Node,
    fn: FnLike | undefined,
    hasJsx: boolean,
    annotated?: ts.TypeNode,
  ): void => {
    const { props, propsType } = propsOf(fn, sf, typeDecls, annotated);
    res.signatures.push({
      name,
      kind: kindOf(name, fn, hasJsx),
      props,
      propsType,
      returns: returnsOf(fn, sf) ?? (fn ? undefined : typeText(annotated, sf)),
      at: pos(node),
    });
  };

  let valueExports = 0;
  let typeExports = 0;

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      res.imports.push({
        specifier: node.moduleSpecifier.text,
        kind: node.importClause?.isTypeOnly ? 'imports-type' : 'imports',
        at: pos(node),
        bindings: bindingsOf(node.importClause),
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text;
      const names: ReExport['names'] = [];
      let star = true;
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        star = false;
        for (const el of node.exportClause.elements) {
          names.push({ exported: el.name.text, imported: (el.propertyName ?? el.name).text });
        }
      } else if (node.exportClause && ts.isNamespaceExport(node.exportClause)) {
        star = false;
        names.push({ exported: node.exportClause.name.text, imported: '*' });
      }
      res.reExports.push({ specifier, star, names });
      res.imports.push({
        specifier,
        kind: node.isTypeOnly ? 'imports-type' : 'reexports',
        at: pos(node),
        bindings: names.map((n) => ({ imported: n.imported, local: n.exported })),
      });
    } else if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynamic || isRequire) && arg) {
        const literal = ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg);
        res.imports.push({
          // Never drop a dynamic import: an undeclared edge is invisible, and
          // invisible is exactly how the other tools end up quietly wrong.
          specifier: literal ? (arg as ts.StringLiteralLike).text : arg.getText(sf),
          kind: isDynamic ? 'dynamic-imports' : 'requires',
          at: pos(node),
          bindings: [],
          unanalyzable: literal ? undefined : true,
        });
      }
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === 'createContext') {
        res.callsCreateContext = true;
      } else if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'createContext') {
        res.callsCreateContext = true;
      }
    } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const n = jsxRootName(node.tagName);
      // A bare lowercase tag is an intrinsic HTML element, never an import.
      // A dotted tag always refers to a binding, whatever its case.
      if (n && (n.dotted || /^[A-Z]/.test(n.name))) res.jsxNames.add(n.name);
    }

    // Exports defined in this file.
    if (ts.isExportAssignment(node)) {
      res.localExports.push('default');
      valueExports++;
      const jsx = containsJsx(node);
      if (jsx) res.definesComponent = true;
      addSignature('default', node, asFunction(node.expression), jsx);
    } else if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      if (isExported(node)) {
        res.localExports.push(node.name.text);
        typeExports++;
        res.signatures.push({
          name: node.name.text,
          kind: 'type',
          props: ts.isInterfaceDeclaration(node)
            ? propsFromMembers(node.members, sf)
            : membersOf(node.type, sf, typeDecls),
          at: pos(node),
        });
      }
    } else if (ts.isEnumDeclaration(node)) {
      // An enum emits runtime code, so it is a value export, not a type export.
      if (isExported(node)) {
        res.localExports.push(node.name.text);
        valueExports++;
      }
    } else if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) {
      // export namespace Foo { ... }
      if (isExported(node)) {
        res.localExports.push(node.name.text);
        valueExports++;
      }
    } else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
      if (isExported(node)) {
        const isDefault = !!(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Default);
        const name = node.name?.text ?? 'default';
        const exported = isDefault ? 'default' : name;
        res.localExports.push(exported);
        valueExports++;
        if (/^use[A-Z]/.test(name)) res.definesHook = true;
        const jsx = containsJsx(node);
        if ((isDefault || /^[A-Z]/.test(name)) && jsx) res.definesComponent = true;
        if (ts.isClassDeclaration(node)) {
          res.signatures.push({ name: exported, kind: 'class', props: [], at: pos(node) });
        } else {
          addSignature(exported, node, node, jsx);
        }
      }
    } else if (ts.isVariableStatement(node)) {
      if (isExported(node)) {
        for (const d of node.declarationList.declarations) {
          if (!ts.isIdentifier(d.name)) continue;
          res.localExports.push(d.name.text);
          valueExports++;
          if (/^use[A-Z]/.test(d.name.text)) res.definesHook = true;
          const jsx = !!d.initializer && containsJsx(d.initializer);
          if (/^[A-Z]/.test(d.name.text) && jsx) res.definesComponent = true;
          // `const C: FC<Props> = (p) => ...` keeps its props at the declaration
          // site, so the annotation's first type argument is where they live.
          const annotated =
            d.type && ts.isTypeReferenceNode(d.type) && d.type.typeArguments?.length
              ? d.type.typeArguments[0]
              : d.type;
          addSignature(d.name.text, d, asFunction(d.initializer), jsx, annotated);
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      !node.moduleSpecifier &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const el of node.exportClause.elements) {
        res.localExports.push(el.name.text);
        valueExports++;
      }
    }

    ts.forEachChild(node, visit);
  };

  ts.forEachChild(sf, visit);

  res.typeOnlyModule = file.endsWith('.d.ts') || (typeExports > 0 && valueExports === 0);
  res.localExports = [...new Set(res.localExports)];
  return res;
}
