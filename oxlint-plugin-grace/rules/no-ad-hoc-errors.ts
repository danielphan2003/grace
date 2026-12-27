import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, TEST_FILE_PATTERN, unwrapExpression } from "../utils.ts";

const ERROR_IDENT_PATTERN = /^(?:err|error|cause|defect|e)$|(?:Error|Err)$/u;
const STRING_MATCH_METHODS: ReadonlySet<string> = new Set([
  "includes",
  "startsWith",
  "endsWith",
  "match",
  "search",
]);
const COMPARISON_OPERATORS: ReadonlySet<string> = new Set(["===", "!==", "==", "!="]);
const RAW_STATUS_FIELDS: ReadonlySet<string> = new Set(["status", "httpStatus"]);

const isErrorSuperclass = (node: unknown): boolean => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return false;
  if (isIdentifier(expr, "Error")) return true;
  if (expr.value.type === "MemberExpression" && !expr.value.computed) {
    const obj = unwrapExpression(expr.value.object);
    const prop = getPropertyName(expr.value.property);
    return isIdentifier(obj, "globalThis") && Option.isSome(prop) && prop.value === "Error";
  }
  return false;
};

const getTaggedErrorName = (node: ESTree.CallExpression): string | null => {
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee)) return null;

  // Schema.TaggedError<T>()("Name", { ... })
  let isTaggedError = false;
  if (callee.value.type === "CallExpression") {
    const inner = unwrapExpression(callee.value.callee);
    if (Option.isSome(inner) && inner.value.type === "MemberExpression" && !inner.value.computed) {
      const obj = unwrapExpression(inner.value.object);
      const prop = getPropertyName(inner.value.property);
      isTaggedError =
        isIdentifier(obj, "Schema") && Option.isSome(prop) && prop.value === "TaggedError";
    }
  } else if (callee.value.type === "MemberExpression" && !callee.value.computed) {
    // Schema.TaggedError("Name", { ... })
    const obj = unwrapExpression(callee.value.object);
    const prop = getPropertyName(callee.value.property);
    isTaggedError =
      isIdentifier(obj, "Schema") && Option.isSome(prop) && prop.value === "TaggedError";
  }

  if (!isTaggedError || node.arguments.length < 2) return null;
  const nameArg = unwrapExpression(node.arguments[0]);
  if (Option.isNone(nameArg) || nameArg.value.type !== "Literal") return null;
  return typeof nameArg.value.value === "string" ? nameArg.value.value : null;
};

const isRegexExpression = (node: unknown): boolean => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return false;
  if (expr.value.type === "Literal" && "regex" in expr.value && Boolean(expr.value.regex)) {
    return true;
  }
  return (
    expr.value.type === "NewExpression" &&
    isIdentifier(unwrapExpression(expr.value.callee), "RegExp")
  );
};

interface ScopeLike {
  readonly set: { get(name: string): unknown };
  readonly upper: ScopeLike | null;
}

