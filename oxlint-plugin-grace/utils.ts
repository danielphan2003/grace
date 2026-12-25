import type { ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

type ExpressionWrapper =
  | ESTree.ChainExpression
  | ESTree.ParenthesizedExpression
  | ESTree.TSNonNullExpression
  | ESTree.TSAsExpression
  | ESTree.TSTypeAssertion;

type AstNode = ESTree.Node;

export type FunctionNode = ESTree.Function | ESTree.ArrowFunctionExpression;

const asAstNode = (node: unknown): Option.Option<AstNode> =>
  typeof node === "object" && node !== null && "type" in node && typeof node.type === "string"
    ? Option.some(node as AstNode)
    : Option.none();

const isExpressionWrapper = (node: AstNode): node is ExpressionWrapper =>
  node.type === "ChainExpression" ||
  node.type === "ParenthesizedExpression" ||
  node.type === "TSNonNullExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "TSTypeAssertion";

export const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

export const isFunctionNode = (node: AstNode): node is FunctionNode =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

export function unwrapExpression(node: unknown): Option.Option<AstNode> {
  let current = asAstNode(node);

  while (Option.isSome(current) && isExpressionWrapper(current.value)) {
    current = asAstNode(current.value.expression);
  }

  return current;
}

export function getPropertyName(node: unknown): Option.Option<string> {
  const expression = asAstNode(node);
  if (Option.isNone(expression)) return Option.none();
  const value = expression.value;
  if (value.type === "Identifier") return Option.some(value.name);
  if (value.type === "PrivateIdentifier") return Option.some(value.name);
  if (value.type === "Literal" && typeof value.value === "string") {
    return Option.some(value.value);
  }
  return Option.none();
}

export function getMemberName(node: unknown): Option.Option<readonly [string, string]> {
  const expression = unwrapExpression(node);
  if (Option.isNone(expression) || expression.value.type !== "MemberExpression") {
    return Option.none();
  }
  const object = unwrapExpression(expression.value.object);
  const property = getPropertyName(expression.value.property);
  if (Option.isNone(object) || object.value.type !== "Identifier" || Option.isNone(property)) {
    return Option.none();
  }
  return Option.some([object.value.name, property.value] as const);
}

export function isStringLiteral(node: unknown): boolean {
  return Option.exists(
    unwrapExpression(node),
    (expression) => expression.type === "Literal" && typeof expression.value === "string",
  );
}

export function isIdentifier(node: Option.Option<AstNode>, name?: string): boolean {
  if (Option.isNone(node)) return false;
  const expression = node.value;
  return expression.type === "Identifier" && (name === undefined || expression.name === name);
}

interface ImportedNode {
  readonly type: string;
  readonly name?: string;
  readonly value?: string;
}

export interface ImportDefinition {
  readonly type: string;
  readonly node: {
    readonly type: string;
    readonly imported?: ImportedNode;
  };
  readonly parent?: {
    readonly type: string;
    readonly source?: { readonly value?: unknown };
  } | null;
}

interface ScopeLike {
  readonly set: { get(name: string): unknown };
  readonly upper: ScopeLike | null;
}

export function getImportDefinitions(
  scope: unknown,
  name: string,
): ReadonlyArray<ImportDefinition> {
  let current = scope as ScopeLike | null;
  while (current !== null) {
    const variable = current.set.get(name);
    if (variable !== undefined) {
      const defs = (variable as { readonly defs?: ReadonlyArray<unknown> }).defs ?? [];
      return defs.filter(
        (def): def is ImportDefinition =>
          typeof def === "object" && def !== null && "type" in def && def.type === "ImportBinding",
      );
    }
    current = current.upper;
  }
  return [];
}
