import { money, monthSummary } from './tracker-finance-math.js';

const viewRequest = /\b(?:chart|table|dashboard|view|plot|graph|trend)\b/i;
const financeWords = /\b(?:spend|spent|spending|expenses?|financial|finance|transactions?|budget)\b/i;
const actionRequest = /^(?:please )?(?:add|log|record|save|change|edit|update|delete|remove|buy|sell|transfer|pay)\b/i;
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

export function smallTalk(text) {
  if (/^(?:hi|hey|hello)(?: life os)?[!.?]*$/i.test(text)) return 'Hey! What would you like to check or log?';
  if (/^(?:(?:hi|hey|hello)[,! ]+)?(?:how are you(?: doing)?|how(?:'s| is) it going)[!.?]*$/i.test(text)) return 'Doing well, thanks! How’s your day going?';
  if (/^(?:thanks(?: a lot)?|thank you)[!.?]*$/i.test(text)) return 'You’re welcome.';
  return null;
}

export function twoDayWeightDetails(text, today) {
  const lower = text.toLowerCase();
  const dates = [...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map(match => match[0]);
  if (/\btoday\b/.test(lower)) dates.push(today);
  if (/\byesterday\b/.test(lower)) dates.push(shiftDay(today, -1));
  const unique = [...new Set(dates)];
  const measurements = [...text.matchAll(/\b(\d+(?:\.\d+)?)\s*(?:kg|kilos?|kilograms?)\b/gi)];
  if (unique.length !== 2 || unique.some(date => !validDay(date) || date > today) ||
      measurements.length !== 1 || /\b(?:pound|pounds|lbs?)\b/i.test(text)) return null;
  const amount = Number(measurements[0][1]);
  return amount > 0 && amount <= 1000 ? { dates: unique.sort(), amount } : null;
}

function validDay(value) {
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function shiftDay(value, days) {
  const date = new Date(value + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function monthAt(today, offset) {
  const date = new Date(today.slice(0, 7) + '-01T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + offset);
  return {
    key: date.toISOString().slice(0, 7),
    label: new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date)
  };
}

function spendingReply(transactions, text, today) {
  const current = monthAt(today, 0), prior = monthAt(today, -1);
  const compare = /\b(?:compare|versus|vs\.?|compared to)\b/i.test(text);
  const lastMonth = /\b(?:last|previous|prior) (?:calendar )?month\b/i.test(text);
  const period = lastMonth && !compare ? prior : current;
  const expenses = transactions.filter(row => row.kind === 'expense' && row.status === 'posted' && row.date <= today);
  const rowsFor = month => expenses.filter(row => row.date.slice(0, 7) === month.key);
  if (compare) {
    const first = rowsFor(current), second = rowsFor(prior);
    if (!first.length || !second.length) {
      const missing = [!first.length && current.label, !second.length && prior.label].filter(Boolean).join(' and ');
      return `I don’t have posted expenses for ${missing}, so I can’t make a reliable month-to-month comparison yet.`;
    }
    const now = monthSummary(first, current.key).expenseMinor;
    const before = monthSummary(second, prior.key).expenseMinor;
    const diff = now - before;
    const change = diff === 0 ? 'The totals are equal.' : `That’s ${money(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'} so far this month.`;
    return `You’ve logged ${money(now)} so far in ${current.label}, compared with ${money(before)} for all of ${prior.label}. ${change}`;
  }
  const rows = rowsFor(period);
  if (!rows.length) return `I don’t see any posted expenses for ${period.label}. That tells us what’s logged, not what you spent in total.`;
  const total = monthSummary(rows, period.key).expenseMinor;
  const categories = new Map();
  for (const row of rows) categories.set(row.category, (categories.get(row.category) ?? 0) + row.amountMinor);
  const largest = [...categories].sort((a, b) => b[1] - a[1]).slice(0, 3);
  const breakdown = largest.map(([category, amount]) => `${category} ${money(amount)}`).join(', ');
  return `You logged ${money(total)} in posted expenses for ${period.label} across ${rows.length} ${rows.length === 1 ? 'transaction' : 'transactions'}. Top categories: ${breakdown}.`;
}

export async function readConversationData(text, { api, today, zone }) {
  if (viewRequest.test(text)) return null;
  if (actionRequest.test(text) && financeWords.test(text)) return 'I can summarize your journal here. Use the Finance journal to review and save transaction changes.';
  if (actionRequest.test(text)) return null;
  if (/\b(?:what|which|can you|do you)\b.*\b(?:access|see|read)\b.*\b(?:record|records|data|finance|financial|journal)\b/i.test(text)) {
    return 'I can read your authorized journals here. Ask about your weight, meals, spending or career projects. For example, “How much did I spend last month?”';
  }
  if (/\b(?:analy[sz]e|summari[sz]e|review)\b.*\b(?:all my data|my records|my journals)\b/i.test(text)) {
    return 'What would you like to start with: weight, meals, spending, or career? I can pull the relevant records and explain what’s logged.';
  }
  if ((financeWords.test(text) && /\b(?:spend|spent|spending|expenses?|category|categories|where.*money|compare)\b/i.test(text)) ||
      /\bwhere did my money go\b/i.test(text)) {
    if (/\b(?:last week|yesterday|today|last year|this year|last \d+ days|week|quarter|january|february|march|april|june|july|august|september|october|november|december|\d{4}-\d{2})\b/i.test(text)) {
      return 'I can compare this month and last month, or break down either month. Which would you like?';
    }
    const { value } = await api('/api/personal/journals/finance');
    return spendingReply(value.transactions, text, today);
  }
  if (financeWords.test(text) && /\b(?:finance|financial|transactions?|budget)\b/i.test(text)) {
    return 'I can read your finance journal here. Ask for posted spending this month, last month, or a comparison.';
  }
  if (/\b(?:career|projects?|opportunities|skills)\b/i.test(text) && /\b(?:my|summari[sz]e|what|next|how many)\b/i.test(text)) {
    const { value } = await api('/api/personal/journals/career');
    const projects = value.records.filter(row => row.area === 'projects');
    const open = projects.filter(row => row.status === 'In progress');
    const next = open.filter(row => row.next).slice(0, 3).map(row => `${row.title}: ${row.next}`);
    if (!value.records.length) return 'Your career journal has no records yet.';
    return `Your career journal has ${value.records.length} records, including ${projects.length} projects and ${open.length} in progress.${next.length ? ` Next actions: ${next.join('; ')}.` : ''}`;
  }
  if (/\b(?:what did i eat|my meals|food history|meals yesterday|yesterday'?s meals|ate yesterday)\b/i.test(text)) {
    const yesterday = /\byesterday\b/i.test(text);
    const week = /\b(?:this week|last (?:seven|7) days)\b/i.test(text);
    if (/\b(?:last week|last month|this month|last year|overall)\b/i.test(text)) return 'I can list today’s or yesterday’s meals, or summarize the most recent seven days. Which would you like?';
    const date = yesterday ? shiftDay(today, -1) : today;
    const query = new URLSearchParams({ date, zone });
    if (week && !yesterday) {
      const { days } = await api('/api/export?' + query);
      const count = days.reduce((sum, item) => sum + item.meals.length, 0);
      const covered = days.filter(item => item.meals.length).length;
      return `You logged ${count} food entries across ${covered} of the most recent ${days.length} days. Days without entries are unlogged.`;
    }
    const { meals, summary } = await api('/api/day?' + query);
    const label = yesterday ? 'yesterday' : 'today';
    if (!meals.length) return `I don’t see any meals logged ${label}.`;
    const listed = meals.slice(0, 5).map(({ snapshot }) =>
      `${number.format(snapshot.quantity.amount)} ${snapshot.quantity.unit} ${snapshot.reference.name}`);
    const protein = summary.nutrition.nutrients?.proteinG;
    const total = /\bprotein\b/i.test(text) && protein != null ? ` They add up to ${number.format(protein)} g of logged protein.` : '';
    return `You logged ${meals.length} food ${meals.length === 1 ? 'entry' : 'entries'} ${label}: ${listed.join(', ')}${meals.length > listed.length ? ', and more' : ''}.${total}`;
  }
  if (/\b(?:latest|last) weigh-?in\b/i.test(text)) {
    const { entries } = await api('/api/personal/weight-history?' + new URLSearchParams({ date: today, zone }));
    const latest = [...entries].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))[0];
    return latest ? `Your latest weigh-in in the last seven days was ${number.format(latest.weightKg)} kg on ${latest.localDate}.`
      : 'I don’t see a weigh-in in the last seven days.';
  }
  if (/\b(?:yesterday'?s|yesterday)\s+(?:weight|weigh-?in)\b/i.test(text) ||
      /\b(?:weight|weigh-?in)\b.*\byesterday\b/i.test(text)) {
    const yesterday = shiftDay(today, -1);
    const { entries } = await api('/api/personal/weight-history?' + new URLSearchParams({ date: today, zone }));
    const rows = entries.filter(entry => entry.localDate === yesterday)
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
    if (!rows.length) return 'I don’t see a weight recorded for yesterday yet.';
    const latest = rows[0];
    return rows.length === 1
      ? `Yesterday’s recorded weight is ${number.format(latest.weightKg)} kg.`
      : `Yesterday has ${rows.length} recorded weigh-ins. The latest recorded weight is ${number.format(latest.weightKg)} kg; the earlier reading was ${number.format(rows[1].weightKg)} kg.`;
  }
  if (/\b(?:today'?s|today)\s+(?:weight|weigh-?in)\b/i.test(text) ||
      /\b(?:weight|weigh-?in)\b.*\b(?:already|logged|recorded)\b/i.test(text)) {
    const { entries } = await api('/api/personal/weight-history?' + new URLSearchParams({ date: today, zone }));
    const todays = entries.filter(entry => entry.localDate === today)
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
    if (!todays.length) return 'I don’t see a weight recorded for today yet.';
    const latest = todays[0];
    return todays.length === 1
      ? `Yes — today’s recorded weight is ${number.format(latest.weightKg)} kg.`
      : `Yes — today has ${todays.length} recorded weigh-ins. The latest recorded weight is ${number.format(latest.weightKg)} kg; the earlier reading was ${number.format(todays[1].weightKg)} kg.`;
  }
  return null;
}
