import type { Binding, NodePath } from '@babel/traverse';
import traverse from '@babel/traverse';
import * as t from '@babel/types';
import * as m from '@codemod/matchers';
import { getPropName } from '.';
import { findParent, varFunctionOrDeclaration } from './matcher';

/**
 * Replace all references of a variable with the initializer.
 * Example:
 * `const a = 1; console.log(a);` -> `console.log(1);`
 *
 * Example with `unsafeAssignments` being `true`:
 * `let a; a = 2; console.log(a);` -> `console.log(2);`
 *
 * @param unsafeAssignments Also inline assignments to the variable (not guaranteed to be the final value)
 */
export function inlineVariable(
  binding: Binding,
  value = m.anyExpression(),
  unsafeAssignments = false,
) {
  const varDeclarator = binding.path.node;
  const varMatcher = m.variableDeclarator(
    m.identifier(binding.identifier.name),
    value,
  );
  const assignmentMatcher = m.assignmentExpression(
    '=',
    m.identifier(binding.identifier.name),
    value,
  );

  if (binding.constant && varMatcher.match(varDeclarator)) {
    binding.referencePaths.forEach((ref) => {
      ref.replaceWith(varDeclarator.init!);
    });
    binding.path.remove();
  } else if (unsafeAssignments && binding.constantViolations.length >= 1) {
    const assignments = binding.constantViolations
      .map((path) => path.node)
      .filter((node) => assignmentMatcher.match(node));
    if (!assignments.length) return;

    function getNearestAssignment(location: number) {
      return assignments.findLast((assignment) => assignment.start! < location);
    }

    for (const ref of binding.referencePaths) {
      const assignment = getNearestAssignment(ref.node.start!);
      if (assignment) ref.replaceWith(assignment.right);
    }

    for (const path of binding.constantViolations) {
      if (path.parentPath?.isExpressionStatement()) {
        path.remove();
      } else if (path.isAssignmentExpression()) {
        path.replaceWith(path.node.right);
      }
    }

    binding.path.remove();
  }
}

/**
 * Make sure the array is immutable and references are valid before using!
 *
 * Example:
 * `const arr = ["foo", "bar"]; console.log(arr[0]);` -> `console.log("foo");`
 */
export function inlineArrayElements(
  array: t.ArrayExpression,
  references: NodePath[],
): void {
  for (const reference of references) {
    const memberPath = reference.parentPath! as NodePath<t.MemberExpression>;
    const property = memberPath.node.property as t.NumericLiteral;
    const index = property.value;
    const replacement = array.elements[index]!;
    memberPath.replaceWith(t.cloneNode(replacement));
  }
}

export function inlineObjectProperties(
  binding: Binding,
  property = m.objectProperty(),
): void {
  const varDeclarator = binding.path.node;
  const objectProperties = m.capture(m.arrayOf(property));
  const varMatcher = m.variableDeclarator(
    m.identifier(binding.identifier.name),
    m.objectExpression(objectProperties),
  );
  if (!varMatcher.match(varDeclarator)) return;

  const propertyMap = new Map(
    objectProperties.current!.map((p) => [getPropName(p.key), p.value]),
  );
  if (
    !binding.referencePaths.every((ref) => {
      const member = ref.parent as t.MemberExpression;
      const propName = getPropName(member.property)!;
      return propertyMap.has(propName);
    })
  )
    return;

  binding.referencePaths.forEach((ref) => {
    const memberPath = ref.parentPath as NodePath<t.MemberExpression>;
    const propName = getPropName(memberPath.node.property)!;
    const value = propertyMap.get(propName)!;

    memberPath.replaceWith(value);
  });

  binding.path.remove();
}

/**
 * Inline function used in control flow flattening (that only returns an expression)
 * Example:
 * - `function fn(a) { return a + 2 }; fn(1)` -> `1 + 2`
 * - `function fn(a, b) { return a(b) }; fn(a, 1)` -> `a(1)`
 * - `function fn(a, b) { return a?.(b) }; fn(a, 1)` -> `a?.(1)`
 * - `function fn(a, ...b) { return a(...b) }; fn(a, 1)` -> `a(1)`
 */
export function inlineFunctionCall(
  fn: t.FunctionExpression | t.FunctionDeclaration,
  caller: NodePath<t.CallExpression>,
): void {
  if (t.isRestElement(fn.params[1])) {
    caller.replaceWith(
      t.callExpression(
        caller.node.arguments[0] as t.Identifier,
        caller.node.arguments.slice(1),
      ),
    );
    return;
  }

  const returnedValue = (fn.body.body[0] as t.ReturnStatement).argument!;
  const clone = t.cloneNode(returnedValue, true);

  // Inline all arguments
  traverse(clone, {
    Identifier(path) {
      const paramIndex = fn.params.findIndex(
        (p) => (p as t.Identifier).name === path.node.name,
      );
      if (paramIndex !== -1) {
        path.replaceWith(
          caller.node.arguments[paramIndex] ??
            t.unaryExpression('void', t.numericLiteral(0)),
        );
        path.skip();
      }
    },
    noScope: true,
  });

  caller.replaceWith(clone);
}

/**
 * Example:
 * `function alias(a, b) { return decode(b - 938, a); } alias(1071, 1077);`
 * or
 * `var alias = function(a, b) { return decode(b - 938, a); }; alias(1071, 1077);`
 * ->
 * `decode(1077 - 938, 1071)`
 */
