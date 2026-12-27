import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const BANNED_RECORD_HELPERS: ReadonlySet<string> = new Set(["isRecord", "isPlainObject"]);

const SHARED_CONTRACT_GUARDS: ReadonlyMap<string, string> = new Map([
  ["isJsWhitespace", "isJsWhitespace"],
  ["isUnicodeWhitespaceCode", "isJsWhitespace"],
  ["isTrimStartWhitespace", "isJsWhitespace"],
  ["isNonEmptyString", "isNonEmptyString"],
  ["isSafeInt", "isSafeInt"],
  ["isNonNegativeInt", "isNonNegativeSafeInt"],
  ["isNonNegativeSafeInt", "isNonNegativeSafeInt"],
  ["isFiniteNumber", "isFiniteNumber"],
  ["isNonNegativeFinite", "isNonNegativeFinite"],
  ["isNullOrString", "isNullOrString"],
  ["isNullOrSafeInt", "isNullOrSafeInt"],
  ["isNullOrFinite", "isNullOrFinite"],
]);

const normalizePath = (filename: string): string => filename.replaceAll("\\", "/");

const isContractsGuardsFile = (filename: string): boolean =>
  normalizePath(filename).endsWith("packages/contracts/src/guards.ts");

const isLyricsAlignmentFile = (filename: string): boolean =>
  normalizePath(filename).endsWith("packages/lyrics-alignment/src/lyrics.ts");

const getIdentifierName = (node: unknown): string | null => {
  const expr = unwrapExpression(node);
  return Option.isSome(expr) && expr.value.type === "Identifier" ? expr.value.name : null;
};

/** Canonical key for an Identifier or static MemberExpression chain (e.g. `obj.acrcloud`). */
const getTargetKey = (node: unknown): string | null => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return null;
  if (expr.value.type === "Identifier") return expr.value.name;
  if (expr.value.type === "MemberExpression" && !expr.value.computed) {
    const obj = getTargetKey(expr.value.object);
    const prop = getPropertyName(expr.value.property);
    if (obj !== null && Option.isSome(prop)) {
      return `${obj}.${prop.value}`;
    }
  }
  return null;
};

const isStringValue = (node: unknown, value: string): boolean => {
  const expr = unwrapExpression(node);
  return Option.isSome(expr) && expr.value.type === "Literal" && expr.value.value === value;
};

const isNullLiteral = (node: unknown): boolean => {
  const expr = unwrapExpression(node);
  return Option.isSome(expr) && expr.value.type === "Literal" && expr.value.value === null;
};

const isTypeofObjectCheck = (node: ESTree.Node, operator: "===" | "!=="): string | null => {
  if (node.type !== "BinaryExpression") return null;
  const matches =
    operator === "==="
      ? node.operator === "===" || node.operator === "=="
      : node.operator === "!==" || node.operator === "!=";
  if (!matches) return null;
  const left = unwrapExpression(node.left);
  const right = unwrapExpression(node.right);
  if (
    Option.isSome(left) &&
    left.value.type === "UnaryExpression" &&
    left.value.operator === "typeof" &&
    isStringValue(node.right, "object")
  ) {
    return getTargetKey(left.value.argument);
  }
  if (
    Option.isSome(right) &&
    right.value.type === "UnaryExpression" &&
    right.value.operator === "typeof" &&
    isStringValue(node.left, "object")
  ) {
    return getTargetKey(right.value.argument);
  }
  return null;
};

const isNullCheck = (node: ESTree.Node, operator: "===" | "!=="): string | null => {
  if (node.type !== "BinaryExpression") return null;
  const matches =
    operator === "==="
      ? node.operator === "===" || node.operator === "=="
      : node.operator === "!==" || node.operator === "!=";
  if (!matches) return null;
  if (isNullLiteral(node.right)) return getTargetKey(node.left);
  if (isNullLiteral(node.left)) return getTargetKey(node.right);
  return null;
};

