import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import MiniSearch, { type Options as MiniSearchOptions } from 'minisearch'
import { z } from 'zod'
import type { Config } from './config.js'
import type * as McpSource from './mcp-source.js'
import * as Retriever from './retriever.js'

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

export type Page = {
  path: string
  title: string
  description?: string | undefined
  content: string
}

export type PageLoader = () => Promise<readonly Page[] | undefined>

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'do',
  'does',
  'for',
  'from',
  'how',
  'i',
  'in',
  'is',
  'it',
  'my',
  'of',
  'on',
  'or',
  'should',
  'that',
  'the',
  'to',
  'use',
  'what',
  'when',
  'where',
  'which',
  'why',
  'with',
  'you',
  'your',
])

const FENCED_CODE_BLOCK_RE = /^[ \t]*(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?^[ \t]*\1[ \t]*$/gm
const NON_ASCII_RE = /[^\p{ASCII}]/u
const ASCII_SINGLE_RE = /^[a-z0-9_]$/
const ASCII_PLURAL_RE = /^[a-z]{4,}$/
const SNIPPET_MAX_LEN = 240

const wordSegmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : undefined

type IndexedPage = {
  id: string
  order: number
  pathText: string
  title: string
  description: string
  content: string
}

type TokenizeFn = NonNullable<MiniSearchOptions['tokenize']>
type ProcessTermFn = NonNullable<MiniSearchOptions['processTerm']>

type CachedIndex = {
  tokenize: TokenizeFn
  processTerm: ProcessTermFn
  miniSearch: MiniSearch<IndexedPage>
}

const indexCache = new WeakMap<readonly Page[], CachedIndex>()

function tokenizeMarkdown(text: string): string[] {
  const tokens: string[] = []
  for (const word of text.split(/[^\p{L}\p{M}\p{N}_]+/u)) {
    if (!word) continue
    if (wordSegmenter && NON_ASCII_RE.test(word)) {
      for (const segment of wordSegmenter.segment(word)) {
        if (segment.isWordLike) tokens.push(segment.segment)
      }
      continue
    }
    tokens.push(word)
    const split = word
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/\s+/)
      .filter(Boolean)
    if (split.length > 1) tokens.push(...split)
  }
  return tokens
}

function defaultProcessTerm(term: string): string | null {
  const lower = term.toLowerCase()
  if (!lower || ASCII_SINGLE_RE.test(lower) || STOP_WORDS.has(lower)) return null
  if (ASCII_PLURAL_RE.test(lower) && lower.endsWith('s') && !lower.endsWith('ss')) {
    return lower.slice(0, -1)
  }
  return lower
}

function getSearchHooks(config: Config) {
  const indexTokenize: TokenizeFn = config.search.index?.tokenize ?? tokenizeMarkdown
  const indexProcessTerm: ProcessTermFn = config.search.index?.processTerm ?? defaultProcessTerm
  const queryTokenize: TokenizeFn = config.search.query?.tokenize ?? indexTokenize
  const queryProcessTerm: ProcessTermFn = config.search.query?.processTerm ?? indexProcessTerm
  return { indexTokenize, indexProcessTerm, queryTokenize, queryProcessTerm }
}

function processedTerms(
  text: string,
  tokenize: TokenizeFn,
  processTerm: ProcessTermFn,
): Set<string> {
  const terms = new Set<string>()
  for (const raw of tokenize(text)) {
    const processed = processTerm(raw)
    if (typeof processed === 'string') {
      if (processed) terms.add(processed)
    } else if (Array.isArray(processed)) {
      for (const term of processed) {
        if (term) terms.add(term)
      }
    }
  }
  return terms
}

function extractSnippet(
  page: Page,
  queryTerms: readonly string[],
  tokenize: TokenizeFn,
  processTerm: ProcessTermFn,
): string {
  const wanted = new Set(queryTerms)
  const prose = page.content.replace(FENCED_CODE_BLOCK_RE, '')
  let firstParagraph = ''
  let bestParagraph = ''
  let bestMatches = 0

  for (const rawBlock of prose.split(/\r?\n[ \t]*\r?\n/)) {
    const trimmed = rawBlock.trim()
    if (
      !trimmed ||
      trimmed === '---' ||
      trimmed.startsWith('#') ||
      trimmed.startsWith(':::') ||
      trimmed.startsWith('|')
    )
      continue

    const paragraph = trimmed.replace(/\s+/g, ' ')
    if (!firstParagraph) firstParagraph = paragraph
    const words = processedTerms(paragraph, tokenize, processTerm)
    let matches = 0
    for (const term of wanted) {
      if (words.has(term)) matches++
    }
    if (matches > bestMatches) {
      bestMatches = matches
      bestParagraph = paragraph
      if (matches === wanted.size) break
    }
  }

  const clean = (bestParagraph || page.description || firstParagraph || page.title)
    .replace(/\s+/g, ' ')
    .trim()
  if (clean.length <= SNIPPET_MAX_LEN) return clean
  const truncated = clean
    .slice(0, SNIPPET_MAX_LEN)
    .replace(/\s+\S*$/, '')
    .trim()
  return `${truncated}\u2026`
}

