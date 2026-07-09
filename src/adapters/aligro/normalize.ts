import type { NormalizedProduct, NormalizedPromotion, Unit } from '../types.js';
import { computeUnitPrice } from '../../util/unit-price.js';
import { annotateMultipack } from '../../util/multipack.js';
import { deriveAligroTags } from './tags.js';
import type { AligroArticle } from './schemas.js';

const BASE = 'https://www.aligro.ch';

// weightVolume / quantityLabel examples: "env. 1 kg", "250 g", "1.4-1.6 kg",
// "6 x 400 g". Take the first plausible size token.
const SIZE_RX = /([\d.,]+)\s*(kg|ml|cl|dl|l|g|pi[eè]ce|stk|st)\b/i;

export function parseSize(text: string | null | undefined): { value: number; unit: Unit } | undefined {
  if (!text) return undefined;
  const m = text.match(SIZE_RX);
  if (!m) return undefined;
  const value = parseFloat(m[1].replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0) return undefined;
  switch (m[2].toLowerCase()) {
    case 'g': return { value, unit: 'g' };
    case 'kg': return { value, unit: 'kg' };
    case 'ml': return { value, unit: 'ml' };
    case 'cl': return { value: value * 10, unit: 'ml' };
    case 'dl': return { value: value * 100, unit: 'ml' };
    case 'l': return { value, unit: 'l' };
    default: return { value, unit: 'piece' };
  }
}

function unitPer(label: string | null | undefined): 'kg' | 'l' | 'piece' {
  const l = (label ?? '').toLowerCase();
  if (l.includes('kg')) return 'kg';
  if (l === 'l' || l.includes('litre') || l.includes('liter')) return 'l';
  return 'piece';
}

function pickImage(a: AligroArticle): string | undefined {
  const main = a.images?.main;
  if (!main) return undefined;
  return main['image/jpeg'] ?? main['image/webp'] ?? Object.values(main)[0];
}

function pickUrl(a: AligroArticle): string | undefined {
  const self = a.href?.self;
  if (!self) return undefined;
  return self.startsWith('http') ? self : BASE + self;
}

/** Aligro content language. Only French and German are published; other request
 *  languages resolve to French upstream (see AligroSearchOpts.language). */
export type AligroLang = 'de' | 'fr';

/** Read the requested language block, overlaying it on French FIELD BY FIELD:
 *  the search path decides which language is populated, but an individual field
 *  can still be null in that block while French carries it, so a per-field
 *  fallback keeps a partially-translated article from losing its name / size /
 *  origin. */
function tr(a: AligroArticle, lang: AligroLang) {
  const fr = a.translations?.fr ?? {};
  const loc = lang === 'fr' ? undefined : a.translations?.[lang];
  if (!loc) return fr;
  return {
    description: loc.description ?? fr.description,
    advertisingText: loc.advertisingText ?? fr.advertisingText,
    brand: loc.brand ?? fr.brand,
    origin: loc.origin ?? fr.origin,
    weightVolume: loc.weightVolume ?? fr.weightVolume,
    quantityLabel: loc.quantityLabel ?? fr.quantityLabel,
  };
}

function group(a: AligroArticle, lang: AligroLang): string | undefined {
  const g = a.article?.articleGroup?.translations;
  return g?.[lang]?.wording ?? g?.fr?.wording ?? undefined;
}

/**
 * Aligro only publishes a price for articles currently "en action" (on
 * promotion): `mainArticleDetailPrice` is null otherwise, since Aligro does not
 * expose regular prices online.
 *
 * By default (requirePrice), an un-priced article returns null and the adapter
 * drops it — the right behaviour for search/promotions, which only want priced
 * hits. `getProduct` passes requirePrice:false: an explicit id lookup should
 * still surface the article's localized detail (name, size, brand, origin,
 * image) even with no online price, so it sets `price.current` to 0 (price
 * available in-store only) rather than swallowing the product.
 */
export function normalizeProduct(
  a: AligroArticle,
  lang: AligroLang = 'fr',
  opts: { requirePrice?: boolean } = {},
): NormalizedProduct | null {
  const requirePrice = opts.requirePrice ?? true;
  const p = a.mainArticleDetailPrice;
  // Aligro's only meaningful online price is the action price (discountPriceTTC).
  // A bare salesPriceTTC without a discount isn't an in-action price, so it is
  // deliberately NOT used as `current` — the same reason search drops it. Live,
  // an out-of-action article has the whole price object null anyway.
  const current = p?.discountPriceTTC ?? null;
  if (requirePrice && current == null) return null;

  const f = tr(a, lang);
  const name = f.description ?? f.advertisingText ?? '';
  const size = parseSize(f.weightVolume) ?? parseSize(f.quantityLabel);
  const g = group(a, lang);

  const product: NormalizedProduct = {
    chain: 'aligro',
    id: a.sKU ?? String(a.id ?? ''),
    name,
    brand: f.brand ?? undefined,
    size,
    price:
      current != null
        ? { current, regular: p?.salesPriceTTC ?? undefined, currency: 'CHF' }
        : { current: 0, currency: 'CHF' },
    tags: deriveAligroTags([name, f.brand, f.origin, g]),
    category: g ? [g] : undefined,
    imageUrl: pickImage(a),
    productUrl: pickUrl(a),
    department:
      a.article?.articleGroup?.code != null && g
        ? { id: String(a.article.articleGroup.code), name: g }
        : undefined,
    promotion:
      current != null && p?.discountRatePrivate
        ? { description: `-${Math.round(p.discountRatePrivate * 100)}%` }
        : undefined,
    raw: a,
  };

  // A unit price only makes sense with a price: prefer Aligro's own, else derive
  // it from size. An un-priced (out-of-action) article carries none.
  if (current != null) {
    product.unitPrice =
      p?.unitPrice != null
        ? { value: p.unitPrice, per: unitPer(a.quantityLabelForUnitPrice) }
        : computeUnitPrice(current, size);
  }
  annotateMultipack(product);
  return product;
}

export function normalizePromotion(a: AligroArticle, lang: AligroLang = 'fr'): NormalizedPromotion | null {
  const p = a.mainArticleDetailPrice;
  if (!p || p.discountPriceTTC == null) return null;
  const f = tr(a, lang);
  const size = parseSize(f.weightVolume) ?? parseSize(f.quantityLabel);
  return {
    chain: 'aligro',
    productId: a.sKU,
    productName: f.description ?? f.advertisingText ?? '',
    brand: f.brand ?? undefined,
    imageUrl: pickImage(a),
    productUrl: pickUrl(a),
    size,
    unitPrice:
      p.unitPrice != null ? { value: p.unitPrice, per: unitPer(a.quantityLabelForUnitPrice) } : undefined,
    price: { current: p.discountPriceTTC, regular: p.salesPriceTTC ?? undefined, currency: 'CHF' },
    description: p.discountRatePrivate ? `-${Math.round(p.discountRatePrivate * 100)}%` : undefined,
  };
}
