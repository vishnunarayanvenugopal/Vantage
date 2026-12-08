// Used when the conversation model is off. It does not invent a topic-specific table.
import { trackerContract, type TrackerContract } from './trackers.js';

const refused = {
  files: /\b(?:videos?|photos?|images?|files?|attachments?|pdfs?|uploads?)\b/i,
  sql: /\b(?:drop|grant|create\s+(?:table|database|role)|alter\s+table)\b/i
};

export function proposeTracker(request: string): { contract: TrackerContract; sample: Record<string, unknown>[]; refused: string[]; note: string } {
  const gaps: string[] = [];
  if (refused.files.test(request)) gaps.push('Files and media are not supported yet. I can track numbers, text, dates and short notes.');
  if (refused.sql.test(request)) gaps.push('Database or permission changes are not allowed from chat.');
  const topic = request.replace(/^[\s\S]{0,80}\btrack(?:ing)?\s+(?:my\s+|our\s+)?/i, '').replace(/[?.!].*$/, '').trim() || 'Custom';
  const contract: TrackerContract = {
    name: topic.slice(0, 40).replace(/^\w/, letter => letter.toUpperCase()),
    timeField: 'on_date',
    fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'value', label: 'Value', type: 'number', required: false },
      { name: 'notes', label: 'Notes', type: 'text', required: false }
    ]
  };
  return { contract: trackerContract.parse(contract), sample: [], refused: gaps, note: 'The public tracker was not used.' };
}

export function extractEntry(contract: TrackerContract, text: string, today: string): Record<string, unknown> | null {
  const values: Record<string, unknown> = {};
  const number = text.match(/\b(\d+(?:\.\d+)?)\b/);
  for (const field of contract.fields) {
    if (field.type === 'date' || field.type === 'date-time') values[field.name] = /\byesterday\b/i.test(text)
      ? new Date(Date.now() - 86400000).toISOString().slice(0, 10) : today;
    else if ((field.type === 'number' || field.type === 'count' || field.type === 'duration') && number) values[field.name] = Number(number[1]);
    else if (field.type === 'text') values[field.name] = text.slice(0, 300);
  }
  const filled = contract.fields.filter(field => field.required).every(field => values[field.name] !== undefined);
  return filled ? values : null;
}

export function createIntent(text: string) {
  return /\b(?:want to |i(?:'d| would) like to |can i |let me |start |help me )?track(?:ing)?\b/i.test(text)
    && !/\b(?:chart|graph|show|how am i)\b/i.test(text);
}
