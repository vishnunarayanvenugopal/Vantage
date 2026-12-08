import { z } from 'zod';
export const modeSchema = z.enum(['light', 'dark', 'system']);
export const preferenceSchema = z.strictObject({ mode: modeSchema });
const operation = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O, semantics: string) => ({ input, output, contractVersion: 1 as const, semantics });
export const appearanceContracts = {
    'appearance.get': operation(z.strictObject({}), preferenceSchema, 'personal-appearance-preference-v1'),
    'appearance.set': operation(preferenceSchema, preferenceSchema, 'personal-appearance-preference-v1')
};
