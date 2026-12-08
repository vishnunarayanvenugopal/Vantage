/** Number and date text shared by the chart drawings. */

/** 13:30 becomes 1:30 PM. Anything else is left unchanged. */
/** Stored dates are year-month-day. A filter can use either day or month first, with or without the year. */
export function searchText(value) {
  const text = String(value ?? '').trim().toLowerCase();
  const forms = new Set([text]);
  const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (day) {
    const year = day[1];
    const month = day[2];
    const date = day[3];
    const pairs = [[date, month], [String(Number(date)), String(Number(month))], [month, date], [String(Number(month)), String(Number(date))]];
    for (const [left, right] of pairs) {
      for (const mark of ['/', '-', '.']) {
        forms.add(`${left}${mark}${right}`);
        forms.add(`${left}${mark}${right}${mark}${year}`);
      }
    }
  }
  const monthOnly = /^(\d{4})-(\d{2})$/.exec(text);
  if (monthOnly) {
    forms.add(`${monthOnly[2]}/${monthOnly[1]}`);
    forms.add(`${Number(monthOnly[2])}/${monthOnly[1]}`);
  }
  return [...forms].join(' ');
}

export function clockText(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return '';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return '';
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 || 12;
  return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

export function formatValue(value, unit = '', format = '', options = {}) {
  if (value === null || value === undefined || value === '') return '—';
  const clock = clockText(value);
  if (clock) return clock;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    const unitStr = String(unit ?? '').trim();
    const isMinorUnit = unitStr === 'minorUnits'
      || /minor|paise|cents/i.test(unitStr)
      || (!unitStr && format === 'currency' && options?.minorUnits === true);
    const scaled = isMinorUnit ? numeric / 100 : numeric;
    if (/^[A-Z]{3}$/.test(unitStr)) {
      try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency: unitStr, maximumFractionDigits: 2 }).format(scaled);
      } catch {
        // Not an ISO 4217 currency code; format as standard unit below
      }
    }
    if (/^[₹$€£¥₩₪₫₱₦₴฿]$/.test(unitStr)) {
      const absText = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(Math.abs(scaled));
      return scaled < 0 ? `−${unitStr}${absText}` : `${unitStr}${absText}`;
    }
    if (isMinorUnit) {
      const currency = /cents/i.test(unitStr)
        ? 'USD'
        : (typeof options?.currency === 'string' && /^[A-Z]{3}$/.test(options.currency) ? options.currency : 'INR');
      try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(scaled);
      } catch {
        return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(scaled);
      }
    }
    if (format === 'currency') {
      if (typeof options?.currency === 'string' && /^[A-Z]{3}$/.test(options.currency)) {
        try {
          return new Intl.NumberFormat(undefined, { style: 'currency', currency: options.currency, maximumFractionDigits: 2 }).format(scaled);
        } catch {
          // Fallback below
        }
      }
      return new Intl.NumberFormat(undefined, {
        minimumFractionDigits: Number.isInteger(scaled) ? 0 : 2,
        maximumFractionDigits: 2
      }).format(scaled);
    }
    const text = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(numeric);
    return unitStr ? `${text} ${unitStr}` : text;
  }
  return String(value);
}

export function shortPeriod(value) {
  const text = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${text}T00:00:00Z`));
}

export function formatBarValue(value, component, row = {}) {
  return formatValue(value, component?.unit || '', component?.format || '', {
    currency: row?.currency,
    minorUnits: component?.options?.minorUnits === true
  });
}

export function emptyCopy(component, fallback) {
  const text = component?.options?.emptyText;
  return typeof text === 'string' && text.trim() ? text.trim() : fallback;
}

export function signed(amount, digits = 2) {
  if (!Number.isFinite(amount)) return '—';
  const body = new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(Math.abs(amount));
  if (amount > 0) return `+${body}`;
  if (amount < 0) return `−${body}`;
  return body;
}
