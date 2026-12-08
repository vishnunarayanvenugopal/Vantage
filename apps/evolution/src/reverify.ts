// Trusted operator recovery. Reuses exact generated source and performs fresh protected verification.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { z } from 'zod';
import { foodEntry } from '@life-os/health-contracts';
import { docker } from '../../health-web/src/local-db.js';
import { VerificationSession } from '../../builder/src/verification.js';
import { tasks } from '../../builder/src/tasks.js';
import { validatePatch } from '../../builder/src/contracts.js';
import { candidateImpact } from '../../builder/src/impact.js';
import { artifactDigest, checkEligibility } from '../../sandbox-runner/src/integrity.js';
import { evolutionSourceSnapshot } from './execute.js';
const id = z.string().uuid().parse(process.argv[2]);
const directory = join('evidence/phase-3', id);
const previous = JSON.parse(readFileSync(join(directory, 'outcome.json'), 'utf8'));
assert.equal(previous.status, 'UNAVAILABLE', 'only interrupted verification is recoverable here');
const patch = validatePatch(previous.attempts.at(-1).generation.text);
assert.equal(patch.action, 'patch');
const port = Number(docker('port', 'life-os-health-web-db', '5432/tcp').split(':').at(-1));
const credentials = JSON.parse(readFileSync('.phase-1-local/database.json', 'utf8'));
const pool = new Pool({ connectionString: `postgres://postgres:${credentials.owner}@127.0.0.1:${port}/postgres` });
const db = await pool.connect();
let locked = false, started = false;
async function event(status: string, message: string, result: unknown = null) {
    await db.query('INSERT INTO evolution_events(request_id,status,message,result) VALUES($1,$2,$3,$4)', [id, status, message, result === null ? null : JSON.stringify(result)]);
}
try {
    await db.query('SET ROLE health_evolution_worker');
    locked = (await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', ['evolution-job:' + id])).rows[0].acquired;
    assert(locked, 'another worker owns this job');
    const row = (await db.query("SELECT j.kind,(SELECT status FROM evolution_events WHERE request_id=j.id ORDER BY revision DESC LIMIT 1) AS status FROM evolution_requests j WHERE j.id=$1", [id])).rows[0];
    assert.equal(row.kind, 'extend');
    assert.equal(row.status, 'FAILED');
    await event('VERIFYING', 'Operator is re-verifying the exact generated candidate after repairing the impact inventory.');
    started = true;
    const archive = join(directory, 'reverify-' + Date.now());
    mkdirSync(archive, { recursive: true });
    const root = mkdtempSync(resolve('.phase-3-runs/reverify-'));
    const session = await VerificationSession.create(root, join(archive, 'trusted-snapshot'), 'governance/phase-0.4/protected-suite-kilograms.json');
    const impact = candidateImpact(evolutionSourceSnapshot(), patch.files.find(file => file.path === 'src/food.mjs')!.content);
    const verification = await session.verify(patch, tasks().find(task => task.id === 'kilograms')!.baseline, impact);
    writeFileSync(join(archive, 'verification.json'), JSON.stringify(verification, null, 2) + '\n');
    assert.equal(verification.status, 'VERIFIED_AWAITING_HUMAN_REVIEW');
    checkEligibility(verification.envelope, { ...verification.trust, candidateDigest: artifactDigest(verification.candidate) });
    const observed = verification.observations.find(o => (o.input as {
        text: string;
    }).text.includes('kg') && o.run.exitCode === 0 && JSON.parse(o.run.stdout).kind === 'result')!;
    const preview = foodEntry.parse(JSON.parse(observed.run.stdout).value);
    const result = { artifactDigest: verification.artifactDigest, preview, evidence: archive, releaseState: 'AWAITING_REVIEW', checksPassed: verification.envelope.payload.checks.filter(check => check.passed).length, verifiedAt: verification.envelope.payload.createdAt, verificationExpiresAt: verification.envelope.payload.expiresAt };
    await event('REVIEW_READY', 'The original AI candidate passed fresh protected verification. Preview ready; release review is required.', result);
    writeFileSync(join(archive, 'receipt.json'), JSON.stringify({ status: 'PASS', newModelRequests: 0, operatorRecovery: true, result }, null, 2) + '\n');
    console.log(JSON.stringify({ status: 'PASS', requestId: id, digest: result.artifactDigest, preview: preview.snapshot, checks: result.checksPassed, newModelRequests: 0 }));
}
catch (error) {
    if (started)
        await event('FAILED', 'Operator re-verification did not complete. Review the retained evidence.');
    throw error;
}
finally {
    if (locked)
        await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', ['evolution-job:' + id]);
    db.release();
    await pool.end();
}
