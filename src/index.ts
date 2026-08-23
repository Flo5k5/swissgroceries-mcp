#!/usr/bin/env node
import { z } from 'zod';
import { defineServer, defineTool, type KitServer } from '@5k5-org/mcp-kit';

import { AdapterRegistry } from './adapters/registry.js';
import { MigrosAdapter } from './adapters/migros/index.js';
import { CoopAdapter } from './adapters/coop/index.js';
import { AldiAdapter } from './adapters/aldi/index.js';
import { DennerAdapter } from './adapters/denner/index.js';
import { LidlAdapter } from './adapters/lidl/index.js';
import { FarmyAdapter } from './adapters/farmy/index.js';
import { VolgshopAdapter } from './adapters/volgshop/index.js';
import { OttosAdapter } from './adapters/ottos/index.js';
import { AligroAdapter } from './adapters/aligro/index.js';

import { findStoresHandler, findStoresSchema } from './tools/find_stores.js';
import { searchProductsHandler, searchProductsSchema } from './tools/search_products.js';
import { getProductHandler, getProductSchema } from './tools/get_product.js';
import { getPromotionsHandler, getPromotionsSchema } from './tools/get_promotions.js';
import { findStockHandler, findStockSchema } from './tools/find_stock.js';
import { planShoppingHandler, planShoppingSchema } from './tools/plan_shopping.js';
import { healthCheckHandler, healthCheckSchema } from './tools/health_check.js';
import { ToolError } from './tools/errors.js';
import { PROMPTS, getPrompt } from './prompts.js';
import { logger } from './util/log.js';

type ToolHandler = (registry: AdapterRegistry, args: unknown) => Promise<unknown>;
type ToolSchema = Parameters<typeof defineTool>[0]['input'];

export function buildRegistry(): AdapterRegistry {
  const r = new AdapterRegistry();
  r.register(new MigrosAdapter());
  r.register(new CoopAdapter());
  r.register(new AldiAdapter());
  r.register(new DennerAdapter());
  r.register(new LidlAdapter());
  r.register(new FarmyAdapter());
  r.register(new VolgshopAdapter());
  r.register(new OttosAdapter());
  r.register(new AligroAdapter());
  return r;
}

const TOOLS = [
  {
    name: 'find_stores',
    description: [
      'Find grocery stores near a location, filtered by chain and search radius.',
      'Accepts a Swiss ZIP code, GPS coordinates, or a free-text address as the search center.',
      'Returns store name, address, chain, location, and opening hours where available.',
      'Use for "find a Migros near me", "which Coop branches are in 8001?", or before checking stock.',
    ].join(' '),
    schema: findStoresSchema,
    handler: findStoresHandler,
  },
  {
    name: 'search_products',
    description: [
      'Search for products across configured Swiss grocery chains (Migros, Coop, Aldi, Denner, Lidl) by keyword.',
      'Supports optional filters for price, size range, and product tags (organic, vegan, budget, etc.).',
      'Returns results grouped by chain with normalised price, unit price, size, and promotion info.',
      'A `sources` map reports each chain\'s data freshness (fetchedAt timestamp + fromCache flag) so you can tell the user how current the prices are.',
      'Use for "find organic milk under 2 CHF", "compare pasta prices", or "search for gluten-free bread".',
    ].join(' '),
    schema: searchProductsSchema,
    handler: searchProductsHandler,
  },
  {
    name: 'get_product',
    description: [
      'Fetch full product details for a specific chain + product ID pair.',
      'Returns { product, fetchedAt, fromCache }: the product carries price, brand, size, unit price, tags, category, image URL, and active promotions, while fetchedAt + fromCache report how fresh the data is.',
      'Obtain product IDs from search_products. Useful for drilling into a search result.',
      'Use for "get details for this Migros product" or "what is the unit price of this item?".',
    ].join(' '),
    schema: getProductSchema,
    handler: getProductHandler,
  },
  {
    name: 'get_promotions',
    description: [
      'List current promotional deals across configured Swiss grocery chains.',
      'Filter by chain, keyword, store ID, or how many days until the promotion expires.',
      'Returns promotion name, discount, validity dates, and applicable stores.',
      'Use for "what is on sale this week?", "any Migros deals on cheese?", or "promotions ending today".',
    ].join(' '),
    schema: getPromotionsSchema,
    handler: getPromotionsHandler,
  },
  {
    name: 'find_stock',
    description: [
      'Check which stores of a given chain have a specific product in stock.',
      'Optionally filter by proximity to GPS coordinates or query a single store by ID.',
      'Not all chains support per-store stock queries; unsupported chains return a clear error.',
      'Use for "is this product available near Zurich HB?", "which Coop has item X in stock?".',
    ].join(' '),
    schema: findStockSchema,
    handler: findStockHandler,
  },
  {
    name: 'health_check',
    description: 'Probe each registered chain adapter with a trivial query and report status, latency, and capability flags. Use this when a chain seems missing from results or when debugging adapter problems.',
    schema: healthCheckSchema,
    handler: healthCheckHandler,
  },
  {
    name: 'plan_shopping',
    description: [
      'Plan a multi-store shopping trip near a location, picking the best products across configured Swiss grocery chains.',
      'Items can be generic ("milch", "pasta") or pinned to a specific SKU. Returns a primary plan plus alternatives.',
      'Use when the user gives a list of items and asks "where should I shop?" or "what\'s cheapest?".',
      'Strategies: single_store (one chain), split_cart (multi-chain with stop penalty), absolute_cheapest (no penalty).',
    ].join(' '),
    schema: planShoppingSchema,
    handler: planShoppingHandler,
  },
] as const;

