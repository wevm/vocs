import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as MdAst from 'mdast'
import remarkDirective from 'remark-directive'
import type { Pluggable } from 'unified'
import { describe, expect, test } from 'vitest'
import type * as Changelog from './changelog.js'
import * as Config from './config.js'
import { buildLlmsContent, getMarkdownPagePrelude } from './llms.js'
import { inlineMarkdownComponents } from './markdown-components.js'
import {
  getCompileOptions,
  remarkChangelogMarkdown,
  remarkDefaultFrontmatter,
  remarkExtractFrontmatter,
  remarkFrontmatter,
  remarkStripFrontmatter,
  remarkStripInlineCache,
  remarkStripJs,
} from './mdx.js'

const plugins = {
  rehypePlugins: [],
  remarkPlugins: [
    remarkFrontmatter,
    remarkDefaultFrontmatter,
    remarkExtractFrontmatter,
    remarkStripFrontmatter,
    remarkStripJs,
    remarkStripInlineCache,
  ],
}

describe('buildLlmsContent', () => {
  test('empty pages', async () => {
    const result = await buildLlmsContent({
      pages: [],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs
      "
    `)
    expect(result.full).toMatchInlineSnapshot(`
      "# My Docs

      <!--
      Sitemap:
      -->
      "
    `)
  })

  test('single page with frontmatter', async () => {
    const result = await buildLlmsContent({
      pages: [
        {
          path: '/',
          content: `---
title: Home
description: Welcome to the docs
---

# Welcome

This is the home page.`,
        },
      ],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [Home](/index.md): Welcome to the docs"
    `)
    expect(result.full).toMatchInlineSnapshot(`
      "# My Docs

      <!--
      Sitemap:
      - [Home](/index.md): Welcome to the docs
      -->

      <!-- Source: / -->

      # Welcome

      This is the home page.
      "
    `)
  })

  test('pages without title use their route and report a finding', async () => {
    const result = await buildLlmsContent({
      pages: [
        { path: '/no-title', content: 'No heading, no frontmatter.' },
        { path: '/with-title', content: '---\ntitle: With Title\n---\n\nContent here.' },
      ],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [/no-title](/no-title.md)
      - [With Title](/with-title.md)"
    `)
    expect(result.full).toMatchInlineSnapshot(`
      "# My Docs

      <!--
      Sitemap:
      - [/no-title](/no-title.md)
      - [With Title](/with-title.md)
      -->

      <!-- Source: /no-title -->

      No heading, no frontmatter.

      <!-- Source: /with-title -->

      Content here.
      "
    `)
  })

  test('h1 is used as title when no frontmatter', async () => {
    const result = await buildLlmsContent({
      pages: [{ path: '/page', content: '# My Page Title\n\nContent here.' }],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [My Page Title](/page.md)"
    `)
    expect(result.full).toMatchInlineSnapshot(`
      "# My Docs

      <!--
      Sitemap:
      - [My Page Title](/page.md)
      -->

      <!-- Source: /page -->

      # My Page Title

      Content here.
      "
    `)
  })

  test('expands named and default MDX component imports with a toMarkdown hook', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-components-'))
    const componentPath = path.join(rootDir, 'prompts.ts')
    const pagePath = path.join(rootDir, 'quickstart.mdx')

    try {
      fs.writeFileSync(
        componentPath,
        `export function ServerPrompt() { return null }
ServerPrompt.toMarkdown = async () => [
  { type: 'heading', depth: 2, children: [{ type: 'text', value: 'Server' }] },
  { type: 'code', lang: 'text', value: 'Use mppx on the server.' },
]

const ClientPrompt = {
  toMarkdown: () => ({ type: 'code', lang: 'text', value: 'Use mppx in the client.' }),
}
export default ClientPrompt`,
      )
      fs.writeFileSync(
        pagePath,
        `---
title: Quickstart
---

import ClientPrompt, { ServerPrompt as Prompt } from './prompts.js'

<ClientPrompt />

<Prompt />`,
      )

      await expect(
        inlineMarkdownComponents(fs.readFileSync(pagePath, 'utf-8'), pagePath),
      ).resolves.toContain('```text\nUse mppx in the client.\n```')

      const result = await buildLlmsContent({
        pages: [{ path: '/quickstart', content: { path: pagePath } }],
        title: 'My Docs',
        ...plugins,
      })

      expect(result.full).toContain('```text\nUse mppx in the client.\n```')
      expect(result.full).toContain('## Server\n\n```text\nUse mppx on the server.\n```')
      expect(result.full).not.toContain('<ClientPrompt />')
      expect(result.full).not.toContain('<Prompt />')
      expect(result.results[0]?.content).toContain('Use mppx on the server.')
    } finally {
      fs.rmSync(rootDir, { force: true, recursive: true })
    }
  })

  test('preserves imported components without a toMarkdown hook', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-components-'))
    const componentPath = path.join(rootDir, 'InteractiveWidget.ts')
    const pagePath = path.join(rootDir, 'interactive.mdx')

    try {
      fs.writeFileSync(componentPath, 'export function InteractiveWidget() { return null }')
      fs.writeFileSync(
        pagePath,
        `---
title: Interactive
---

import { InteractiveWidget } from './InteractiveWidget'

<InteractiveWidget />`,
      )

      const result = await buildLlmsContent({
        pages: [{ path: '/interactive', content: { path: pagePath } }],
        title: 'My Docs',
        ...plugins,
      })

      expect(result.full).toContain('<InteractiveWidget />')
    } finally {
      fs.rmSync(rootDir, { force: true, recursive: true })
    }
  })

  test('preserves components with attributes', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-components-'))
    const componentPath = path.join(rootDir, 'ClientPrompt.ts')
    const pagePath = path.join(rootDir, 'quickstart.mdx')

    try {
      fs.writeFileSync(
        componentPath,
        `export function ClientPrompt() { return null }
ClientPrompt.toMarkdown = () => ({ type: 'code', lang: 'text', value: 'Use mppx.' })`,
      )
      fs.writeFileSync(
        pagePath,
        `---
title: Quickstart
---

import { ClientPrompt } from './ClientPrompt'

<ClientPrompt mode="client" />`,
      )

      const result = await buildLlmsContent({
        pages: [{ path: '/quickstart', content: { path: pagePath } }],
        title: 'My Docs',
        ...plugins,
      })

      expect(result.full).toContain('<ClientPrompt mode="client" />')
      expect(result.full).not.toContain('Use mppx.')
    } finally {
      fs.rmSync(rootDir, { force: true, recursive: true })
    }
  })

  test('expands hooks imported through a barrel file', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-components-'))
    const componentsDir = path.join(rootDir, 'components')
    const pagePath = path.join(rootDir, 'quickstart.mdx')

    try {
      fs.mkdirSync(componentsDir)
      fs.writeFileSync(
        path.join(componentsDir, 'index.ts'),
        `export const Prompt = {
  toMarkdown: () => ({ type: 'paragraph', children: [{ type: 'text', value: 'Use mppx.' }] }),
}`,
      )
      fs.writeFileSync(
        pagePath,
        `---
title: Quickstart
---

import { Prompt } from './components'

<Prompt />`,
      )

      const result = await buildLlmsContent({
        pages: [{ path: '/quickstart', content: { path: pagePath } }],
        title: 'My Docs',
        ...plugins,
      })

      expect(result.full).toContain('Use mppx.')
      expect(result.full).not.toContain('<Prompt />')
    } finally {
      fs.rmSync(rootDir, { force: true, recursive: true })
    }
  })

  test('uses Vite-resolved component imports', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-components-'))
    const componentPath = path.join(rootDir, 'Prompt.ts')
    const pagePath = path.join(rootDir, 'quickstart.mdx')

    try {
      fs.writeFileSync(
        componentPath,
        `export const Prompt = {
  toMarkdown: () => ({ type: 'paragraph', children: [{ type: 'text', value: 'Use mppx.' }] }),
}`,
      )
      fs.writeFileSync(
        pagePath,
        `import { Prompt } from 'components'

<Prompt />`,
      )

      await expect(
        inlineMarkdownComponents(fs.readFileSync(pagePath, 'utf-8'), pagePath, {
          resolve: async (source) => (source === 'components' ? componentPath : undefined),
        }),
      ).resolves.toContain('Use mppx.')
    } finally {
      fs.rmSync(rootDir, { force: true, recursive: true })
    }
  })

  test('only expands imported standalone PascalCase components', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-components-'))
    const componentPath = path.join(rootDir, 'Prompt.ts')
    const pagePath = path.join(rootDir, 'quickstart.mdx')

    try {
      fs.writeFileSync(
        componentPath,
        `export const Prompt = {
  toMarkdown: () => ({ type: 'paragraph', children: [{ type: 'text', value: 'Use mppx.' }] }),
}`,
      )
      const source = `import { Prompt } from './Prompt'

<Prompt>custom content</Prompt>

<prompt />

<Unimported />

<Prompt />

<Prompt />`
      fs.writeFileSync(pagePath, source)

      const markdown = await inlineMarkdownComponents(source, pagePath)

      expect(markdown).toContain('<Prompt>custom content</Prompt>')
      expect(markdown).toContain('<prompt />')
      expect(markdown).toContain('<Unimported />')
      expect(markdown.match(/Use mppx\./g)).toHaveLength(2)
    } finally {
      fs.rmSync(rootDir, { force: true, recursive: true })
    }
  })

  test('preserves malformed MDX and unavailable component modules', async () => {
    const filePath = path.join(os.tmpdir(), 'vocs-llms-components-missing.mdx')
    const unavailable = `import { Prompt } from './missing'

<Prompt />`

    await expect(inlineMarkdownComponents('<Prompt', filePath)).resolves.toBe('<Prompt')
    await expect(inlineMarkdownComponents(unavailable, filePath)).resolves.toBe(unavailable)
  })

  test('resolves hooks in imported Markdown files from their own directory', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-components-'))
    const snippetsDir = path.join(rootDir, 'snippets')
    const pagePath = path.join(rootDir, 'quickstart.mdx')

    try {
      fs.mkdirSync(snippetsDir)
      fs.writeFileSync(
        path.join(snippetsDir, 'Prompt.ts'),
        `export const Prompt = {
  toMarkdown: () => ({ type: 'paragraph', children: [{ type: 'text', value: 'Use mppx.' }] }),
}`,
      )
      fs.writeFileSync(
        path.join(snippetsDir, 'example.mdx'),
        `import { Prompt } from './Prompt'

<Prompt />`,
      )
      fs.writeFileSync(
        pagePath,
        `---
title: Quickstart
---

import Example from './snippets/example.mdx'

<Example />`,
      )

      const result = await buildLlmsContent({
        pages: [{ path: '/quickstart', content: { path: pagePath } }],
        title: 'My Docs',
        ...plugins,
      })

      expect(result.full).toContain('Use mppx.')
      expect(result.full).not.toContain('<Prompt />')
    } finally {
      fs.rmSync(rootDir, { force: true, recursive: true })
    }
  })

  test('rejects invalid toMarkdown hook values', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-components-'))
    const componentPath = path.join(rootDir, 'Invalid.ts')
    const pagePath = path.join(rootDir, 'invalid.mdx')

    try {
      fs.writeFileSync(
        componentPath,
        `export function Invalid() { return null }
Invalid.toMarkdown = () => [
  { type: 'paragraph', children: [{ type: 'text', value: 'Valid.' }] },
  'not a Markdown node',
]`,
      )
      fs.writeFileSync(
        pagePath,
        `---
title: Invalid
---

import { Invalid } from './Invalid'

<Invalid />`,
      )

      await expect(
        buildLlmsContent({
          pages: [{ path: '/invalid', content: { path: pagePath } }],
          title: 'My Docs',
          ...plugins,
        }),
      ).rejects.toThrow(
        '<Invalid>: a Markdown renderer must return a string, a Markdown node, or an array of nodes.',
      )
    } finally {
      fs.rmSync(rootDir, { force: true, recursive: true })
    }
  })

  test('pages are sorted by depth then alphabetically', async () => {
    const result = await buildLlmsContent({
      pages: [
        {
          path: '/guide/getting-started',
          content: '---\ntitle: Getting Started\n---\n\nLearn the basics.',
        },
        { path: '/api/', content: '---\ntitle: API\n---\n\nAPI reference docs.' },
        { path: '/about', content: '---\ntitle: About\n---\n\nAbout this project.' },
        { path: '/', content: '---\ntitle: Home\n---\n\nWelcome home.' },
      ],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [Home](/index.md)
      - [About](/about.md)
      - [API](/api.md)
      - [Getting Started](/guide/getting-started.md)"
    `)
    expect(result.full).toMatchInlineSnapshot(`
      "# My Docs

      <!--
      Sitemap:
      - [Home](/index.md)
      - [About](/about.md)
      - [API](/api.md)
      - [Getting Started](/guide/getting-started.md)
      -->

      <!-- Source: / -->

      Welcome home.

      <!-- Source: /about -->

      About this project.

      <!-- Source: /api/ -->

      API reference docs.

      <!-- Source: /guide/getting-started -->

      Learn the basics.
      "
    `)
  })

  test('pages follow sidebar order when provided', async () => {
    const result = await buildLlmsContent({
      pages: [
        { path: '/reference/site-config', content: '---\ntitle: Site Config\n---\n\nConfig.' },
        { path: '/guide/getting-started', content: '---\ntitle: Getting Started\n---\n\nStart.' },
        { path: '/guide/what-is-vocs', content: '---\ntitle: What is Vocs\n---\n\nIntro.' },
        { path: '/guide/markdown', content: '---\ntitle: Markdown\n---\n\nMarkdown.' },
      ],
      sidebar: [
        { text: 'What is Vocs', link: '/guide/what-is-vocs' },
        { text: 'Getting Started', link: '/guide/getting-started' },
        {
          text: 'Writing',
          items: [{ text: 'Markdown', link: '/guide/markdown' }],
        },
        {
          text: 'API',
          items: [{ text: 'Site Config', link: '/reference/site-config' }],
        },
      ],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [What is Vocs](/guide/what-is-vocs.md)
      - [Getting Started](/guide/getting-started.md)
      - [Markdown](/guide/markdown.md)
      - [Site Config](/reference/site-config.md)"
    `)
  })

  test('path-scoped sidebars are flattened in config order', async () => {
    const result = await buildLlmsContent({
      pages: [
        { path: '/reference/components', content: '---\ntitle: Components\n---\n\nComponents.' },
        { path: '/guide/theming', content: '---\ntitle: Theming\n---\n\nTheming.' },
        { path: '/guide/structure', content: '---\ntitle: Structure\n---\n\nStructure.' },
      ],
      sidebar: {
        '/guide': {
          items: [
            { text: 'Structure', link: '/guide/structure' },
            { text: 'Theming', link: '/guide/theming' },
          ],
        },
        '/reference': [{ text: 'Components', link: '/reference/components' }],
      },
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [Structure](/guide/structure.md)
      - [Theming](/guide/theming.md)
      - [Components](/reference/components.md)"
    `)
  })

  test('unlisted pages sort after sidebar pages', async () => {
    const result = await buildLlmsContent({
      pages: [
        { path: '/zebra', content: '---\ntitle: Zebra\n---\n\nZebra.' },
        { path: '/guide/getting-started', content: '---\ntitle: Getting Started\n---\n\nStart.' },
        { path: '/about', content: '---\ntitle: About\n---\n\nAbout.' },
      ],
      sidebar: [{ text: 'Getting Started', link: '/guide/getting-started' }],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [Getting Started](/guide/getting-started.md)
      - [About](/about.md)
      - [Zebra](/zebra.md)"
    `)
  })

  test('external sidebar links are ignored', async () => {
    const result = await buildLlmsContent({
      pages: [
        { path: '/guide/getting-started', content: '---\ntitle: Getting Started\n---\n\nStart.' },
        { path: '/guide/what-is-vocs', content: '---\ntitle: What is Vocs\n---\n\nIntro.' },
      ],
      sidebar: [
        { text: 'GitHub', link: 'https://github.com/wevm/vocs' },
        { text: 'Getting Started', link: '/guide/getting-started' },
      ],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [Getting Started](/guide/getting-started.md)
      - [What is Vocs](/guide/what-is-vocs.md)"
    `)
  })

  test('index path uses /index in nav links', async () => {
    const result = await buildLlmsContent({
      pages: [{ path: '/', content: '---\ntitle: Home\n---\n\nThis is the homepage.' }],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [Home](/index.md)"
    `)
    expect(result.full).toMatchInlineSnapshot(`
      "# My Docs

      <!--
      Sitemap:
      - [Home](/index.md)
      -->

      <!-- Source: / -->

      This is the homepage.
      "
    `)
  })

  test('includes sitemap in page content', async () => {
    const result = await buildLlmsContent({
      pages: [{ path: '/page', content: '---\ntitle: Page\n---\n\nContent.' }],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [Page](/page.md)"
    `)
    expect(result.full).toMatchInlineSnapshot(`
      "# My Docs

      <!--
      Sitemap:
      - [Page](/page.md)
      -->

      <!-- Source: /page -->

      Content.
      "
    `)
    expect(result.results[0]?.content).toMatchInlineSnapshot(`
      "Content.
      "
    `)
  })

  test('uses identical page bodies including guidance in llms-full.txt', async () => {
    const pagePrelude =
      "> **Can't find what you're looking for?** Use `search_docs` on the docs MCP server."
    const result = await buildLlmsContent({
      pages: [{ path: '/page', content: '---\ntitle: Page\n---\n\nContent.' }],
      pagePrelude,
      title: 'My Docs',
      ...plugins,
    })

    expect(result.results[0]?.content).toMatchInlineSnapshot(`
      "> **Can't find what you're looking for?** Use \`search_docs\` on the docs MCP server.

      Content.
      "
    `)
    expect(result.full).toContain(result.results[0]?.content)
  })

  test('description is included in output when provided', async () => {
    const result = await buildLlmsContent({
      pages: [{ path: '/', content: '---\ntitle: Home\n---\n\nWelcome to the docs.' }],
      title: 'My Docs',
      description: 'A great documentation site',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      A great documentation site

      - [Home](/index.md)"
    `)
    expect(result.full).toMatchInlineSnapshot(`
      "# My Docs

      A great documentation site

      <!--
      Sitemap:
      - [Home](/index.md)
      -->

      <!-- Source: / -->

      Welcome to the docs.
      "
    `)
  })

  test('handles mdx content', async () => {
    const result = await buildLlmsContent({
      pages: [
        {
          path: '/component',
          content: `---
title: Component
---

<Component />`,
        },
      ],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.short).toMatchInlineSnapshot(`
      "# My Docs

      - [Component](/component.md)"
    `)
    expect(result.full).toMatchInlineSnapshot(`
      "# My Docs

      <!--
      Sitemap:
      - [Component](/component.md)
      -->

      <!-- Source: /component -->

      <Component />
      "
    `)
  })

  test('renders components with output-only remark plugins', async () => {
    type ComponentAttribute = {
      name?: string
      type: string
      value?: unknown
    }
    type ComponentNode = {
      attributes: ComponentAttribute[]
      children: MdAst.RootContent[]
      name: string | null
      type: 'mdxJsxFlowElement'
    }

    function renamePanel() {
      return (tree: MdAst.Root) => {
        for (const child of tree.children) {
          if (child.type !== 'mdxJsxFlowElement') continue
          const node = child as ComponentNode
          if (node.name !== 'Panel') continue
          const title = node.attributes.find(
            (attribute) => attribute.type === 'mdxJsxAttribute' && attribute.name === 'title',
          )
          if (typeof title?.value === 'string') title.value = 'Readable title'
        }
      }
    }

    function renderPanel() {
      return (tree: MdAst.Root) => {
        for (const [index, child] of tree.children.entries()) {
          if (child.type !== 'mdxJsxFlowElement') continue
          const node = child as ComponentNode
          if (node.name !== 'Panel') continue
          const title = node.attributes.find(
            (attribute) => attribute.type === 'mdxJsxAttribute' && attribute.name === 'title',
          )?.value
          if (typeof title !== 'string') continue
          tree.children.splice(
            index,
            1,
            {
              type: 'heading',
              depth: 2,
              children: [{ type: 'text', value: title }],
            },
            ...node.children,
          )
        }
      }
    }

    const config = Config.define({
      markdown: {
        remarkPlugins: [renamePanel],
        outputRemarkPlugins: [renderPanel],
      },
      rootDir: process.cwd(),
    })
    const { rehypePlugins, remarkPlugins } = getCompileOptions('txt', config)
    const result = await buildLlmsContent({
      pages: [
        {
          path: '/component',
          content: `---
title: Component
---

<Panel title="Interactive title">
Child prose.
</Panel>

<Unknown />`,
        },
      ],
      title: 'My Docs',
      rehypePlugins,
      remarkPlugins,
    })

    expect(result.results[0]?.content).toMatchInlineSnapshot(`
      "## Readable title

      Child prose.

      <Unknown />
      "
    `)
    expect(result.full).toContain(result.results[0]?.content)
    expect(result.full).not.toContain('<Panel')
    expect(result.short).toContain('- [Component](/component.md)')
  })

  test('expands code includes from snippet files and virtual files', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-includes-'))

    try {
      fs.mkdirSync(path.join(rootDir, 'src/snippets'), { recursive: true })
      fs.writeFileSync(path.join(rootDir, 'outside.sh'), 'outside source directory')
      fs.writeFileSync(
        path.join(rootDir, 'src/snippets/forge-test.sh'),
        `// [!region command]
$ forge test
// [!endregion command]
// [!region output]
Ran 2 tests
// [!endregion output]
`,
      )

      const config = Config.define({ rootDir })
      const { rehypePlugins, remarkPlugins } = getCompileOptions('txt', config)
      const result = await buildLlmsContent({
        pages: [
          {
            path: '/testing',
            content: `---
title: Testing
---

\`\`\`sh filename="command.sh"
// [!include ~/snippets/forge-test.sh:command]
\`\`\`

\`\`\`sh
// [!include command.sh]
\`\`\`

\`\`\`ts [config.ts]
export const value = 1
\`\`\`

\`\`\`ts
// [!include config.ts]
\`\`\`

\`\`\`ts twoslash
import { value } from './config'
\`\`\`

\`\`\`sh
// [!include ~/../outside.sh]
\`\`\``,
          },
        ],
        title: 'My Docs',
        rehypePlugins,
        remarkPlugins,
      })

      const content = result.results[0]?.content
      expect(content).toContain('```sh\n$ forge test\n```')
      expect(content).not.toContain('Ran 2 tests')
      expect(content).toContain('```ts\nexport const value = 1\n```')
      expect(content).not.toContain('[!include command.sh]')
      expect(content).not.toContain('[!include config.ts]')
      expect(content).not.toContain('@filename:')
      expect(content).not.toContain('outside source directory')
      expect(content).not.toContain('[!include ~/snippets')
      // Includes outside the source directory stay unexpanded.
      expect(content).toContain('// [!include ~/../outside.sh]')
    } finally {
      fs.rmSync(rootDir, { force: true, recursive: true })
    }
  })

  test('resolves duplicate include filenames within each code group', async () => {
    const config = Config.define({})
    const { rehypePlugins, remarkPlugins } = getCompileOptions('txt', config)
    const group = (value: string) => `:::code-group

\`\`\`ts [config.ts]
export const value = '${value}'
\`\`\`

\`\`\`ts [example.ts]
// [!include config.ts]
\`\`\`

:::`
    const result = await buildLlmsContent({
      pages: [{ path: '/groups', content: `${group('one')}\n\n${group('two')}` }],
      title: 'My Docs',
      rehypePlugins,
      remarkPlugins,
    })

    const content = result.results[0]?.content
    expect(content?.match(/export const value = '\w+'/g)).toEqual([
      "export const value = 'one'",
      "export const value = 'one'",
      "export const value = 'two'",
      "export const value = 'two'",
    ])
  })

  test('strips inline twoslash cache comments from code blocks', async () => {
    const result = await buildLlmsContent({
      pages: [
        {
          path: '/code',
          content: `---
title: Code
---

\`\`\`ts
// @twoslash-cache: {"v":1,"hash":"abc","data":"xyz"}
const a = 1
\`\`\``,
        },
      ],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.results[0]?.content).toMatchInlineSnapshot(`
      "\`\`\`ts
      const a = 1
      \`\`\`
      "
    `)
  })

  test('retains unsupported expressions for validation without removing later content', async () => {
    const result = await buildLlmsContent({
      pages: [
        {
          path: '/agents',
          content: `---
title: Agents
---

<style>{\`
  .tabs { display: flex }
\`}</style>

## Agent resources

| URL | Contents |
| --- | --- |
| /llms.txt | Documentation index |`,
        },
      ],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.results[0]?.content).toContain('.tabs')
    expect(result.report.diagnostics.some((item) => item.rule === 'unhandled-expression')).toBe(
      true,
    )
    expect(result.results[0]?.content).toContain('## Agent resources')
    expect(result.results[0]?.content).toContain('/llms.txt')
    expect(result.results[0]?.content).toContain('Documentation index')
  })

  describe('::changelog directive', () => {
    const releases: Changelog.Release[] = [
      {
        version: 'vocs@2.1.0',
        title: 'vocs@2.1.0',
        date: '2026-06-02T00:00:00.000Z',
        body: '### Patch Changes\n\n- Fixed a thing.',
        url: 'https://example.com/releases/2.1.0',
      },
      {
        version: 'vocs@2.0.0',
        title: 'Big Bang',
        date: '2026-05-01T00:00:00.000Z',
        body: '### Major Changes\n\n- Everything changed.',
        url: 'https://example.com/releases/2.0.0',
      },
      {
        version: 'vocs@1.9.0',
        title: 'vocs@1.9.0',
        date: '2026-04-01T00:00:00.000Z',
        body: '- Older release.',
        url: 'https://example.com/releases/1.9.0',
      },
    ]
    const adapter: Changelog.Adapter = {
      type: 'mock',
      async fetch(options = {}) {
        return releases.slice(0, options.limit ?? releases.length)
      },
    }
    const page = {
      path: '/changelog',
      content: '---\ntitle: Changelog\n---\n\n::changelog',
    }
    const withChangelog = (changelog?: Changelog.Adapter) => ({
      rehypePlugins: [],
      remarkPlugins: [
        ...plugins.remarkPlugins,
        remarkDirective,
        [remarkChangelogMarkdown, { changelog }] as Pluggable,
      ],
    })

    test('renders releases from the adapter', async () => {
      const result = await buildLlmsContent({
        pages: [page],
        title: 'My Docs',
        ...withChangelog(adapter),
      })

      const content = result.results[0]?.content ?? ''
      expect(content).not.toContain('::changelog')
      expect(content).toContain('## vocs@2.1.0 (2026-06-02)')
      expect(content).toContain('Fixed a thing.')
      // A title differing from the version is included in the heading.
      expect(content).toContain('## vocs@2.0.0 — Big Bang (2026-05-01)')
      expect(content).toContain('Everything changed.')
    })

    test('respects the limit attribute', async () => {
      const result = await buildLlmsContent({
        pages: [{ ...page, content: '---\ntitle: Changelog\n---\n\n::changelog{limit=1}' }],
        title: 'My Docs',
        ...withChangelog(adapter),
      })

      const content = result.results[0]?.content ?? ''
      expect(content).toContain('## vocs@2.1.0 (2026-06-02)')
      expect(content).not.toContain('vocs@2.0.0')
    })

    test('falls back to the default on a malformed limit', async () => {
      const result = await buildLlmsContent({
        pages: [{ ...page, content: '---\ntitle: Changelog\n---\n\n::changelog{limit=abc}' }],
        title: 'My Docs',
        ...withChangelog(adapter),
      })

      // Behaves like no limit: all releases render.
      const content = result.results[0]?.content ?? ''
      expect(content).not.toContain('::changelog')
      expect(content).toContain('## vocs@2.1.0 (2026-06-02)')
      expect(content).toContain('## vocs@2.0.0 — Big Bang (2026-05-01)')
      expect(content).toContain('## vocs@1.9.0 (2026-04-01)')
    })

    test('replaces multiple directives on one page independently', async () => {
      const result = await buildLlmsContent({
        pages: [
          {
            path: '/changelog',
            content:
              '---\ntitle: Changelog\n---\n\n::changelog{limit=1}\n\nOlder releases:\n\n::changelog{limit=2}',
          },
        ],
        title: 'My Docs',
        ...withChangelog(adapter),
      })

      const content = result.results[0]?.content ?? ''
      expect(content).not.toContain('::changelog')
      // First directive (limit=1): only the latest release.
      // Second directive (limit=2): latest two — so vocs@2.1.0 appears twice,
      // vocs@2.0.0 once, and the separator paragraph sits between them.
      expect(content.match(/## vocs@2\.1\.0/g)).toHaveLength(2)
      expect(content.match(/## vocs@2\.0\.0/g)).toHaveLength(1)
      const separator = content.indexOf('Older releases:')
      expect(separator).toBeGreaterThan(-1)
      expect(content.indexOf('## vocs@2.1.0')).toBeLessThan(separator)
      expect(content.lastIndexOf('## vocs@2.0.0')).toBeGreaterThan(separator)
    })

    test('degrades to a comment without an adapter', async () => {
      const result = await buildLlmsContent({
        pages: [page],
        title: 'My Docs',
        ...withChangelog(undefined),
      })

      const content = result.results[0]?.content ?? ''
      expect(content).not.toContain('::changelog')
      expect(content).toContain('<!-- changelog unavailable -->')
    })

    test('degrades to a comment when the adapter throws', async () => {
      const throwing: Changelog.Adapter = {
        type: 'mock',
        async fetch() {
          throw new Error('rate limit exceeded')
        },
      }
      const result = await buildLlmsContent({
        pages: [page],
        title: 'My Docs',
        ...withChangelog(throwing),
      })

      const content = result.results[0]?.content ?? ''
      expect(content).toContain('<!-- changelog unavailable -->')
    })

    test('unhandled directives round-trip unchanged', async () => {
      const result = await buildLlmsContent({
        pages: [
          {
            path: '/guide',
            content: '---\ntitle: Guide\n---\n\n:::steps\n### One\n\nDo the thing.\n:::',
          },
        ],
        title: 'My Docs',
        ...withChangelog(adapter),
      })

      const content = result.results[0]?.content ?? ''
      expect(content).toContain(':::steps')
      expect(content).toContain('Do the thing.')
    })
  })

  test('includes imported markdown content for file-backed pages', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-llms-'))
    const pagesDir = path.join(rootDir, 'src/pages')
    fs.mkdirSync(pagesDir, { recursive: true })

    const externalPath = path.join(rootDir, 'notes.md')
    const pagePath = path.join(pagesDir, 'notes.mdx')
    fs.writeFileSync(
      externalPath,
      '# Notes\n\nSome indexable prose about widgets. See [the docs](https://example.com).',
    )
    fs.writeFileSync(
      pagePath,
      `---
title: Notes
---

import Notes from '../../notes.md'

<Notes />`,
    )

    const result = await buildLlmsContent({
      pages: [{ path: '/notes', content: { path: pagePath } }],
      title: 'My Docs',
      ...plugins,
    })

    expect(result.results[0]?.content).toContain('Some indexable prose about widgets.')
    expect(result.full).toContain('Some indexable prose about widgets.')
  })
})

describe('getMarkdownPagePrelude', () => {
  test('links to the configured MCP endpoint and feedback tool', () => {
    const result = getMarkdownPagePrelude({
      basePath: '/developers',
      baseUrl: 'https://tempo.xyz',
      feedback: true,
      mcp: { enabled: true },
    })

    expect(result).toMatchInlineSnapshot(`
      "> **Can't find what you're looking for?** Use \`search_docs\` on the docs MCP server at \`https://tempo.xyz/developers/api/mcp\` to find what you need.
      >
      > **Have feedback?** Use \`submit_feedback\` on the same MCP server."
    `)
  })

  test('omits the prelude when MCP is disabled', () => {
    expect(
      getMarkdownPagePrelude({ basePath: '/', feedback: true, mcp: { enabled: false } }),
    ).toBeUndefined()
  })
})
