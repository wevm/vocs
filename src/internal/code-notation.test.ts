import { describe, expect, test } from 'vitest'
import * as CodeNotation from './code-notation.js'

describe('toMarkdown', () => {
  test('turns diff notation into a diff block', () => {
    expect(
      CodeNotation.toMarkdown({
        lang: 'ts',
        meta: '[server.ts]',
        value: [
          "import { Mppx, tempo } from 'mppx/hono' // [!code --]",
          "import { Mppx, stripe } from 'mppx/hono' // [!code ++]",
          '',
          "const amount = '1' // USD // [!code hl]",
        ].join('\n'),
      }),
    ).toMatchInlineSnapshot(`
      {
        "lang": "diff",
        "meta": "[server.ts]",
        "value": "-import { Mppx, tempo } from 'mppx/hono'
      +import { Mppx, stripe } from 'mppx/hono'
       
       const amount = '1' // USD",
      }
    `)
  })

  test('applies diff ranges from a comment-only line to the lines after it', () => {
    expect(
      CodeNotation.toMarkdown({
        lang: 'ts',
        meta: null,
        value: ['a()', '// [!code ++:2]', 'b()', 'c()', 'd() // [!code --:2]', 'e()', 'f()'].join(
          '\n',
        ),
      }).value,
    ).toMatchInlineSnapshot(`
      " a()
      +b()
      +c()
      -d()
      -e()
       f()"
    `)
  })

  test('removes presentation-only notation and keeps the code', () => {
    expect(
      CodeNotation.toMarkdown({
        lang: 'ts',
        meta: null,
        value: [
          '// [!code focus:start]',
          'const a = 1 // [!code hl]',
          "const b = 'x' // [!code word:b]",
          '/* [!code collapse:2 collapsed] */',
          'const c = 3',
          '// [!code focus:end]',
        ].join('\n'),
      }),
    ).toMatchInlineSnapshot(`
      {
        "lang": "ts",
        "meta": null,
        "value": "const a = 1
      const b = 'x'
      const c = 3",
      }
    `)
  })

  test('handles shell and HTML comment notation', () => {
    expect(
      CodeNotation.toMarkdown({
        lang: 'bash',
        meta: null,
        value: ['npm install mppx \\ # [!code hl]', '  viem # [!code ++]'].join('\n'),
      }).value,
    ).toMatchInlineSnapshot(`
      " npm install mppx \\
      +  viem"
    `)
    expect(
      CodeNotation.toMarkdown({ lang: 'html', meta: null, value: '<div /> <!-- [!code --] -->' }),
    ).toMatchInlineSnapshot(`
      {
        "lang": "diff",
        "meta": null,
        "value": "-<div />",
      }
    `)
  })

  test('keeps escaped notation as literal text', () => {
    expect(
      CodeNotation.toMarkdown({ lang: 'ts', meta: null, value: 'foo() // [\\!code hl]' }).value,
    ).toMatchInlineSnapshot(`"foo() // [!code hl]"`)
  })

  test('drops twoslash directives but keeps hidden code and filenames', () => {
    expect(
      CodeNotation.toMarkdown({
        lang: 'ts',
        meta: 'twoslash',
        value: [
          '// @noErrors',
          '// @filename: config.ts',
          "export const key = 'abc'",
          '// @filename: index.ts',
          '// ---cut---',
          "import { key } from './config'",
          'key',
          '// ^?',
        ].join('\n'),
      }).value,
    ).toMatchInlineSnapshot(`
      "// @filename: config.ts
      export const key = 'abc'
      // @filename: index.ts
      import { key } from './config'
      key"
    `)
  })

  test('leaves twoslash-looking comments alone outside twoslash blocks', () => {
    expect(
      CodeNotation.toMarkdown({ lang: 'ts', meta: null, value: '// ---cut---\nconst a = 1' }).value,
    ).toMatchInlineSnapshot(`
      "// ---cut---
      const a = 1"
    `)
  })
})
