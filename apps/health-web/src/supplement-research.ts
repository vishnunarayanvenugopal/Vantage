type DslQuantity = { servingSizeQuantity?: number; quantity?: number; unit?: string; operator?: string };
type DslRow = { name?: string; quantity?: DslQuantity[] };
type DslLabel = { id?: number; brandName?: string; fullName?: string; servingSizes?: { minQuantity?: number; maxQuantity?: number; unit?: string }[]; ingredientRows?: DslRow[] };

const base = 'https://api.ods.od.nih.gov/dsld/v9';
async function read(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(7000) });
  if (!response.ok) throw new Error(`NIH label lookup failed (${response.status})`);
  return response.json();
}

export async function searchSupplements(brand: string, product: string) {
  const query = `${brand} ${product}`.trim();
  if (!brand.trim() || !product.trim() || query.length > 100 || !/^[\p{L}\p{N} .,&'()+-]+$/u.test(query)) throw new Error('Enter a brand and product name');
  const url = new URL(`${base}/search-filter`);
  url.searchParams.set('q', query);
  url.searchParams.set('size', '8');
  const result = await read(url.toString()) as { hits?: { _id?: string; _source?: { brandName?: string; fullName?: string; offMarket?: number } }[] };
  return (result.hits ?? []).filter(hit => hit._id && hit._source).map(hit => ({
    id: hit._id, brand: hit._source!.brandName ?? '', product: hit._source!.fullName ?? '', offMarket: hit._source!.offMarket === 1,
  }));
}

export async function supplementLabel(id: string) {
  if (!/^\d{1,9}$/.test(id)) throw new Error('Invalid label identifier');
  const label = await read(`${base}/label/${id}`) as DslLabel;
  if (String(label.id) !== id) throw new Error('Label identity mismatch');
  const serving = label.servingSizes?.[0];
  const servingCount = serving?.minQuantity === serving?.maxQuantity ? serving?.minQuantity : null;
  return {
    id, brand: label.brandName ?? '', product: label.fullName ?? '', servingCount,
    servingUnit: serving?.unit ?? null, sourceUrl: `https://dsld.od.nih.gov/label/${id}`,
    ingredients: (label.ingredientRows ?? []).flatMap(row => {
      const quantity = row.quantity?.find(q => q.operator === '=' && Number.isFinite(q.quantity) && q.quantity! >= 0 && q.unit && q.servingSizeQuantity === servingCount);
      return quantity ? [{ name: row.name ?? 'Unnamed ingredient', amount: quantity.quantity!, unit: quantity.unit!, per: servingCount }] : [];
    }),
  };
}