function getSearchIndex(
  pages: readonly Page[],
  tokenize: TokenizeFn,
  processTerm: ProcessTermFn,
): MiniSearch<IndexedPage> {
  const cached = indexCache.get(pages)
  if (cached && cached.tokenize === tokenize && cached.processTerm === processTerm) {
    return cached.miniSearch
  }

  const miniSearch = new MiniSearch<IndexedPage>({
    fields: ['title', 'description', 'pathText', 'content'],
    storeFields: ['order'],
    tokenize,
    processTerm,
  })
  miniSearch.addAll(
    pages.map((page, order) => ({
      id: page.path,
      order,
      pathText: page.path.replaceAll('/', ' ').replaceAll('-', ' '),
      title: page.title,
      description: page.description ?? '',
      content: page.content,
    })),
  )

  indexCache.set(pages, { tokenize, processTerm, miniSearch })
  return miniSearch
}

/**
 * MCP (Model Context Protocol) server configuration and tools.
 * Allows LLMs to navigate documentation and source code.
 */

export type McpConfig = {
  /**
   * Enable MCP server endpoint at `/api/mcp`.
   * @default false
   */
  enabled?: boolean | undefined
  /**
   * Source code adapters for navigating codebases.
   * Use `McpSource.github()` to fetch from GitHub.
   *
   * @example
   * ```ts
   * import { McpSource } from 'vocs'
   *
   * export default defineConfig({
   *   mcp: {
   *     enabled: true,
   *     sources: [
   *       McpSource.github({ name: 'viem', repo: 'wevm/viem' }),
   *       McpSource.github({ name: 'wagmi', repo: 'wevm/wagmi' }),
   *     ],
   *   },
   * })
   * ```
   */
  sources?: readonly McpSource.Adapter[] | undefined
}

/**
 * Handle a `POST /api/mcp` request using stateless Streamable HTTP.
 */
export async function handleRequest(
  request: Request,
  config: Config,
  options: createServer.Options = {},
): Promise<Response> {
  if (!config.mcp?.enabled) {
    return Response.json({ error: 'MCP not enabled' }, { status: 404 })
  }

  // Omit `sessionIdGenerator` for stateless mode across serverless instances.
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  })
  const server = createServer(config, options)
  await server.connect(transport)
  try {
    return await transport.handleRequest(request)
  } finally {
    await transport.close()
    await server.close()
  }
}

/**
 * Create an MCP server instance with all documentation tools registered.
 */
