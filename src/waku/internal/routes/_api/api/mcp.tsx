import * as Config from '../../../../../internal/config.js'
import * as Mcp from '../../../../../internal/mcp.js'
import { loadAiSearchManifest } from '../../../ai-search.js'

async function loadMcpDocs() {
  const { getMcpDocs } = await import('virtual:vocs/mcp-docs')
  return getMcpDocs()
}

/**
 * POST /api/mcp - Stateless Streamable HTTP MCP endpoint.
 */
export async function POST(request: Request) {
  const config = await Config.resolve({ server: true })
  return Mcp.handleRequest(request, config, {
    loadManifest: loadAiSearchManifest,
    loadPages: loadMcpDocs,
  })
}