export function inlineFunctionAliases(binding: Binding): { changes: number } {
  const state = { changes: 0 };
  const refs = [...binding.referencePaths];

  // E.g. alias
  const fnName = m.capture(m.anyString());
  // E.g. decode(b - 938, a)
  const returnedCall = m.capture(
    m.callExpression(
      m.identifier(binding.identifier.name),
      m.anyList(m.slice({ min: 2 })),
    ),
  );
  const matcher = varFunctionOrDeclaration(
    m.identifier(fnName),
    m.anyList(m.slice({ min: 2, matcher: m.identifier() })),
    m.blockStatement([m.returnStatement(returnedCall)]),
  );

  for (const ref of refs) {
    const decl = findParent(ref, matcher);
    if (!decl) continue;

    const fnPath = decl.isFunctionDeclaration()
      ? decl
      : (decl.get('declarations.0.init') as NodePath<t.FunctionExpression>);

    // Avoid false positives of functions that return a string
    // It's only a wrapper if the function's params are used in the decode call
    const paramUsedInDecodeCall = fnPath.node.params.some((param) => {
      const binding = fnPath.scope.getBinding((param as t.Identifier).name);
      return binding?.referencePaths.some((ref) =>
        ref.findParent((p) => p.node === returnedCall.current),
      );
    });
    if (!paramUsedInDecodeCall) continue;

    const fnBinding = fnPath.scope.parent.getBinding(fnName.current!);
    if (!fnBinding) continue;
    // Check all further aliases (`function alias2(a, b) { return alias(a - 1, b + 3); }`)
    const fnRefs = fnBinding.referencePaths;
    refs.push(...fnRefs);

    // E.g. [alias(1071, 1077), alias(1, 2)]
    const callRefs = fnRefs
      .filter(
        (ref) =>
          t.isCallExpression(ref.parent) &&
          t.isIdentifier(ref.parent.callee, { name: fnName.current! }),
      )
      .map((ref) => ref.parentPath!) as NodePath<t.CallExpression>[];

    for (const callRef of callRefs) {
      inlineFunctionCall(fnPath.node, callRef);
      state.changes++;
    }

    decl.remove();
    state.changes++;
  }

  // Have to crawl again because renaming messed up the references
  binding.scope.crawl();
  return state;
}

// Compare siblings in a statement list (or a multi-declarator statement).
// A hoisted function can run before its position in the list.
function follows(path: NodePath, sibling: NodePath): boolean {
  if (!sibling.inList) return false;
  const item = path.find((p) => p.container === sibling.container);
  return !!item && !item.isFunctionDeclaration() && item.key! > sibling.key!;
}

// A write to a parameter or a reused local only affects some of its reads.
// Only remove a declaration if this write supplies the value for every read.
function isSingleAlias(binding: Binding, write: NodePath): boolean {
  const declaration = binding.path;
  if (
    !declaration.isVariableDeclarator() ||
    !t.isIdentifier(declaration.node.id)
  )
    return false;

  const statement = write.parentPath!;
  if (write === declaration) {
    if (!binding.constant) return false;
  } else {
    if (
      declaration.node.init ||
      !follows(write, declaration.parentPath) ||
      binding.constantViolations.length !== 1 ||
      binding.constantViolations[0] !== write
    )
      return false;

    // The result of (alias = decoder)(1) is used directly.
    if (binding.references === 0) return true;
    if (!statement.isExpressionStatement()) return false;
  }

  // A write in a branch cannot supply a read outside that branch.
  return (
    statement.listKey === 'body' &&
    binding.referencePaths.every(
      (ref) =>
        follows(ref, statement) ||
        (write === declaration && follows(ref, declaration)),
    )
  );
}

/**
 * Recursively renames all references to the binding.
 * Make sure the binding name isn't shadowed anywhere!
 *
 * Example: `var alias = decoder; alias(1);` -> `decoder(1);`
 */

export function inlineVariableAliases(
  binding: Binding,
  targetName = binding.identifier.name,
): { changes: number } {
  const state = { changes: 0 };
  const refs = [...binding.referencePaths];
  const varName = m.capture(m.anyString());
  const matcher = m.or(
    m.variableDeclarator(
      m.identifier(varName),
      m.identifier(binding.identifier.name),
    ),
    m.assignmentExpression(
      '=',
      m.identifier(varName),
      m.identifier(binding.identifier.name),
    ),
  );

  for (const ref of refs) {
    if (matcher.match(ref.parent)) {
      const varScope = ref.scope;
      const varBinding = varScope.getBinding(varName.current!);
      if (!varBinding || !isSingleAlias(varBinding, ref.parentPath!)) {
        // The source may itself be an alias whose declaration will be removed.
        if (binding.identifier.name !== targetName) {
          ref.replaceWith(t.identifier(targetName));
          state.changes++;
        }
        continue;
      }
      // Avoid infinite loop from `alias = alias;` (caused by dead code injection?)
      if (ref.isIdentifier({ name: varBinding.identifier.name })) continue;

      // Check all further aliases (`var alias2 = alias;`)
      state.changes += inlineVariableAliases(varBinding, targetName).changes;

      if (ref.parentPath?.isAssignmentExpression()) {
        // Remove `var alias;` when the assignment happens separately
        varBinding.path.remove();

        if (t.isExpressionStatement(ref.parentPath.parent)) {
          // Remove `alias = decoder;`
          ref.parentPath.remove();
        } else {
          // Replace `(alias = decoder)(1);` with `decoder(1);`
          ref.parentPath.replaceWith(t.identifier(targetName));
        }
      } else if (ref.parentPath?.isVariableDeclarator()) {
        // Remove `alias = decoder;` of declarator
        ref.parentPath.remove();
      }
      state.changes++;
    } else {
      // Rename the reference
      ref.replaceWith(t.identifier(targetName));
      state.changes++;
    }
  }

  return state;
}
