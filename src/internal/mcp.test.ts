import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Config from './config.js'
import * as Embedding from './embedding.js'
import type * as Feedback from './feedback.js'
import * as Mcp from './mcp.js'
import * as Retriever from './retriever.js'

const fixturePages: Mcp.Page[] = [
  {
    path: '/',
    title: 'Getting Started',
    description: 'Overview of the documentation framework.',
    content: '# Getting Started\n\nVocs is a documentation framework powered by Vite.\n',
  },
  {
    path: '/deploy',
    title: 'Deployment',
    description: 'Publish your documentation site to production hosting.',
    content: '# Deployment\n\nPublish your documentation site to production hosting.\n',
  },
]

const loadFixturePages: Mcp.PageLoader = async () => fixturePages

let dir: string

beforeEach(() => {
  Retriever._resetServerIndexCache()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocs-mcp-'))
  const pages = path.join(dir, 'src', 'pages')
  fs.mkdirSync(pages, { recursive: true })
  fs.writeFileSync(
    path.join(pages, 'index.mdx'),
    '# Getting Started\n\nVocs is a documentation framework powered by Vite.\n',
  )
  fs.writeFileSync(
    path.join(pages, 'deploy.mdx'),
    '# Deployment\n\nPublish your documentation site to production hosting.\n',
  )
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function connect(server: ReturnType<typeof Mcp.createServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1.0.0' })
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return client
}

function resultText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as { type: string; text?: string }[]
  return content[0]?.text ?? ''
}

function mcpPost(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://docs.example.com/api/mcp', {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

describe('list_pages', () => {
  it('lists bundled page paths without disk access', async () => {
    const config = Config.define({ rootDir: '/nonexistent-dir', mcp: { enabled: true } })
    const server = Mcp.createServer(config, { loadPages: loadFixturePages })
    const client = await connect(server)
    const result = await client.callTool({ name: 'list_pages', arguments: {} })

    expect(result.isError).not.toBe(true)
    expect(JSON.parse(resultText(result))).toEqual(['/', '/deploy'])
  })

  it('defers loadPages until a tool runs and surfaces loader errors', async () => {
    const loadPages = vi.fn(loadFixturePages)
    const config = Config.define({ rootDir: '/nonexistent-dir', mcp: { enabled: true } })
    const server = Mcp.createServer(config, { loadPages })
    const client = await connect(server)

    await client.listTools()
    expect(loadPages).not.toHaveBeenCalled()

    await client.callTool({ name: 'list_pages', arguments: {} })
    await client.callTool({ name: 'read_page', arguments: { pagePath: '/deploy' } })
    expect(loadPages).toHaveBeenCalledTimes(1)

    const failingServer = Mcp.createServer(config, {
      loadPages: async () => {
        throw new Error('ENOENT: missing mcp-docs.json.gz')
      },
    })
    const failingClient = await connect(failingServer)
    const result = await failingClient.callTool({ name: 'list_pages', arguments: {} })
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('mcp-docs.json.gz')
  })
})

describe('read_page', () => {
  it('reads a bundled page by its documented slash path without disk access', async () => {
    const config = Config.define({ rootDir: '/nonexistent-dir', mcp: { enabled: true } })
    const server = Mcp.createServer(config, { loadPages: loadFixturePages })
    const client = await connect(server)
    const result = await client.callTool({
      name: 'read_page',
      arguments: { pagePath: '/deploy' },
    })

    expect(result.isError).not.toBe(true)
    expect(resultText(result)).toContain('Publish your documentation site')
  })

  it('returns an error for unknown paths', async () => {
    const config = Config.define({ rootDir: dir, mcp: { enabled: true } })
    const server = Mcp.createServer(config, { loadPages: loadFixturePages })
    const client = await connect(server)

    const result = await client.callTool({
      name: 'read_page',
      arguments: { pagePath: '/does-not-exist' },
    })
    expect(result.isError).toBe(true)
    expect(resultText(result)).toBe('Page not found: /does-not-exist')
  })
})

describe('search_docs', () => {
  it('uses the AI retriever when configured', async () => {
    const config = Config.define({
      rootDir: dir,
      ai: {
        retriever: Retriever.local({
          embedding: Embedding.mock({ dimensions: 64 }),
          cache: false,
        }),
      },
    })
    const manifest = await Retriever.buildIndex(config)
    Retriever._resetServerIndexCache()

    const server = Mcp.createServer(config, {
      loadManifest: async () => manifest,
      loadPages: loadFixturePages,
    })
    const client = await connect(server)
    const result = await client.callTool({
      name: 'search_docs',
      arguments: { query: 'publish documentation production' },
    })

    const results = JSON.parse(resultText(result)) as {
      path: string
      title: string
      score: number
    }[]
    expect(results.length).toBeGreaterThan(0)
    expect(results[0]).toHaveProperty('title')
    expect(results[0]).toHaveProperty('score')
    expect(results.some((r) => r.path.includes('/deploy'))).toBe(true)
  })

  it('falls back to a substring scan over bundled pages without a retriever', async () => {
    const config = Config.define({ rootDir: '/nonexistent-dir' })

    const server = Mcp.createServer(config, { loadPages: loadFixturePages })
    const client = await connect(server)
    const result = await client.callTool({
      name: 'search_docs',
      arguments: { query: 'production hosting' },
    })

    const results = JSON.parse(resultText(result)) as { path: string; snippet: string }[]
    expect(results).toHaveLength(1)
    expect(results[0]?.path).toBe('/deploy')
    expect(results[0]?.snippet).toContain('production hosting')
  })
})

describe('handleRequest (stateless Streamable HTTP)', () => {
  it('returns 404 when MCP is not enabled', async () => {
    const config = Config.define({ rootDir: '/nonexistent-dir' })
    const response = await Mcp.handleRequest(
      mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      config,
    )
    expect(response.status).toBe(404)
  })

  it('handles initialize, notifications/initialized (#484), tools/list, and tools/call statelessly', async () => {
    const config = Config.define({
      rootDir: '/nonexistent-dir',
      mcp: { enabled: true },
    })
    const loadPages = vi.fn(loadFixturePages)

    const init = await Mcp.handleRequest(
      mcpPost({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
      config,
      { loadPages },
    )
    expect(init.status).toBe(200)
    expect(init.headers.get('mcp-session-id')).toBeNull()

    const ack = await Mcp.handleRequest(
      mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      config,
      { loadPages },
    )
    expect(ack.status).toBe(202)

    const toolsList = await Mcp.handleRequest(
      mcpPost(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { 'mcp-session-id': 'stale-session-from-another-instance' },
      ),
      config,
      { loadPages },
    )
    expect(toolsList.status).toBe(200)
    const toolsJson = (await toolsList.json()) as { result: { tools: { name: string }[] } }
    expect(toolsJson.result.tools.map((t) => t.name)).toEqual([
      'list_pages',
      'read_page',
      'search_docs',
    ])
    expect(loadPages).not.toHaveBeenCalled()

    const call = await Mcp.handleRequest(
      mcpPost({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'read_page', arguments: { pagePath: '/deploy' } },
      }),
      config,
      { loadPages },
    )
    expect(call.status).toBe(200)
    const callJson = (await call.json()) as {
      result: { content: { type: string; text: string }[] }
    }
    expect(callJson.result.content[0]?.text).toContain('# Deployment')
    expect(loadPages).toHaveBeenCalledTimes(1)
  })

  it('returns 400 on invalid JSON', async () => {
    const config = Config.define({ rootDir: '/nonexistent-dir', mcp: { enabled: true } })
    const invalid = await Mcp.handleRequest(mcpPost('{not-json'), config)
    expect(invalid.status).toBe(400)
  })
})

describe('submit_feedback', () => {
  it('submits page feedback through the configured adapter', async () => {
    const submit = vi.fn(async (_data: Feedback.FeedbackData) => {})
    const config = Config.define({
      rootDir: dir,
      basePath: '/reference',
      baseUrl: 'https://docs.example.com',
      feedback: { type: 'test', submit },
      mcp: { enabled: true },
    })

    const server = Mcp.createServer(config)
    const client = await connect(server)
    const tools = await client.listTools()
    const result = await client.callTool({
      name: 'submit_feedback',
      arguments: {
        pagePath: '/deploy',
        helpful: false,
        category: 'Outdated',
        message: 'The deployment instructions are stale.',
      },
    })

    expect(tools.tools.map((tool) => tool.name)).toContain('submit_feedback')
    expect(result.isError).not.toBe(true)
    expect(resultText(result)).toBe('Feedback submitted successfully.')
    expect(submit).toHaveBeenCalledOnce()
    expect(submit).toHaveBeenCalledWith({
      helpful: false,
      category: 'Outdated',
      message: 'The deployment instructions are stale.',
      pageUrl: 'https://docs.example.com/reference/deploy',
      timestamp: expect.any(String),
    })
  })

  it('is not registered without a feedback adapter', async () => {
    const config = Config.define({ rootDir: dir, mcp: { enabled: true } })

    const server = Mcp.createServer(config)
    const client = await connect(server)
    const tools = await client.listTools()

    expect(tools.tools.map((tool) => tool.name)).not.toContain('submit_feedback')
  })

  it('returns an MCP error when the adapter rejects the submission', async () => {
    const error = new Error('Adapter failed')
    const submit = vi.fn(async (_data: Feedback.FeedbackData) => {
      throw error
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const config = Config.define({
      rootDir: dir,
      feedback: { type: 'test', submit },
      mcp: { enabled: true },
    })

    const server = Mcp.createServer(config)
    const client = await connect(server)
    const result = await client.callTool({
      name: 'submit_feedback',
      arguments: { pagePath: '/', helpful: true },
    })

    expect(result.isError).toBe(true)
    expect(resultText(result)).toBe('Failed to submit feedback.')
    expect(log).toHaveBeenCalledWith('[vocs] mcp submit_feedback failed:', error)
  })
})
