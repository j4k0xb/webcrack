import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';
import {
  generate,
  inlineFunctionAliases,
  inlineVariableAliases,
} from '../../ast-utils';
import { webcrack } from '../../index';

describe('inline decoder', () => {
  test('inline variable', () => {
    const ast = parse(`
      function decoder() {}
      decoder(1);
      (() => {
        const alias = decoder, alias3 = alias;
        alias(2);
        alias3(3);
        (() => {
          let alias2;
          (alias2 = alias)(4);
        });
        let alias4;
        alias4 = alias;
        alias4(5);
      });
  `);
    traverse(ast, {
      FunctionDeclaration(path) {
        const binding = path.scope.getBinding('decoder')!;
        inlineVariableAliases(binding);
        path.stop();
      },
    });
    expect(generate(ast)).toMatchSnapshot();
  });

  test('inline function', () => {
    const ast = parse(`
      function decoder(a, b) {}
      decoder(1, 2);
      function ignore() {
        return decoder(3, 4);
      }
      (() => {
        function alias(a, b) {
          return decoder(a - 625, b);
        }
        alias(2, 3);
        (() => {
          function alias2(a, b) {
            return alias(b - -678, a);
          }
          alias2(4, 5);
        })();
      })();
  `);
    traverse(ast, {
      FunctionDeclaration(path) {
        const binding = path.scope.parent.bindings.decoder;
        inlineFunctionAliases(binding);
        path.stop();
      },
    });

    expect(generate(ast)).toMatchSnapshot();
  });
});

describe('reused decoder aliases', () => {
  const setup = `
    function strings() {
      var items = ["ok", "other"];
      strings = function () { return items; };
      return strings();
    }
    function decode(i) {
      var items = strings();
      return items[i];
    }
    var alias = decode;
  `;

  test.each([
    [
      'a parameter used before assignment',
      'function load(req, id) { var value = req("./foo"); req = alias; return [value, req(0), id]; }',
      '[load.length, load(path => path, 42)]',
    ],
    [
      'a local used after reassignment',
      'function load(n) { var tmp = alias; var value = tmp(0); tmp = n; return [value, tmp]; }',
      '[load(42), typeof tmp]',
    ],
    [
      'a copy of the original parameter',
      'function load(obj) { var copy = obj; obj = alias; return [copy.value, obj(1)]; }',
      'load({value: 42})',
    ],
    [
      'a read before a separate assignment',
      'function load() { var tmp; var before = typeof tmp; tmp = alias; return [before, tmp(0)]; }',
      'load()',
    ],
    [
      'a conditional assignment',
      'function load(fn, ok) { ok && (fn = alias); return fn(0); }',
      '[load(() => 42, false), load(() => 42, true)]',
    ],
  ])('preserves %s', async (_, body, call) => {
    const input = setup + body;
    const result = await webcrack(input, { unpack: false });
    expect(runInNewContext(result.code + '\n' + call)).toEqual(
      runInNewContext(input + '\n' + call),
    );
  });
});
