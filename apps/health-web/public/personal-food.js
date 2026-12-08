const wordNumbers = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, half: 0.5
};

const unsupportedFoods = /\b(?:egg\s*whites?|banana|oats?|bread|toast|coffee|tea|yogurt|curd|paneer|dal|roti|chapati|idli|dosa|salad|fruit|apple|potato|pasta|noodles|butter|ghee|oil|sugar|honey|protein\s+powder)\b/i;

export function normalizeFoodText(text) {
  return String(text ?? '').toLowerCase()
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|half)\b/g, word => String(wordNumbers[word]))
    .replace(/\b(\d+(?:\.\d+)?)\s*x\b/g, '$1')
    .replace(/[^\w\s.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function foodDraftFrom(text, seed = {}) {
  const request = normalizeFoodText(text);
  const item = request.match(/\b(milk|chicken|rice|eggs?)\b/i)?.[1]?.toLowerCase().replace(/^egg$/, 'eggs') ?? seed.item;
  const quantity = request.match(/\b(\d+(?:\.\d+)?)\s*(ml|millilit(?:er|re)s?|g|grams?|count|pieces?|cups?)?\b/i);
  let amount = quantity ? Number(quantity[1]) : seed.amount;
  let unit = quantity?.[2]?.toLowerCase() ?? seed.unit;
  if (unit && /^millilit/.test(unit)) unit = 'ml';
  if (unit && /^gram/.test(unit)) unit = 'g';
  if (unit && /^(?:piece|pieces)$/.test(unit)) unit = 'count';
  if (item === 'eggs' && amount !== undefined && !unit) unit = 'count';
  const preparation = request.match(/\b(raw|cooked)\b/i)?.[1]?.toLowerCase() ?? seed.preparation;
  const when = /\byesterday\b/i.test(request) ? 'yesterday' : /\btoday|this morning|tonight\b/i.test(request) ? 'today' : seed.when ?? 'today';
  return { item, amount, unit, preparation, when };
}

export function foodWriteIntent(text) {
  const value = normalizeFoodText(text);
  const explicitWrite = /\b(?:insert|add|record|enter|save|track|log|lock)\b/i.test(value);
  const food = /\b(?:food|meal|meals|diet|ate|eat|breakfast|lunch|dinner|snack|milk|chicken|rice|eggs?)\b/i.test(value);
  const readOrVisual = /\b(?:chart|graph|table|dashboard|view|trend|summary|history|show|list)\b/i.test(value);
  const readLead = /^(?:what|which|how|did|do|have|see|read|tell)\b/i.test(value);
  return explicitWrite && food && !readOrVisual && !readLead;
}

export function foodItemIntent(text) {
  const value = normalizeFoodText(text);
  const item = /\b(?:milk|chicken|rice|eggs?)\b/i.test(value);
  const quantity = /\b\d+(?:\.\d+)?\s*(?:ml|g|grams?|count|pieces?|cups?)?\b/i.test(value) || /\b\d+\s*eggs?\b/i.test(value);
  const readOrVisual = /\b(?:show|chart|graph|table|dashboard|view|trend|summary|history|what|how|did|list)\b/i.test(value);
  return item && quantity && !readOrVisual;
}

export function unsupportedFoodIntent(text) {
  const value = normalizeFoodText(text);
  if (!unsupportedFoods.test(value)) return false;
  const readOrVisual = /\b(?:show|chart|graph|table|dashboard|view|trend|summary|history|list)\b/i.test(value);
  if (readOrVisual) return false;
  const quantity = /\b\d+(?:\.\d+)?\b/i.test(value);
  const write = /\b(?:insert|add|record|enter|save|track|log|lock|ate|eat|had|drank)\b/i.test(value);
  return quantity || write || value.split(/\s+/).filter(Boolean).length <= 4;
}

export function unsupportedFoodLabel(text) {
  return String(text ?? '').match(/\b(?:egg\s*whites?|banana|oats?|bread|toast|coffee|tea|yogurt|curd|paneer|dal|roti|chapati|idli|dosa|salad|fruit|apple|potato|pasta|noodles|butter|ghee|oil|sugar|honey|protein\s+powder)\b/i)?.[0]?.toLowerCase() ?? 'that food';
}

export function splitMeal(text) {
  const value = normalizeFoodText(text)
    .replace(/\begg whites?\b/g, 'eggwhite')
    .replace(/\bwhole eggs?\b/g, 'eggs')
    .replace(/\beggs? whole\b/g, 'eggs');
  const lines = [];
  const pattern = /(\d+(?:\.\d+)?)\s*(ml|millilit(?:er|re)s?|g|grams?)?\s+(milk|chicken|rice|eggs|eggwhite|[a-z]{3,})/g;
  for (const match of value.matchAll(pattern)) {
    const amount = match[1];
    let unit = match[2]?.toLowerCase();
    if (unit && /^millilit/.test(unit)) unit = 'ml';
    if (unit && /^gram/.test(unit)) unit = 'g';
    const name = match[3];
    if (name === 'milk' && (unit === 'ml' || !unit)) {
      lines.push({ kind: 'catalog', text: `${amount} ml milk`, label: `${amount} ml milk` });
    } else if (name === 'eggs') {
      lines.push({ kind: 'catalog', text: `${amount} count eggs`, label: `${amount} eggs` });
    } else if (name === 'chicken' && unit === 'g') {
      lines.push({ kind: 'catalog', text: `${amount} g raw chicken`, label: `${amount} g raw chicken` });
    } else if (name === 'rice' && unit === 'g') {
      lines.push({ kind: 'catalog', text: `${amount} g cooked rice`, label: `${amount} g cooked rice` });
    } else if (name === 'eggwhite') {
      lines.push({ kind: 'note', label: `${amount} egg white`, item: 'egg white', detail: `${amount} count` });
    } else if (name !== 'eggwhite') {
      const shown = name.replace(/eggwhite/g, 'egg white');
      lines.push({ kind: 'note', label: `${amount}${unit ? ` ${unit}` : ''} ${shown}`.replace(/\s+/g, ' '), item: shown, detail: `${amount}${unit ? ` ${unit}` : ''}` });
    }
  }
  return lines;
}