const resolveVariable = (scope: unknown, name: string): unknown => {
  let current = scope as ScopeLike | null;
  while (current !== null) {
    const variable = current.set.get(name);
    if (variable !== undefined) return variable;
    current = current.upper;
  }
  return undefined;
};

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Enforce status-free Schema.TaggedError domain errors and ban matching on error.message strings.",
    },
    schema: [],
  },
  create(context) {
    const filename = context.filename ?? "";
    const inTestFile = TEST_FILE_PATTERN.test(filename);
    const catchParams = new Set<unknown>();
    const errorMessageAliases = new Set<unknown>();

    const isErrorObject = (node: unknown): boolean => {
      const expr = unwrapExpression(node);
      if (Option.isNone(expr) || expr.value.type !== "Identifier") return false;
      const variable = resolveVariable(context.sourceCode.getScope(expr.value), expr.value.name);
      return (
        (variable !== undefined && catchParams.has(variable)) ||
        ERROR_IDENT_PATTERN.test(expr.value.name)
      );
    };

    const isErrorMessageExpr = (node: unknown): boolean => {
      const expr = unwrapExpression(node);
      if (Option.isNone(expr)) return false;
      if (expr.value.type === "Identifier") {
        const variable = resolveVariable(context.sourceCode.getScope(expr.value), expr.value.name);
        return variable !== undefined && errorMessageAliases.has(variable);
      }
      if (expr.value.type === "MemberExpression" && !expr.value.computed) {
        const prop = getPropertyName(expr.value.property);
        return Option.isSome(prop) && prop.value === "message" && isErrorObject(expr.value.object);
      }
      return false;
    };

    const initializerReadsErrorMessage = (node: unknown): boolean => {
      const expr = unwrapExpression(node);
      if (Option.isNone(expr)) return false;
      if (isErrorMessageExpr(expr.value)) return true;
      if (expr.value.type === "ConditionalExpression") {
        return (
          initializerReadsErrorMessage(expr.value.consequent) ||
          initializerReadsErrorMessage(expr.value.alternate)
        );
      }
      return false;
    };

    const checkClass = (node: ESTree.Class) => {
      if (node.superClass !== null && isErrorSuperclass(node.superClass)) {
        const name = node.id?.name ?? "custom error";
        context.report({
          node,
          message: `Define ${name} with Schema.TaggedError instead of extending Error.`,
        });
      }
    };

    const reportMessageMatch = (node: ESTree.Node) => {
      context.report({
        node,
        message:
          "Do not branch on error.message strings; match a Schema.TaggedError tag or typed reason instead.",
      });
    };

    return {
      ClassDeclaration: checkClass,
      ClassExpression: checkClass,
      CallExpression(node) {
        const errorName = getTaggedErrorName(node);
        if (errorName !== null) {
          const fieldsArg = unwrapExpression(node.arguments[1]);
          if (Option.isSome(fieldsArg) && fieldsArg.value.type === "ObjectExpression") {
            for (const prop of fieldsArg.value.properties) {
              if (prop.type !== "Property") continue;
              const propName = getPropertyName(prop.key);
              if (Option.isSome(propName) && RAW_STATUS_FIELDS.has(propName.value)) {
                context.report({
                  node: prop,
                  message: `Do not put a raw HTTP "${propName.value}" field on ${errorName}; use typed reason literals and map to HTTP status at the transport boundary.`,
                });
              }
            }
          }
          return;
        }

        if (inTestFile) return;
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return;
        if (callee.value.computed) return;
        const prop = getPropertyName(callee.value.property);
        if (Option.isNone(prop)) return;

        if (STRING_MATCH_METHODS.has(prop.value) && isErrorMessageExpr(callee.value.object)) {
          reportMessageMatch(node);
          return;
        }
        if (
          prop.value === "test" &&
          node.arguments.length >= 1 &&
          isRegexExpression(callee.value.object) &&
          isErrorMessageExpr(node.arguments[0])
        ) {
          reportMessageMatch(node);
        }
      },
      CatchClause(node) {
        if (node.param !== null && node.param.type === "Identifier") {
          const variable = resolveVariable(context.sourceCode.getScope(node.body), node.param.name);
          if (variable !== undefined) catchParams.add(variable);
        }
      },
      VariableDeclarator(node) {
        if (inTestFile || node.id.type !== "Identifier" || node.init === null) return;
        if (initializerReadsErrorMessage(node.init)) {
          const variable = resolveVariable(context.sourceCode.getScope(node.id), node.id.name);
          if (variable !== undefined) errorMessageAliases.add(variable);
        }
      },
      BinaryExpression(node) {
        if (inTestFile || !COMPARISON_OPERATORS.has(node.operator)) return;
        if (isErrorMessageExpr(node.left) || isErrorMessageExpr(node.right)) {
          reportMessageMatch(node);
        }
      },
    };
  },
});
