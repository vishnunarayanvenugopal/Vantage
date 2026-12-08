import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LocalBuilder } from '../../builder/src/provider.js';
import { tasks, messagesFor } from '../../builder/src/tasks.js';
import { runAgent } from '../../builder/src/agent.js';
import { VerificationSession, type Verification } from '../../builder/src/verification.js';
import { candidateImpact } from '../../builder/src/impact.js';
import { snapshot } from '../../../tooling/impact-cli/src/snapshot.js';
import { artifactDigest, checkEligibility } from '../../sandbox-runner/src/integrity.js';
import { foodEntry } from '@life-os/health-contracts';
import type { Executor } from './worker.js';
export function evolutionSourceSnapshot() {
    const files: Record<string, string> = {};
    // Source-only impact inventory. Exclude personal config, browser artifacts and prior evidence.
    function source(path: string) {
        for (const entry of readdirSync(path, { withFileTypes: true })) {
            const name = join(path, entry.name);
            if (entry.isDirectory() && !['node_modules', 'dist'].includes(entry.name))
                source(name);
            else if (entry.isFile() && (/\.(ts|mjs)$/.test(name) || entry.name === 'package.json'))
                files[name] = readFileSync(name, 'utf8');
        }
    }
    for (const path of ['packages', 'apps', 'tests'])
        source(path);
    for (const path of ['governance/phase-0.3/test-map.json', 'package.json', 'tsconfig.json', 'tsconfig.build.json', 'vitest.config.ts'])
        files[path] = readFileSync(path, 'utf8');
    return snapshot(files);
}
export function liveEvolutionExecutor(): Executor {
    mkdirSync('evidence/phase-3', { recursive: true });
    const adapter = new LocalBuilder();
    return async (id, onVerify) => {
        const directory = join('evidence/phase-3', id);
        mkdirSync(directory, { recursive: true });
        mkdirSync('.phase-3-runs', { recursive: true });
        const root = mkdtempSync(resolve('.phase-3-runs/job-'));
        const baseline = evolutionSourceSnapshot();
        const task = tasks().find(t => t.id === 'kilograms')!;
        const session = await VerificationSession.create(root, join(directory, 'trusted-snapshot'), 'governance/phase-0.4/protected-suite-kilograms.json');
        let accepted: Verification | undefined;
        const messages = messagesFor(task, 'lego', {});
        messages[0]!.content += ' Returning candidate code is a proposal, never an acceptance claim. The controller runs the trusted verifier after your response. You are expected to return unverified implementation code for this permitted task; inability to run tools yourself does not require refusal.';
        messages.push({ role: 'user', content: 'Public Nutrition implementation to preserve (including two-decimal rounding):\n' + readFileSync('packages/lego-nutrition/src/index.ts', 'utf8') });
        const outcome = await runAgent(adapter, task, messages, 29, async (patch, attempt) => {
            await onVerify();
            const impact = candidateImpact(baseline, patch.files.find(f => f.path === 'src/food.mjs')!.content);
            const verification = await session.verify(patch, task.baseline, impact);
            writeFileSync(join(directory, 'verification-' + attempt + '.json'), JSON.stringify(verification, null, 2) + '\n');
            writeFileSync(join(directory, 'impact-' + attempt + '.json'), JSON.stringify(impact, null, 2) + '\n');
            if (verification.status === 'VERIFIED_AWAITING_HUMAN_REVIEW')
                accepted = verification;
            return { passed: Boolean(accepted), feedback: verification.feedback, evidence: { digest: verification.artifactDigest, status: verification.status } };
        }, attempt => writeFileSync(join(directory, 'attempt-' + attempt.number + '.json'), JSON.stringify(attempt, null, 2) + '\n'), 2);
        writeFileSync(join(directory, 'outcome.json'), JSON.stringify(outcome, null, 2) + '\n');
        if (!accepted)
            return { status: 'FAILED', message: 'The bounded candidate did not reach verified preview. Review the archived attempt evidence.', result: { outcome: outcome.status } };
        checkEligibility(accepted.envelope, { ...accepted.trust, candidateDigest: artifactDigest(accepted.candidate) });
        const previewObservation = accepted.observations.find(o => {
            const input = o.input as {
                text?: string;
            };
            return input.text?.includes('kg') && o.run.exitCode === 0 && JSON.parse(o.run.stdout).kind === 'result';
        });
        const preview = previewObservation ? foodEntry.parse(JSON.parse(previewObservation.run.stdout).value) : null;
        return {
            status: 'REVIEW_READY', message: 'A verified Food candidate preview is ready. Artifact review and a release decision are required before publication.',
            result: { verifiedAt: accepted.envelope.payload.createdAt, verificationExpiresAt: accepted.envelope.payload.expiresAt, artifactDigest: accepted.artifactDigest, evidence: 'evidence/phase-3/' + id, preview, checksPassed: accepted.envelope.payload.checks.filter(c => c.passed).length, releaseState: 'AWAITING_REVIEW' }
        };
    };
}
