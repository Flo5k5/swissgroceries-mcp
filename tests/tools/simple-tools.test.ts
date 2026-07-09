import { describe, it, expect } from 'vitest';
import { AdapterRegistry } from '../../src/adapters/registry.js';
import { getProductHandler } from '../../src/tools/get_product.js';
import { getPromotionsHandler } from '../../src/tools/get_promotions.js';
import { findStockHandler } from '../../src/tools/find_stock.js';
import type { StoreAdapter } from '../../src/adapters/types.js';

function full(chain: any): StoreAdapter {
  return {
    chain,
    capabilities: { productSearch: true, productDetail: true, storeSearch: true, promotions: true, perStoreStock: true, perStorePricing: false },
    async searchProducts() { return { ok: true, data: [] }; },
    async getProduct(id) { return { ok: true, data: { chain, id, name: 'p', price: { current: 1, currency: 'CHF' }, tags: [] } }; },
    async searchStores() { return { ok: true, data: [] }; },
    async getPromotions() { return { ok: true, data: [{ chain, productName: 'milk' }] }; },
    async findStoresWithStock() { return { ok: true, data: [] }; },
  };
}

describe('simple tools', () => {
  it('get_product returns the product with freshness metadata', async () => {
    const r = new AdapterRegistry(); r.register(full('migros'));
    const out = await getProductHandler(r, { chain: 'migros', id: '1' });
    expect(out.product?.id).toBe('1');
    expect(typeof out.fetchedAt).toBe('string');
    expect(out.fromCache).toBe(false);
  });

  it('get_promotions aggregates across chains', async () => {
    const r = new AdapterRegistry(); r.register(full('migros')); r.register(full('coop'));
    const out = await getPromotionsHandler(r, {});
    expect(out.length).toBe(2);
  });

  it('find_stock calls the chain adapter', async () => {
    const r = new AdapterRegistry(); r.register(full('migros'));
    const out = await findStockHandler(r, { chain: 'migros', productId: '1' });
    expect(Array.isArray(out)).toBe(true);
  });

  it('get_product forwards the requested language to the adapter', async () => {
    let seen: string | undefined = 'UNSET';
    const r = new AdapterRegistry();
    r.register({
      ...full('coop'),
      async getProduct(id, language) {
        seen = language;
        return { ok: true, data: { chain: 'coop', id, name: 'p', price: { current: 1, currency: 'CHF' }, tags: [] } };
      },
    });
    await getProductHandler(r, { chain: 'coop', id: '1', language: 'fr' });
    expect(seen).toBe('fr');
  });

  it('get_promotions forwards the requested language to each adapter', async () => {
    let seen: string | undefined = 'UNSET';
    const r = new AdapterRegistry();
    r.register({
      ...full('coop'),
      async getPromotions(q) { seen = q.language; return { ok: true, data: [] }; },
    });
    await getPromotionsHandler(r, { language: 'it' });
    expect(seen).toBe('it');
  });
});
