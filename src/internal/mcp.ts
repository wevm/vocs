import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import type { Config } from './config.js'
import type * as McpSource from './mcp-source.js'
import * as Retriever from './retriever.js'

export type Page = {
  path: string
  title: string
  description?: string | undefined
  content: string
}

export type PageLoader = () => Promise<readonly Page[] | undefined>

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
    },
    async () => {
      const pages = await resolvePages()
      const results = pages.map((page) => page.path)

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
        pagePath: z.string().describe('The page path (e.g., "/getting-started" or "/api/config")'),
      },
    },
    async ({ pagePath }) => {
      const normalized = `/${pagePath.replace(/^\/+|\/+$/g, '')}`
      const pages = await resolvePages()
      const page = pages.find((candidate) => candidate.path === normalized)
      if (page) return { content: [{ type: 'text', text: page.content }] }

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
        'Search documentation for a query string. Uses AI (semantic) search when configured, with keyword fallback.',
      inputSchema: {
        query: z.string().describe('The search query'),
      },
    },
    async ({ query }) => {
      // AI (semantic) search when a retriever is configured. Falls back to the
      // substring scan below when disabled, empty, or failing.
      const semantic = await Retriever.retrieve(config, {
        query,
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
        }))
        return {
          content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
        }
      }

      const lowerQuery = query.toLowerCase()
      const pages = await resolvePages()
      const results: { path: string; snippet: string }[] = []

      for (const page of pages) {
        if (page.content.toLowerCase().includes(lowerQuery)) {
          const lines = page.content.split('\n')
          const matchLine = lines.find((line) => line.toLowerCase().includes(lowerQuery))
          results.push({
            path: page.path,
            snippet: matchLine?.trim().slice(0, 200) || '',
          })
        }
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
