/** One list of value kinds. A block and a dataset both use these names. */
export const fieldTypeIds = [
  'number',
  'count',
  'duration',
  'money',
  'percent',
  'date',
  'date-time',
  'time',
  'month',
  'text',
  'choice',
  'boolean',
  'rating',
  'place',
  'image'
] as const;

const fieldMeanings = {
  number: 'A decimal quantity',
  count: 'A whole number of things',
  duration: 'A length of time',
  money: 'An amount of currency',
  percent: 'A share of a whole',
  date: 'A calendar day',
  'date-time': 'A day and a time',
  time: 'A time of day',
  month: 'A calendar month',
  text: 'Words',
  choice: 'One of a fixed set of words',
  boolean: 'Yes or no',
  rating: 'A small score',
  place: 'A latitude and a longitude',
  image: 'A picture address'
} as const satisfies Record<(typeof fieldTypeIds)[number], string>;

export const fieldTypes = fieldTypeIds.map((id) => ({ id, meaning: fieldMeanings[id] }));
