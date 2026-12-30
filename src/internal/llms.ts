import fs from 'node:fs/promises'
import * as path from 'node:path'
import type { Root } from 'mdast'
import remarkMdx from 'remark-mdx'
import remarkParse from 'remark-parse'
import remarkStringify from 'remark-stringify'
import type { PluggableList } from 'unified'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'
import type * as Config from './config.js'
import * as LlmsFormat from './llms-format.js'
import * as MarkdownComponents from './markdown-components.js'
import * as MarkdownImports from './markdown-imports.js'
import * as MarkdownOutput from './markdown-output.js'
import * as OpenApiMarkdown from './openapi/markdown.js'
import type * as Sidebar from './sidebar.js'

/**
 * Compile one content inventory into page Markdown and both LLM exports.
 * Returns diagnostics without enforcing them; Vite and CLI callers apply the selected mode.
 * Renderer and parse failures reject because they cannot produce a trustworthy artifact.
 */
export async function buildLlmsContent(options: buildLlmsContent.Options) {
  const {
    componentOptions,
    title,
    description,
    pagePrelude,
    rehypePlugins,
    remarkPlugins,
    sidebar,
  } = options

  // Dedupe by path (first occurrence wins), so consumer-authored source pages
  // take precedence over generated pages (e.g. OpenAPI) mounted at the same path.
  const diagnostics: MarkdownOutput.Diagnostic[] = []
  const seen = new Set<string>()
  const pages = options.pages.filter((page) => {
    const key = normalizePath(page.path)
    if (seen.has(key)) {
      // Generated OpenAPI pages intentionally overlay authored pages at their mount.
      if (
        !options.pages.some((candidate) => normalizePath(candidate.path) === key && candidate.title)
      )
        diagnostics.push({
          rule: 'duplicate-page',
          file: page.path,
          message: 'Multiple source pages publish the same Markdown route.',
        })
      return false
    }
    seen.add(key)
    return true
  })

  const results = await Promise.all(
    pages.map(async (page) => {
      // Pre-rendered pages (e.g. generated OpenAPI references) carry their own
      // title and final Markdown, so they bypass the MDX reprocessing and the
      // frontmatter-title requirement and are used verbatim.
      if (page.title) {
        const content =
          typeof page.content === 'string'
            ? page.content
            : await fs.readFile(page.content.path, 'utf-8')
        return {
          content,
          file: undefined,
          title: page.title,
          description: page.description,
          path: page.path,
        }
      }

      const rawContent =
        typeof page.content === 'string'
          ? page.content
          : await fs.readFile(page.content.path, 'utf-8')
      const content =
        typeof page.content === 'string'
          ? rawContent
          : await MarkdownImports.inlineMarkdownImportsAsync(
              rawContent,
              page.content.path,
              (source, filePath) =>
                MarkdownComponents.inlineMarkdownComponents(source, filePath, {
                  ...componentOptions,
                  pageUrl: page.path,
                }),
            )
      const file = await unified()
        .use(remarkParse)
        .use(remarkMdx)
        .use(remarkStringify)
        .use(remarkPlugins)
        .use(rehypePlugins)
        .use(() => (tree: Root) => {
          // Aggregated pages lose their original URL context. Resolve links once so
          // the standalone and full exports can retain exactly the same body.
          visit(tree, (node) => {
            if (node.type !== 'link' && node.type !== 'image' && node.type !== 'definition') return
            if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(node.url)) return
            if (!node.url.startsWith('/')) {
              // Index source files resolve sibling links within their directory, while
              // fragment-only links still target the canonical page route.
              const isIndex =
                typeof page.content !== 'string' &&
                /(?:^|[/\\])index\.mdx?$/.test(page.content.path)
              const base =
                isIndex && !node.url.startsWith('#') && !node.url.startsWith('?')
                  ? `${page.path.replace(/\/$/, '')}/`
                  : page.path
              const url = new URL(node.url, `https://vocs.invalid${base}`)
              node.url = `${url.pathname}${url.search}${url.hash}`
            }
            // A link to another page points at that page's Markdown, so a reader of the
            // export can follow it without parsing HTML.
            if (node.type !== 'image') node.url = toMarkdownUrl(node.url, seen)
          })
        })
        .process(content)

      const { title, description } = (file?.data?.['frontmatter'] ?? {}) as Config.Frontmatter
      if (!title)
        diagnostics.push({
          rule: 'missing-title',
          file: page.path,
          message: 'Provide a page title; the route is used as a fallback.',
        })

      return {
        content: String(file),
        file,
        title: title || page.path,
        description,
        path: page.path,
      }
    }),
  ).then((data) => sortResults(data, sidebar))

  let short = LlmsFormat.index({ title, description, pages: results })

  let pageResults = pagePrelude
    ? results.map((result) => ({
        ...result,
        content: `${pagePrelude}\n\n${result.content}`,
      }))
    : results

  if (options.transform) {
    const transformed = await options.transform({
      index: short,
      pages: Object.fromEntries(pageResults.map((page) => [page.path, page.content])),
    })
    // Hooks may change text, not silently drop/add/rename routes. Keep routing,
    // metadata, ordering, and the full-export inventory owned by the framework.
    if (
      !transformed ||
      typeof transformed.index !== 'string' ||
      !transformed.pages ||
      typeof transformed.pages !== 'object' ||
      Array.isArray(transformed.pages) ||
      Object.keys(transformed.pages).length !== pageResults.length ||
      pageResults.some(
        (page) =>
          !Object.hasOwn(transformed.pages, page.path) ||
          typeof transformed.pages[page.path] !== 'string',
      )
    )
      throw new TypeError(
        'markdown.output.transform must return an index and the same page routes with string content.',
      )
    short = transformed.index
    pageResults = pageResults.map((page) => ({
      ...page,
      content: transformed.pages[page.path] as string,
    }))
  }

  // Public Markdown assets (for example SKILL.md) are valid link targets but
  // remain outside the generated page inventory and full-text export.
  const linkTargets = new Set(seen)
  if (options.publicDir) {
    const publicDir = options.publicDir
    const files = await fs.readdir(publicDir, { recursive: true }).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const file of files) {
      if (!file.endsWith('.md') || !(await fs.stat(path.join(publicDir, file))).isFile()) continue
      linkTargets.add(
        `/${file.split(path.sep).join('/')}`.replace(/\.md$/, '').replace(/\/index$/, '') || '/',
      )
    }
  }
  // Validate aggregate framing too: site metadata and index transforms may contain MDX.
  diagnostics.push(...MarkdownOutput.inspect(short, '/llms.txt', linkTargets))
  for (const page of pageResults)
    diagnostics.push(...MarkdownOutput.inspect(page.content, page.path, linkTargets))
  diagnostics.sort(
    (a, b) =>
      a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.rule.localeCompare(b.rule),
  )
  const report = {
    ...MarkdownOutput.resolveValidation({ config: options.validation }),
    diagnostics,
  }
  const full = LlmsFormat.full({
    title,
    description,
    // The transformed index already contains navigation. Appending the original
    // sitemap would reintroduce URLs that the transform deliberately rewrote.
    index: options.transform ? short : undefined,
    pages: pageResults,
  })
  return { full, results: pageResults, short, report }
}

