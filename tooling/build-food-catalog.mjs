import { readFileSync, writeFileSync } from 'node:fs';

const input = process.argv[2];
const output = process.argv[3];
if (!input || !output) throw new Error('Usage: node tooling/build-food-catalog.mjs INPUT OUTPUT');

// Exact generic matches only. Recipe and branded matches need their actual label or recipe.
const matches = {
  'Banana (peice)': ['Bananas, raw', 'Bananas, raw', 'piece', 118],
  'Banana (gm)': ['Bananas, raw', 'Bananas, raw', 'g', 100],
  'Apple (gm)': ['Apples, raw, with skin', 'Apples, raw, with skin', 'g', 100],
  'Orange (Small) (Peice)': ['Oranges, raw, all commercial varieties', 'Oranges, raw, all commercial varieties', 'piece', 96],
  'Milk (ml)': ['Milk, whole, 3.25% milkfat, with added vitamin D', 'Milk, whole, 3.25% milkfat, with added vitamin D', 'ml', 100],
  'Sugar (gm)': ['Sugars, granulated', 'Sugars, granulated', 'g', 100],
  'Sugar (teaspoon)': ['Sugars, granulated', 'Sugars, granulated', 'piece', 4],
  'Sugar (tablespoon)': ['Sugars, granulated', 'Sugars, granulated', 'piece', 12.5],
  'Egg (Peice)': ['Egg, whole, raw, fresh', 'Egg, whole, raw, fresh', 'piece', 50],
  'Egg (gm)': ['Egg, whole, raw, fresh', 'Egg, whole, raw, fresh', 'g', 100],
  'Broccoli (gm)': ['Broccoli, raw', 'Broccoli, raw', 'g', 100],
  'Cauli flower (gm)': ['Cauliflower, raw', 'Cauliflower, raw', 'g', 100],
  'Radish (gm)': ['Radishes, raw', 'Radishes, raw', 'g', 100],
  'Cabbage (gm)': ['Cabbage, raw', 'Cabbage, raw', 'g', 100],
  'Onion (gm)': ['Onions, raw', 'Onions, raw', 'g', 100],
  'Tomato (gm)': ['Tomatoes, red, ripe, raw, year round average', 'Tomatoes, red, ripe, raw, year round average', 'g', 100],
  'Carrot (gm)': ['Carrots, raw', 'Carrots, raw', 'g', 100],
  'cucumber (gm)': ['Cucumber, with peel, raw', 'Cucumber, with peel, raw', 'g', 100],
  'Capsicum (gm)': ['Peppers, sweet, green, raw', 'Peppers, sweet, green, raw', 'g', 100],
  'Potato (Piece)': ['Potatoes, raw, flesh and skin', 'Potatoes, raw, flesh and skin', 'piece', 173],
  'Green Chillies (gm)': ['Peppers, hot chili, green, raw', 'Peppers, hot chili, green, raw', 'g', 100],
  'olive oil (gm)': ['Oil, olive, salad or cooking', 'Oil, olive, salad or cooking', 'g', 100],
  'Chia Seeds (gm)': ['Seeds, chia seeds, dried', 'Seeds, chia seeds, dried', 'g', 100],
  'Flax Seeds (gm)': ['Seeds, flaxseed', 'Seeds, flaxseed', 'g', 100],
};

const names = readFileSync(input, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(2);
const cache = new Map();
const fields = { kcal: 1008, protein: 1003, fat: 1004, carbs: 1005, fiber: 1079, sugar: 2000 };
async function lookup(query, expected) {
  if (cache.has(query)) return cache.get(query);
  const url = new globalThis.URL('https://api.nal.usda.gov/fdc/v1/foods/search');
  url.searchParams.set('api_key', 'DEMO_KEY');
  const response = await globalThis.fetch(url, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query,dataType:['SR Legacy'],pageSize:20})});
  if (!response.ok) throw new Error(`USDA search ${response.status} for ${query}`);
  const data = await response.json();
  const food = data.foods.find(f => f.description.toLowerCase() === expected.toLowerCase());
  if (!food) throw new Error(`No exact USDA match for ${expected}`);
  cache.set(query, food);
  return food;
}

const rows = [];
for (let i=0;i<names.length;i++) {
  const name = names[i], spec=matches[name];
  const row = {id:`source-${String(i+1).padStart(3,'0')}`,name,sourceLine:i+3,status:'needs_reference',reference:null};
  if (spec) {
    const [query,expected,unit,grams] = spec;
    try {
      const food=await lookup(query,expected);
      const nutrients=Object.fromEntries(Object.entries(fields).map(([key,id])=>{
        const value=food.foodNutrients.find(n=>n.nutrientId===id)?.value;
        return [key,value==null?null:Math.round(value*grams)/100];
      }));
      if(nutrients.kcal==null||nutrients.protein==null)throw new Error('Energy or protein missing');
      row.status='reference';
      row.reference={amount:unit==='g'||unit==='ml'?grams:1,unit,grams,nutrients,source:{provider:'USDA FoodData Central',dataType:food.dataType,fdcId:food.fdcId,description:food.description,url:`https://fdc.nal.usda.gov/food-details/${food.fdcId}/nutrients`},note:unit==='piece'?'Illustrative portion mass. Weigh the actual piece for accuracy.':unit==='ml'?'Approximate 1 g/ml density used for milk; check product label.':null};
    } catch(error) {row.reviewReason=error.message;}
  }
  if(!spec)row.reviewReason='Recipe, brand, preparation or portion needs a specific verified source.';
  rows.push(row);
}
const result={schemaVersion:1,description:'User supplied food names with reviewed generic references. Unknown nutrients are null.',rows};
writeFileSync(output,JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({rows:rows.length,reference:rows.filter(r=>r.status==='reference').length,needsReference:rows.filter(r=>r.status==='needs_reference').length}));