const isArrayCheck = (node: ESTree.Node, negated: boolean): string | null => {
  let call: Option.Option<ESTree.Node>;
  if (negated) {
    if (node.type !== "UnaryExpression" || node.operator !== "!") return null;
    call = unwrapExpression(node.argument);
  } else {
    call = unwrapExpression(node);
  }
  if (
    Option.isNone(call) ||
    call.value.type !== "CallExpression" ||
    call.value.arguments.length !== 1
  ) {
    return null;
  }
  const callee = unwrapExpression(call.value.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return null;
  const obj = unwrapExpression(callee.value.object);
  const prop = getPropertyName(callee.value.property);
  if (!isIdentifier(obj, "Array") || Option.isNone(prop) || prop.value !== "isArray") {
    return null;
  }
  return getTargetKey(call.value.arguments[0]);
};

const isTruthinessCheck = (node: ESTree.Node, negated: boolean): string | null => {
  if (negated) {
    if (node.type !== "UnaryExpression" || node.operator !== "!") return null;
    return getTargetKey(node.argument);
  }
  return getTargetKey(node);
};

const collectLogicalTerms = (
  node: ESTree.Node,
  operator: "&&" | "||",
  out: Array<ESTree.Node>,
): void => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return;
  if (expr.value.type === "LogicalExpression" && expr.value.operator === operator) {
    collectLogicalTerms(expr.value.left, operator, out);
    collectLogicalTerms(expr.value.right, operator, out);
    return;
  }
  out.push(expr.value);
};

const referencesIdentifier = (node: unknown, name: string): boolean => {
  if (typeof node !== "object" || node === null) return false;
  if (Array.isArray(node)) {
    return node.some((item) => referencesIdentifier(item, name));
  }
  const rec = node as Record<string, unknown>;
  if (rec.type === "Identifier" && rec.name === name) return true;
  if (rec.type === "MemberExpression") {
    return (
      referencesIdentifier(rec.object, name) ||
      (rec.computed === true && referencesIdentifier(rec.property, name))
    );
  }
  if (rec.type === "Property") {
    return (
      (rec.computed === true && referencesIdentifier(rec.key, name)) ||
      referencesIdentifier(rec.value, name)
    );
  }
  for (const [key, value] of Object.entries(rec)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    if (referencesIdentifier(value, name)) return true;
  }
  return false;
};

const isSchemaIsWrapperCall = (node: unknown, paramName: string): boolean => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr) || expr.value.type !== "CallExpression") return false;
  if (expr.value.arguments.length !== 1) return false;
  if (getIdentifierName(expr.value.arguments[0]) !== paramName) return false;
  const callee = unwrapExpression(expr.value.callee);
  if (Option.isNone(callee) || callee.value.type !== "CallExpression") return false;
  if (callee.value.arguments.length !== 1) return false;
  // Do not flag parameter-dependent calls like `x => Schema.is(selectSchema(x))(x)`.
  if (referencesIdentifier(callee.value.arguments[0], paramName)) return false;
  const innerCallee = unwrapExpression(callee.value.callee);
  if (Option.isNone(innerCallee) || innerCallee.value.type !== "MemberExpression") return false;
  const obj = unwrapExpression(innerCallee.value.object);
  const prop = getPropertyName(innerCallee.value.property);
  return isIdentifier(obj, "Schema") && Option.isSome(prop) && prop.value === "is";
};

const isPredicateObjectAlias = (node: ESTree.Node): boolean => {
  if (node.type !== "MemberExpression") return false;
  const obj = unwrapExpression(node.object);
  const prop = getPropertyName(node.property);
  return (
    isIdentifier(obj, "Predicate") &&
    Option.isSome(prop) &&
    (prop.value === "isObject" || prop.value === "isReadonlyObject")
  );
};

const getSoleParamName = (params: ReadonlyArray<ESTree.ParamPattern>): string | null => {
  if (params.length !== 1) return null;
  const param = params[0];
  return param !== undefined && param.type === "Identifier" ? param.name : null;
};

