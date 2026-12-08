import { z } from 'zod';

/**
 * Bounded composition between two separately readable measures. The two
 * measures keep their own units and aggregation rules. This module never adds
 * them, never invents a combined scalar, and never reads either source until
 * the destination policy has approved the comparison.
 */

export const combinedInputSchema = z.strictObject({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a calendar month such as 2026-11.'),
  months: z.union([z.literal(2), z.literal(3), z.literal(6)]),
  timeZone: z.string().min(1),
  mode: z.enum(['compare', 'total'])
});

export type CombinedInput = z.infer<typeof combinedInputSchema>;

export type CombinedDenialCode = 'unit-mismatch' | 'destination-denied' | 'period-mismatch' | 'invalid-request';

export class CombinedDenial extends Error {
  readonly code: CombinedDenialCode;
  readonly destination: string;
  readonly purpose: string;
  readonly rule: string;
  constructor(code: CombinedDenialCode, message: string, destination: string, purpose: string, rule: string) {
    super(message);
    this.name = 'CombinedDenial';
    this.code = code;
    this.destination = destination;
    this.purpose = purpose;
    this.rule = rule;
  }
}

export type DestinationPolicy = {
  id: string;
  approvedDestinations: readonly string[];
  allows(destination: string, purpose: string): boolean;
};

export const defaultDestinationPolicy: DestinationPolicy = {
  id: 'combined-first-page-only-v1',
  approvedDestinations: ['first-page'],
  allows: (destination, purpose) => destination === 'first-page' && purpose === 'compare-spending-and-weight'
};

export type SpendMonth = {
  month: string;
  currency: string;
  minorUnits: number | null;
  majorUnits: number | null;
  coverage: 'complete' | 'unavailable';
};

export type SpendMeasure = {
  kind: 'finance.net-recorded-spend';
  unit: 'currency';
  months: SpendMonth[];
  sourceRevision: string;
};

export type WeightMonth = {
  month: string;
  averageKg: number | null;
  observedDays: number;
  measurementCount: number;
  coverage: 'observed' | 'unavailable';
  dailyMeans: { date: string; meanKg: number; measurements: number }[];
};

export type WeightMeasure = {
  kind: 'health.mean-observed-daily-weight';
  unit: 'kg';
  months: WeightMonth[];
  sourceRevision: string;
};

export type CombinedResult = {
  kind: 'combined.spend-weight.compare';
  owner: string | null;
  destination: string;
  purpose: string;
  month: string;
  months: number;
  timeZone: string;
  spend: SpendMeasure;
  weight: WeightMeasure;
  limitations: string[];
  trace: { step: string; capability: string; destination: string; purpose: string; policy: string }[];
};

export type CombinedDependencies = {
  readSpend: (input: CombinedInput) => Promise<SpendMeasure>;
  readWeight: (input: CombinedInput) => Promise<WeightMeasure>;
};

export async function compareSpendAndWeight(
  rawInput: unknown,
  destination: string,
  purpose: string,
  policy: DestinationPolicy,
  dependencies: CombinedDependencies
): Promise<CombinedResult> {
  const input = combinedInputSchema.parse(rawInput);
  if (input.mode === 'total') {
    throw new CombinedDenial(
      'unit-mismatch',
      'Currency and kilograms cannot be added into one total. Keep the two measures separate.',
      destination,
      purpose,
      'combined-total-is-not-a-meaningful-scalar'
    );
  }
  if (!policy.allows(destination, purpose)) {
    throw new CombinedDenial(
      'destination-denied',
      'The combined Finance and Weight destination is not approved for this purpose.',
      destination,
      purpose,
      policy.id
    );
  }
  const spend = await dependencies.readSpend(input);
  const weight = await dependencies.readWeight(input);
  const spendMonths = spend.months.map(row => row.month);
  const weightMonths = weight.months.map(row => row.month);
  if (spendMonths.length !== weightMonths.length || spendMonths.some((month, index) => month !== weightMonths[index])) {
    throw new CombinedDenial(
      'period-mismatch',
      'The Finance and Weight measures did not resolve to the same calendar months.',
      destination,
      purpose,
      'typed-period-alignment'
    );
  }
  return {
    kind: 'combined.spend-weight.compare',
    owner: null,
    destination,
    purpose,
    month: input.month,
    months: input.months,
    timeZone: input.timeZone,
    spend,
    weight,
    limitations: [
      'Spending and Weight are shown side by side with separate units; they are not added.',
      'No causal relationship between spending and weight is claimed.',
      'Weight is the mean of observed daily means; missing days remain unknown.'
    ],
    trace: [
      { step: 'spend', capability: 'finance.spend.summary', destination, purpose, policy: policy.id },
      { step: 'weight', capability: 'weight.monthly-average', destination, purpose, policy: policy.id }
    ]
  };
}
