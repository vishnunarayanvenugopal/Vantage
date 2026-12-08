import { z } from 'zod';
export const requestInput = z.strictObject({
    request: z.string().trim().min(3).max(300),
    idempotencyKey: z.string().uuid()
});
export const jobSchema = z.strictObject({
    id: z.string().uuid(), request: z.string(), kind: z.enum(['compose', 'extend', 'platform-review', 'clarify']),
    status: z.enum(['QUEUED', 'BUILDING', 'VERIFYING', 'REVIEW_READY', 'PREVIEW_READY', 'NEEDS_REVIEW', 'CLARIFY', 'FAILED']),
    message: z.string(), result: z.record(z.string(), z.unknown()).nullable(), acknowledged: z.boolean()
});
const op = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O, semantics: string) => ({ input, output, semantics, contractVersion: 1 as const });
export const evolutionContracts = {
    'evolution.request': op(requestInput, jobSchema, 'personal-bounded-feature-request-v1'),
    'evolution.list': op(z.strictObject({}), z.array(jobSchema), 'personal-feature-status-v1'),
    'evolution.get': op(z.strictObject({ id: z.string().uuid() }), jobSchema.nullable(), 'personal-feature-status-v1'),
    'evolution.ack': op(z.strictObject({ id: z.string().uuid() }), z.strictObject({ acknowledged: z.literal(true) }), 'personal-feature-notification-ack-v1')
};
export type Job = z.infer<typeof jobSchema>;
export function classify(request: string): Pick<Job, 'kind' | 'status' | 'message'> {
    const text = request.toLowerCase();
    if (/kernel|permission|credential|secret|cookie|sign.?out|login|auth|upload|https?:|medical|diagnos/.test(text))
        return { kind: 'platform-review', status: 'NEEDS_REVIEW', message: 'This request needs a platform or permission review. The Builder has not run.' };
    if (/^(?:please )?(?:support|add(?: support for)?|accept)\s+(?:kg|kilograms?)\s+raw\s+chicken[.!]?$/.test(text))
        return { kind: 'extend', status: 'QUEUED', message: 'Queued a bounded Food grammar build. Verification and release review follow.' };
    if (/^(?:show |make |add )?(?:a )?weekly review[.!]?$/.test(text))
        return { kind: 'compose', status: 'PREVIEW_READY', message: 'Weekly Review uses existing approved pieces. Preview it through the overview composer; save it if useful.' };
    return { kind: 'clarify', status: 'CLARIFY', message: 'This lab can build support for kg raw chicken, resolve Weekly Review, or record a platform-review request. Describe another feature for scope review.' };
}