export function createServer(config: Config, options: createServer.Options = {}): McpServer {
  const server = new McpServer(
    {
      name: 'vocs',
      ...(config.title ? { title: config.title } : {}),
      version: '1.0.0',
    },
    { capabilities: { logging: {} } },
  )

  let loadedPages: Promise<readonly Page[] | undefined> | undefined
  const resolvePages = async () => {
    loadedPages ??= options.loadPages?.()
    return (await loadedPages) ?? []
  }

  server.registerTool(
    'list_pages',
    {
      description: 'List all documentation pages with their titles and paths.',
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () => {
      const pages = await resolvePages()
      const results = pages.map((page) => ({
        path: page.path,
        title: page.title,
        ...(page.description ? { description: page.description } : {}),
        ...(config.baseUrl ? { url: resolvePageUrl(config, page.path) } : {}),
      }))

      return {
        content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
      }
    },
  )

  server.registerTool(
    'read_page',
    {
      description: 'Read the content of a documentation page by its path.',
      inputSchema: {
        pagePath: z
          .string()
          .min(1)
          .describe('The page path (e.g., "/getting-started" or "/api/config")'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ pagePath }) => {
      const normalized = normalizePagePath(config, pagePath)
      if (normalized) {
        const pages = await resolvePages()
        const page = pages.find((candidate) => candidate.path === normalized)
        if (page) return { content: [{ type: 'text', text: page.content }] }
      }

      return {
        content: [{ type: 'text', text: `Page not found: ${pagePath}` }],
        isError: true,
      }
    },
  )

  server.registerTool(
    'search_docs',
    {
      description:
        'Search documentation for a query string. Uses AI (semantic) search when configured, with keyword search fallback.',
      inputSchema: {
        query: z.string().max(512).describe('The search query'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('Maximum number of results to return (default: 10)'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ query, limit = 10 }) => {
      // AI (semantic) search when a retriever is configured. Falls back to keyword
      // search below when disabled, empty, or failing.
      const semantic = await Retriever.retrieve(config, {
        query,
        limit,
        loadManifest: options.loadManifest,
      }).catch((error) => {
        console.warn('[vocs] mcp search_docs: AI search failed, falling back:', error)
        return [] as Retriever.Result[]
      })
      if (semantic.length > 0) {
        const results = semantic.map((result) => ({
          path: result.href,
          title: result.title,
          snippet: result.snippet,
          score: result.score,
          ...(config.baseUrl ? { url: resolvePageUrl(config, result.href) } : {}),
        }))
        return {
          content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
        }
      }

      const trimmed = query.trim()
      if (!trimmed) {
        return { content: [{ type: 'text', text: '[]' }] }
      }

      const pages = await resolvePages()
      const { indexTokenize, indexProcessTerm, queryTokenize, queryProcessTerm } =
        getSearchHooks(config)
      const miniSearch = getSearchIndex(pages, indexTokenize, indexProcessTerm)
      const total = pages.length || 1
      const hits = miniSearch.search(trimmed, {
        boost: { title: 10, description: 2, pathText: 2, content: 1 },
        prefix: true,
        fuzzy: 0.2,
        tokenize: queryTokenize,
        processTerm: queryProcessTerm,
        boostDocument: (_id, _term, storedFields) =>
          1.3 - 0.3 * (Number(storedFields?.['order'] ?? 0) / total),
      })

      const results: { path: string; title: string; snippet: string; url?: string }[] = []
      for (const hit of hits.slice(0, limit)) {
        const page = pages[Number(hit['order'])]
        if (!page) continue
        const snippetTerms = hit.queryTerms.every((term) => hit.terms.includes(term))
          ? hit.queryTerms
          : hit.terms
        results.push({
          path: page.path,
          title: page.title,
          snippet: extractSnippet(page, snippetTerms, indexTokenize, indexProcessTerm),
          ...(config.baseUrl ? { url: resolvePageUrl(config, page.path) } : {}),
        })
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
      }
    },
  )

  if (config._feedback) {
    const feedback = config._feedback
    server.registerTool(
      'submit_feedback',
      {
        title: 'Submit documentation feedback',
        description: 'Submit feedback about a documentation page to the site maintainers.',
        inputSchema: {
          pagePath: z
            .string()
            .min(1)
            .describe('The documentation page path returned by list_pages or search_docs'),
          helpful: z.boolean().describe('Whether the page was helpful'),
          category: z.string().optional().describe('A short feedback category'),
          message: z.string().optional().describe('Additional feedback for the maintainers'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ pagePath, helpful, category, message }) => {
        try {
          await feedback.submit({
            helpful,
            category,
            message,
            pageUrl: resolvePageUrl(config, pagePath),
            timestamp: new Date().toISOString(),
          })
          return {
            content: [{ type: 'text', text: 'Feedback submitted successfully.' }],
          }
        } catch (error) {
          console.error('[vocs] mcp submit_feedback failed:', error)
          return {
            content: [{ type: 'text', text: 'Failed to submit feedback.' }],
            isError: true,
          }
        }
      },
    )
  }

  const sources = (config.mcp?.sources ?? []).map((s, i) => ({
    ...s,
    name: s.name ?? `source-${i}`,
  }))
  const sourceNames = sources.map((s) => s.name)

  if (sources.length > 0) {
    server.registerTool(
      'list_sources',
      {
        description: 'List available source code repositories.',
        inputSchema: {},
      },
      async () => {
        const list = sources.map((s) => ({ name: s.name, type: s.type }))
        return {
          content: [{ type: 'text', text: JSON.stringify(list, null, 2) }],
        }
      },
    )

    server.registerTool(
      'list_source_files',
      {
        description: 'List source code files in a directory.',
        inputSchema: {
          source: z.enum(sourceNames as [string, ...string[]]).describe('Source name'),
          dirPath: z.string().optional().describe('Directory path (e.g., "src" or "src/utils")'),
        },
      },
      async ({ source: sourceName, dirPath }) => {
        const src = sources.find((s) => s.name === sourceName)
        if (!src) {
          return {
            content: [{ type: 'text', text: `Source not found: ${sourceName}` }],
            isError: true,
          }
        }
        try {
          const files = await src.listFiles(dirPath || '')
          return {
            content: [{ type: 'text', text: JSON.stringify(files, null, 2) }],
          }
        } catch (error) {
          return {
            content: [{ type: 'text', text: String(error) }],
            isError: true,
          }
        }
      },
    )

    server.registerTool(
      'read_source_file',
      {
        description: 'Read a source code file.',
        inputSchema: {
          source: z.enum(sourceNames as [string, ...string[]]).describe('Source name'),
          filePath: z.string().describe('File path (e.g., "src/index.ts")'),
        },
      },
      async ({ source: sourceName, filePath }) => {
        const src = sources.find((s) => s.name === sourceName)
        if (!src) {
          return {
            content: [{ type: 'text', text: `Source not found: ${sourceName}` }],
            isError: true,
          }
        }
        try {
          const content = await src.readFile(filePath)
          return { content: [{ type: 'text', text: content }] }
        } catch (error) {
          return {
            content: [{ type: 'text', text: String(error) }],
            isError: true,
          }
        }
      },
    )

    server.registerTool(
      'get_file_tree',
      {
        description: 'Get a recursive file tree of the source code.',
        inputSchema: {
          basePath: z
            .string()
            .optional()
            .describe('Directory path (defaults to configured source path)'),
          depth: z.number().optional().describe('Maximum depth to traverse (default: 3)'),
          source: z.enum(sourceNames as [string, ...string[]]).describe('Source name'),
        },
      },
      async ({ source: sourceName, basePath, depth }) => {
        const src = sources.find((s) => s.name === sourceName)
        if (!src) {
          return {
            content: [{ type: 'text', text: `Source not found: ${sourceName}` }],
            isError: true,
          }
        }
        try {
          const result = await src.getTree({ path: basePath, depth })
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  { truncated: result.truncated, count: result.files.length, files: result.files },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return {
            content: [{ type: 'text', text: String(error) }],
            isError: true,
          }
        }
      },
    )

    const searchableSources = sources.filter((s) => s.searchCode)
    if (searchableSources.length > 0) {
      const searchableNames = searchableSources.map((s) => s.name)
      server.registerTool(
        'search_source',
        {
          description: 'Search source code for a pattern.',
          inputSchema: {
            source: z.enum(searchableNames as [string, ...string[]]).describe('Source name'),
            query: z.string().describe('The search query'),
            pathFilter: z.string().optional().describe('Optional path filter (e.g., "src/")'),
          },
        },
        async ({ source: sourceName, query, pathFilter }) => {
          const src = sources.find((s) => s.name === sourceName)
          if (!src?.searchCode) {
            return {
              content: [
                { type: 'text', text: `Source not found or search not supported: ${sourceName}` },
              ],
              isError: true,
            }
          }
          try {
            const result = await src.searchCode(query, pathFilter)
            return {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            }
          } catch (error) {
            return {
              content: [{ type: 'text', text: String(error) }],
              isError: true,
            }
          }
        },
      )
    }
  }

  return server
}

function normalizePagePath(
  config: Pick<Config, 'basePath' | 'baseUrl'>,
  rawPath: string,
): string | undefined {
  const trimmed = rawPath.trim()
  if (!trimmed) return undefined

  const base = config.baseUrl || 'https://vocs.invalid'
  let parsed: URL
  try {
    parsed = new URL(trimmed, base)
  } catch {
    return undefined
  }
  if (parsed.origin !== new URL(base).origin) return undefined

  let pathname = parsed.pathname
  const basePathValue = config.basePath.replace(/^\/+|\/+$/g, '')
  if (
    basePathValue &&
    (pathname === `/${basePathValue}` || pathname.startsWith(`/${basePathValue}/`))
  ) {
    pathname = pathname.slice(basePathValue.length + 1) || '/'
  }

  const stripped = pathname
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.mdx?$/i, '')
    .replace(/(^|\/)index$/, '')
  return stripped ? `/${stripped}` : '/'
}

function resolvePageUrl(config: Pick<Config, 'basePath' | 'baseUrl'>, pagePath: string) {
  const baseUrl = config.baseUrl?.replace(/\/$/, '') ?? ''
  const basePathValue = config.basePath.replace(/^\/+|\/+$/g, '')
  const basePath = basePathValue ? `/${basePathValue}` : ''
  const normalizedPagePath = `/${pagePath.replace(/^\/+/, '')}`
  return `${baseUrl}${basePath}${normalizedPagePath}`
}

export declare namespace createServer {
  type Options = {
    /** Source of the prebuilt AI search manifest (e.g. baked into the server bundle). */
    loadManifest?: Retriever.ManifestLoader | undefined
    /** Source of the rendered documentation pages (e.g. baked into the server bundle). */
    loadPages?: PageLoader | undefined
  }
}