/**
 * Build the MCP server on @flo5k5/mcp-kit: tools (typed zod, JSON wrapping,
 * ToolError → structured isError), prompts and the chains resource via the
 * kit's escape hatch, stdio + graceful shutdown handled by run().
 */
export async function createServer(registry: AdapterRegistry = buildRegistry()): Promise<KitServer> {
  const server = defineServer({
    name: 'swissgroceries-mcp',
    version: '0.9.0',
    // sg ships its own richer health_check (per-chain probes) — skip the kit's.
    healthTool: false,
    tools: TOOLS.map((t) =>
      defineTool({
        name: t.name,
        description: t.description,
        input: t.schema as ToolSchema,
        handler: async (input) => {
          try {
            return await (t.handler as ToolHandler)(registry, input);
          } catch (e) {
            if (e instanceof ToolError) {
              // Structured payload: the kit serializes error.json as the
              // isError content ({error, message, hint}) — same shape the
              // previous hand-rolled server returned.
              throw Object.assign(new Error(e.message), {
                json: { error: e.code, message: e.message, hint: e.hint },
              });
            }
            throw e;
          }
        },
      })
    ),
  });

  // Prompts: one registration per prompt, arguments validated as optional strings.
  for (const prompt of PROMPTS) {
    server.mcp.registerPrompt(
      prompt.name,
      {
        description: prompt.description,
        argsSchema: Object.fromEntries(
          prompt.arguments.map((arg) => [arg.name, z.string().optional()])
        ),
      },
      async (args: Record<string, string | undefined>) => getPrompt(prompt.name, args)
    );
  }

  server.mcp.registerResource(
    'chains',
    'swissgroceries://chains',
    {
      description:
        'List of currently registered grocery-chain adapters and their capabilities (productSearch, productDetail, storeSearch, promotions, perStoreStock, perStorePricing).',
      mimeType: 'application/json',
    },
    async () => ({
      contents: [
        {
          uri: 'swissgroceries://chains',
          mimeType: 'application/json',
          text: JSON.stringify(
            { chains: registry.list().map((a) => ({ chain: a.chain, capabilities: a.capabilities })) },
            null,
            2
          ),
        },
      ],
    })
  );

  return server;
}

async function main() {
  const server = await createServer();
  await server.run(); // stdio transport, stderr logging, SIGINT/SIGTERM handled
  logger.info('swissgroceries-mcp running on stdio');
}

// Run main() only when this file is the entry point (not when imported by tests).
// Compare resolved real paths on both sides so symlinks (macOS /tmp -> /private/tmp,
// nested install paths under .mcpb bundles, etc.) don't break the guard.
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    const here = realpathSync(fileURLToPath(import.meta.url));
    const argv = realpathSync(process.argv[1]);
    return here === argv;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((e) => { logger.info(e); process.exit(1); });
}