export declare namespace buildLlmsContent {
  type Options = {
    publicDir?: string | false | undefined
    validation?: 'warn' | 'fail' | undefined
    transform?: MarkdownOutput.MarkdownOutputTransform | undefined
    componentOptions?: MarkdownComponents.inlineMarkdownComponents.Options | undefined
    pages: Page[]
    title: string
    description?: string | undefined
    pagePrelude?: string | undefined
    rehypePlugins: PluggableList
    remarkPlugins: PluggableList
    sidebar?: Config.Config['sidebar'] | undefined
  }

  type Page = {
    path: string
    content: string | { path: string }
    /**
     * When provided, `content` is treated as final Markdown and used verbatim
     * (the MDX reprocessing and frontmatter-title requirement are skipped). Used
     * for generated pages such as OpenAPI references.
     */
    title?: string | undefined
    description?: string | undefined
  }
}

/** Shared page guidance, included identically in individual and full Markdown exports. */
export function getMarkdownPagePrelude(config: getMarkdownPagePrelude.Options) {
  if (!config.mcp?.enabled) return undefined

  const baseUrl = config.baseUrl?.replace(/\/$/, '') ?? ''
  const basePathValue = config.basePath.replace(/^\/+|\/+$/g, '')
  const basePath = basePathValue ? `/${basePathValue}` : ''
  const mcpUrl = `${baseUrl}${basePath}/api/mcp`
  const lines = [
    `> **Can't find what you're looking for?** Use \`search_docs\` on the docs MCP server at \`${mcpUrl}\` to find what you need.`,
  ]

  if (config.feedback)
    lines.push('> **Have feedback?** Use `submit_feedback` on the same MCP server.')

  return lines.join('\n>\n')
}

