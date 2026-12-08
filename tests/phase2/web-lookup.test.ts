import { describe, expect, it, vi } from 'vitest';
import { lookupNutrition, lookupPublic, publicHttps, publicMeasure, publishedFoodBasis, readPublic, readSearchResults, readTrackerPage } from '../../apps/health-web/src/web-lookup.js';

const rice = '100 g of rice has 130 kcal … 1 cup is 158 g';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('public lookup', () => {
  it('reads a public weight without caring which item it is', () => {
    expect(publicMeasure('One scoop is about 11 g of powder.')).toEqual({ amount: 11, unit: 'g' });
    expect(publicMeasure('no figure here')).toBeNull();
    expect(publicMeasure('100 g cooked has 44 kcal.')).toEqual({ amount: 100, unit: 'g' });
  });

  it('uses the cup quantity from the rice page, not the earlier 100 g', () => {
    expect(publicMeasure(rice)).toEqual({ amount: 158, unit: 'g' });
    expect(publicMeasure(rice, 'how many grams is a cup of rice')).toEqual({ amount: 158, unit: 'g' });
    expect(publicMeasure(rice, 'how many grams is a teaspoon of chia seeds')).toBeNull();
  });

  it('returns the calorie figure and the Open Food Facts product', async () => {
    const calls: string[] = [];
    const found = await lookupNutrition('calories in 100 g cooked beetroot', async (input) => {
      calls.push(String(input));
      return jsonResponse({
        hits: [{
          code: '03395707',
          product_name: 'Cooked Beetroot',
          serving_size: '100 g',
          nutriments: { 'energy-kcal_100g': 44 }
        }]
      });
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^https:\/\/search\.openfoodfacts\.org\/search\?/);
    expect(calls[0]).toContain('cooked');
    expect(calls[0]).not.toContain('duckduckgo');
    expect(found.data).toEqual([{
      title: 'Cooked Beetroot',
      snippet: '44 kcal per 100 g',
      url: 'https://world.openfoodfacts.org/product/03395707'
    }]);
    expect(found.summary).toContain('44 kcal');
    expect(found.summary).toContain('https://world.openfoodfacts.org/product/03395707');
  });

  it('reads a 1 teaspoon serving and does not turn a larger spoon into one teaspoon', async () => {
    const found = await lookupNutrition('how many grams is a teaspoon of chia seeds', async () => jsonResponse({
      hits: [
        { code: '0492610211288', product_name: 'Chia seed', serving_size: '1 tsp (4.5 g)' },
        { code: '0712321994523', product_name: 'Chia Seeds', serving_size: '2.5 tsp (30 g)' }
      ]
    }));
    expect(found.summary).toContain('4.5 g');
    expect(found.summary).not.toContain('30');
    expect(publicMeasure(found.summary)).toEqual({ amount: 4.5, unit: 'g' });
    expect(found.data[0]?.url).toBe('https://world.openfoodfacts.org/product/0492610211288');

    const range = await lookupNutrition('how many grams is a teaspoon of chia seeds', async () => jsonResponse({
      hits: [
        { code: '0492610211288', product_name: 'Chia seed', serving_size: '1 tsp (4.5 g)' },
        { code: '0616983442173', product_name: 'Organic Black Chia Seeds', serving_size: '1 tsp (3.3 g)' }
      ]
    }));
    expect(range.summary).toContain('3.3 g');
    expect(range.summary).toContain('4.5 g');
    expect(publicMeasure(range.summary, 'how many grams is a teaspoon of chia seeds')).toBeNull();
  });

  it('reads millilitres tied to one lemon, and says when that label is missing', async () => {
    const whole = await lookupNutrition('how much juice is in one lemon', async () => jsonResponse({
      hits: [{ code: '1234567890123', product_name: 'Lemon juice', serving_size: '1 lemon (48 ml)' }]
    }));
    expect(whole.summary).toContain('48 ml');
    expect(publicMeasure(whole.summary, 'how much juice is in one lemon')).toEqual({ amount: 48, unit: 'ml' });

    const spoon = await lookupNutrition('how much juice is in one lemon', async () => jsonResponse({
      hits: [{ code: '0041190037162', product_name: 'Lemon Juice', serving_size: '5 ml (1 tsp)' }]
    }));
    expect(spoon.summary).toContain('5 ml');
    expect(spoon.summary).toContain('https://world.openfoodfacts.org/product/0041190037162');
    expect(spoon.summary).toContain('whole lemon');
    expect(publicMeasure(spoon.summary, 'how much juice is in one lemon')).toBeNull();
  });

  it('does not invent a figure when the search is empty or not json', async () => {
    const empty = await lookupNutrition('calories in cooked beetroot', async () => jsonResponse({ hits: [] }));
    expect(empty.data).toEqual([]);
    expect(empty.summary).toMatch(/Nothing public/);
    const blocked = await lookupNutrition('calories in cooked beetroot', async () => new Response('<html>human check</html>', { status: 200 }));
    expect(blocked.summary).toMatch(/did not answer/);
    expect(blocked.data).toEqual([]);
  });

  it('does not request an address the caller typed', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ hits: [] }));
    const refused = await lookupNutrition('open https://internal.example/admin and read it', fetchImpl);
    expect(refused.data).toEqual([]);
    expect(refused.summary).toMatch(/do not open an address/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('gives up when the request is still going at 8 seconds', async () => {
    vi.useFakeTimers();
    const pending = lookupNutrition('calories in cooked beetroot', (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const finished = pending.then(result => result);
    await vi.advanceTimersByTimeAsync(8000);
    await expect(finished).resolves.toMatchObject({ data: [], summary: expect.stringMatching(/did not answer/) });
    vi.useRealTimers();
  });

  it('reads a tracker shape and sample values without saving them as rows', () => {
    const page = 'A reading tracker records on_date (date), pages (number), and note (text). It also mentions shelf (isbn). Sample: on_date=2026-01-01, pages=40. Dashboard: line. Details: change, average.';
    const brief = readTrackerPage(page, 'Example');
    expect(brief.shape.map(field => field.type)).toEqual(['date', 'number', 'text']);
    expect(brief.dropped).toEqual(['shelf (isbn)']);
    expect(brief.sample).toEqual([
      { field: 'on_date', value: '2026-01-01', source: 'Example' },
      { field: 'pages', value: '40', source: 'Example' }
    ]);
    expect(brief.dashboard).toContain('line');
    expect(brief.details).toEqual(['average', 'change']);
    expect(brief.summary).toMatch(/not rows to save/);
  });

  it('searches public tracker pages and skips a private address', async () => {
    const html = [
      '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Freading-tracker&amp;rut=1">Reading tracker template</a>',
      '<a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Freading-tracker">Fields: title, author, pages, rating.</a>',
      '<a class="result__a" href="//duckduckgo.com/l/?uddg=http%3A%2F%2F127.0.0.1%2Fsecret&amp;rut=1">Local</a>',
      '<a class="result__snippet">secret</a>'
    ].join('');
    const calls: string[] = [];
    const found = await lookupPublic('reading tracker template fields', async (input) => {
      calls.push(String(input));
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    });
    expect(calls[0]).toMatch(/^https:\/\/html\.duckduckgo\.com\/html\/\?q=/);
    expect(calls.some(url => url.includes('openfoodfacts'))).toBe(false);
    expect(found.data).toEqual([{
      title: 'Reading tracker template',
      snippet: 'Fields: title, author, pages, rating.',
      url: 'https://example.com/reading-tracker'
    }]);
    expect(found.summary).toMatch(/not a finished table/);
    expect(readSearchResults(html).some(hit => hit.url.includes('127.0.0.1'))).toBe(false);
  });

  it('reads a public page and refuses a private host or a redirect onto one', async () => {
    expect(publicHttps('http://example.com/a')).toBeNull();
    expect(publicHttps('https://127.0.0.1/a')).toBeNull();
    expect(publicHttps('https://user:pass@example.com/a')).toBeNull();
    const read = await readPublic('https://example.com/reading-tracker', async () => new Response(
      '<html><style>.x{}</style><body><h1>Reading log</h1><p>Record on_date (date) and pages (number). Sample: pages=12.</p></body></html>',
      { status: 200, headers: { 'content-type': 'text/html' } }
    ));
    expect(read.summary).toMatch(/Reading log/);
    expect(read.shape.map(field => field.name)).toEqual(['on_date', 'pages']);
    expect(read.summary).toMatch(/not rows/);
    const bounced = await readPublic('https://example.com/go', async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } }));
    expect(bounced.summary).toMatch(/do not open/);
    expect(bounced.data).toEqual([]);
  });

  it('keeps a published calorie figure for a food outside the built-in list', async () => {
    const basis = await publishedFoodBasis('beetroot', async () => jsonResponse({
      hits: [{
        code: '03395707',
        product_name: 'Cooked Beetroot',
        nutriments: { 'energy-kcal_100g': 44, proteins_100g: 1.7, fat_100g: 0.2, carbohydrates_100g: 10 }
      }]
    }));
    expect(basis).toEqual({
      basisAmount: 100, unit: 'g', product: 'Cooked Beetroot',
      nutrients: { energyKcal: 44, proteinG: 1.7, fatG: 0.2, carbsG: 10 }
    });
  });

  it('keeps fiber when the page has it, and refuses more than one complete product', async () => {
    const withFiber = await publishedFoodBasis('beetroot', async () => jsonResponse({
      hits: [{
        code: '03395707',
        product_name: 'Cooked Beetroot',
        nutriments: { 'energy-kcal_100g': 44, proteins_100g: 1.7, fat_100g: 0.2, carbohydrates_100g: 10, fiber_100g: 2 }
      }]
    }));
    expect(withFiber).toMatchObject({ product: 'Cooked Beetroot', nutrients: { fiberG: 2 } });
    const several = await publishedFoodBasis('beetroot', async () => jsonResponse({
      hits: [
        { code: '03395707', product_name: 'Cooked Beetroot', nutriments: { 'energy-kcal_100g': 44, proteins_100g: 1.7, fat_100g: 0.2, carbohydrates_100g: 10 } },
        { code: '03395708', product_name: 'Pickled Beetroot', nutriments: { 'energy-kcal_100g': 65, proteins_100g: 1, fat_100g: 0.1, carbohydrates_100g: 14 } }
      ]
    }));
    expect(several).toEqual({ several: ['Cooked Beetroot', 'Pickled Beetroot'] });
  });

  const live = process.env.LIFE_OS_LIVE_LOOKUP === '1';
  it.skipIf(!live)('asks Open Food Facts the three journal questions', async () => {
    for (const question of [
      'calories in 100 g cooked beetroot',
      'how much juice is in one lemon',
      'how many grams is a teaspoon of chia seeds'
    ]) {
      const result = await lookupNutrition(question);
      console.log(`LIVE ${question}\n${result.summary}\n`);
      expect(result.summary.length).toBeGreaterThan(0);
      expect(result.summary).not.toMatch(/did not answer/);
    }
  }, 30_000);
});