const getReturnedExpression = (
  body: ESTree.BlockStatement | ESTree.Expression | null,
): ESTree.Node | null => {
  if (body === null) return null;
  if (body.type !== "BlockStatement") return body;
  if (body.body.length !== 1) return null;
  const stmt = body.body[0];
  if (stmt === undefined || stmt.type !== "ReturnStatement" || stmt.argument === null) {
    return null;
  }
  return stmt.argument;
};

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Enforce Predicate.isObject, shared @grace/contracts guards, and bare Schema.is(Schema) exports.",
    },
    schema: [],
  },
  create(context) {
    const filename = context.filename ?? "";
    const inGuardsFile = isContractsGuardsFile(filename);
    const inLyricsFile = isLyricsAlignmentFile(filename);

    const checkDeclaredName = (node: ESTree.Node, name: string): void => {
      if (BANNED_RECORD_HELPERS.has(name)) {
        context.report({
          node,
          message: `Do not define local ${name}; use Predicate.isObject from "effect/Predicate".`,
        });
        return;
      }
      const canonical = SHARED_CONTRACT_GUARDS.get(name);
      if (canonical !== undefined && !inGuardsFile) {
        if (inLyricsFile && name === "isUnicodeWhitespaceCode") return;
        context.report({
          node,
          message: `Do not redefine ${name}; import ${canonical} from "@grace/contracts".`,
        });
      }
    };

    const checkWrapperFunction = (
      node: ESTree.Node,
      params: ReadonlyArray<ESTree.ParamPattern>,
      body: ESTree.BlockStatement | ESTree.Expression | null,
    ): void => {
      const paramName = getSoleParamName(params);
      if (paramName === null) return;
      const returned = getReturnedExpression(body);
      if (returned === null) return;
      if (isSchemaIsWrapperCall(returned, paramName)) {
        context.report({
          node,
          message: "Export Schema.is(Schema) directly instead of wrapping it in a function.",
        });
      }
    };

    return {
      FunctionDeclaration(node) {
        if (node.id !== null) {
          checkDeclaredName(node, node.id.name);
        }
        checkWrapperFunction(node, node.params, node.body);
      },
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || node.init === null) return;
        const init = unwrapExpression(node.init);
        if (Option.isNone(init)) return;
        if (
          init.value.type === "ArrowFunctionExpression" ||
          init.value.type === "FunctionExpression"
        ) {
          checkDeclaredName(node, node.id.name);
          checkWrapperFunction(node, init.value.params, init.value.body);
          return;
        }
        if (BANNED_RECORD_HELPERS.has(node.id.name) && isPredicateObjectAlias(init.value)) {
          context.report({
            node,
            message: `Do not alias Predicate.isObject as ${node.id.name}; call Predicate.isObject directly.`,
          });
        }
      },
      LogicalExpression(node) {
        if (node.operator !== "&&" && node.operator !== "||") return;
        if (node.parent.type === "LogicalExpression" && node.parent.operator === node.operator) {
          return;
        }
        const terms: Array<ESTree.Node> = [];
        collectLogicalTerms(node, node.operator, terms);
        if (terms.length < 3) return;

        if (node.operator === "&&") {
          const typeofNames = new Set<string>();
          const presentNames = new Set<string>();
          const notArrayNames = new Set<string>();
          for (const term of terms) {
            const t = isTypeofObjectCheck(term, "===");
            if (t !== null) typeofNames.add(t);
            const n = isNullCheck(term, "!==") ?? isTruthinessCheck(term, false);
            if (n !== null) presentNames.add(n);
            const a = isArrayCheck(term, true);
            if (a !== null) notArrayNames.add(a);
          }
          for (const name of typeofNames) {
            if (presentNames.has(name) && notArrayNames.has(name)) {
              context.report({
                node,
                message: `Use Predicate.isObject(${name}) from "effect/Predicate" instead of manual typeof/null/Array.isArray checks.`,
              });
              return;
            }
          }
          return;
        }

        const notTypeofNames = new Set<string>();
        const absentNames = new Set<string>();
        const arrayNames = new Set<string>();
        for (const term of terms) {
          const t = isTypeofObjectCheck(term, "!==");
          if (t !== null) notTypeofNames.add(t);
          const n = isNullCheck(term, "===") ?? isTruthinessCheck(term, true);
          if (n !== null) absentNames.add(n);
          const a = isArrayCheck(term, false);
          if (a !== null) arrayNames.add(a);
        }
        for (const name of notTypeofNames) {
          if (absentNames.has(name) && arrayNames.has(name)) {
            context.report({
              node,
              message: `Use !Predicate.isObject(${name}) from "effect/Predicate" instead of manual typeof/null/Array.isArray checks.`,
            });
            return;
          }
        }
      },
    };
  },
});