export declare namespace getMarkdownPagePrelude {
  type Options = Pick<Config.Config, 'basePath' | 'baseUrl' | 'feedback' | 'mcp'>
}

/**
 * Generated Markdown pages for every configured OpenAPI section, in the
 * {@link buildLlmsContent.Page} shape (pre-rendered, so they're served verbatim).
 * Empty when no OpenAPI specs are configured.
 */
export async function getOpenApiPages(config: Config.Config): Promise<buildLlmsContent.Page[]> {
  const pages = await OpenApiMarkdown.toPages(config)
  return pages.map((page) => ({
    path: page.path,
    content: page.content,
    title: page.title,
    description: page.description,
  }))
}

function sortResults<result extends { path: string }>(
  results: result[],
  sidebar: Config.Config['sidebar'],
): result[] {
  const order = getSidebarOrder(sidebar)

  return results.sort((a, b) => {
    const orderA = order.get(normalizePath(a.path))
    const orderB = order.get(normalizePath(b.path))

    if (orderA !== undefined && orderB !== undefined) return orderA - orderB
    if (orderA !== undefined) return -1
    if (orderB !== undefined) return 1

    const depthA = a.path.split('/').filter(Boolean).length
    const depthB = b.path.split('/').filter(Boolean).length
    if (depthA !== depthB) return depthA - depthB
    return a.path.localeCompare(b.path)
  })
}

function getSidebarOrder(sidebar: Config.Config['sidebar']): Map<string, number> {
  const order = new Map<string, number>()
  let index = 0

  const push = (link: string) => {
    const normalized = normalizePath(link)
    if (isExternalLink(normalized) || order.has(normalized)) return
    order.set(normalized, index++)
  }

  const traverse = (items: readonly Sidebar.SidebarItem<true>[] | undefined) => {
    if (!items) return
    for (const item of items) {
      if (item.link) push(item.link)
      traverse(item.items)
    }
  }

  if (Array.isArray(sidebar)) {
    traverse(sidebar)
    return order
  }

  if (sidebar && typeof sidebar === 'object') {
    for (const value of Object.values(sidebar)) {
      if (Array.isArray(value)) traverse(value)
      else traverse(value.items)
    }
  }

  return order
}

/** `/guide#setup` → `/guide.md#setup` when `/guide` publishes Markdown; other URLs stay. */
function toMarkdownUrl(value: string, routes: ReadonlySet<string>): string {
  const url = new URL(value, 'https://vocs.invalid')
  if (url.pathname.endsWith('.md')) return value
  let route: string
  try {
    route = normalizePath(decodeURI(url.pathname))
  } catch {
    return value
  }
  if (!routes.has(route)) return value
  return `${route === '/' ? '/index' : route}.md${url.search}${url.hash}`
}

function normalizePath(path: string): string {
  if (path === '/') return '/'
  return path.replace(/\/$/, '')
}

function isExternalLink(link: string): boolean {
  return /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(link)
}

/** Discover authored Markdown routes, excluding private underscore-prefixed files/directories. */
export async function getPagesFromDir(pagesDir: string): Promise<buildLlmsContent.Page[]> {
  const files = await Array.fromAsync(fs.glob(`${pagesDir}/**/*.{md,mdx}`))
  return files
    .filter(
      (file) =>
        !path
          .relative(pagesDir, file)
          .split(path.sep)
          .some((part) => part.startsWith('_')),
    )
    .sort()
    .map((file) => ({
      path:
        file
          .replace(pagesDir, '')
          .replace(/\.mdx?$/, '')
          .replace(/\/$/, '')
          .replace(/(^|\/)index$/, '$1')
          .replace(/\/$/, '') || '/',
      content: { path: file },
    }))
}
