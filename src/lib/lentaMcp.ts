const LENTA_MCP = 'https://mcp.lenta.com/mcp'

type McpContent = { type: string; text?: string }

async function mcpCall(name: string, args: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(LENTA_MCP, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  if (!res.ok) {
    throw new Error(`Lenta MCP HTTP ${res.status}`)
  }
  const body = (await res.json()) as {
    result?: { content?: McpContent[]; isError?: boolean }
    error?: { message?: string }
  }
  if (body.error) {
    throw new Error(body.error.message ?? 'Lenta MCP error')
  }
  const text = body.result?.content?.find((c) => c.type === 'text')?.text
  if (!text) throw new Error('Lenta MCP empty response')
  return JSON.parse(text) as unknown
}

export type LentaSearchItem = {
  id: number
  name: string
  package?: string
  slug?: string
  url?: string
  image?: string
  brand?: string
  nutrition?: string
}

export type LentaProductDetails = LentaSearchItem & {
  ean?: string
  category?: string
  nutrition?: string
}

export async function lentaSearchProducts(
  query: string,
  address: string,
): Promise<{ storeId?: number; items: LentaSearchItem[] }> {
  const raw = (await mcpCall('storefront_products_search', {
    query,
    address,
    channel: 'lo',
    page: 1,
  })) as { ok?: boolean; data?: { storeId?: number; items?: LentaSearchItem[] } }
  return {
    storeId: raw.data?.storeId,
    items: Array.isArray(raw.data?.items) ? raw.data.items : [],
  }
}

export async function lentaProductDetails(
  id: number,
  address: string,
): Promise<LentaProductDetails | null> {
  const raw = (await mcpCall('storefront_product_details', {
    id,
    address,
    channel: 'lo',
  })) as { ok?: boolean; data?: { item?: LentaProductDetails } }
  return raw.data?.item ?? null
}
