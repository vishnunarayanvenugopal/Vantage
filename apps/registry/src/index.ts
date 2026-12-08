import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { descriptorSchema } from '../../../packages/lego-descriptors/src/index.js';
import { candidateDigest, candidateSchema, sha256, signedEvidenceSchema } from '../../phase2-builder/src/contracts.js';
import { verifySignedEvidencePinned, type TrustedVerifierKey } from '../../phase2-builder/src/trusted.js';
import { descriptorCatalog } from '../../health-web/src/descriptor-catalog.js';
import { descriptorRegistry } from '../../phase2-builder/src/registry.js';
import semver from 'semver';

export interface RegistrationRequest {
  jobId: string;
  contractId: string;
  reviewerId: string;
  trustedVerifier: TrustedVerifierKey;
}

export async function registerLego(pool: Pool, input: RegistrationRequest): Promise<{ id: string; state: string }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE lego_registry_registrar');
    const result = await client.query(
      `SELECT j.status, a.id AS artifact_id, a.artifact_digest, a.manifest, a.manifest_digest, a.publication_state,
              t.candidate, t.descriptor, c.id AS contract_id, c.descriptor_digest AS contract_descriptor_digest,
              c.artifact_digest AS contract_artifact_digest, c.provides, c.requires
       FROM agent_jobs j JOIN phase2_tasks t ON t.job_id=j.id
       JOIN agent_artifacts a ON a.job_id=j.id
       JOIN lego_contracts c ON c.id=$2 WHERE j.id=$1 ORDER BY a.created_at DESC LIMIT 1`,
      [input.jobId, input.contractId]
    );
    if (!result.rowCount) throw new Error('verified candidate or contract missing');
    const row = result.rows[0]!;
    const candidate = candidateSchema.parse(row.candidate);
    const descriptor = descriptorSchema.parse(row.descriptor);
    const signed = signedEvidenceSchema.parse(row.manifest);
    if (descriptor.effects.egress.length || descriptor.effects.secrets.length || descriptor.effects.subprocesses ||
        descriptor.governance.publicationDefault !== 'off') throw new Error('descriptor exceeds registry policy');
    if (sha256(candidate.descriptor) !== sha256(descriptor)) throw new Error('candidate descriptor binding invalid');
    const declaredDependencies = descriptor.interfaces.dependencies.map(item => item.id).sort();
    const contractDependencies = [...row.requires].sort();
    if (JSON.stringify(declaredDependencies) !== JSON.stringify(contractDependencies) ||
        row.provides.length !== 1 || row.provides[0] !== (descriptor.action?.capability ?? descriptor.identity.id)) {
      throw new Error('capability declaration disagrees with descriptor');
    }
    const catalogue = descriptorRegistry();
    const baseline = new Set(descriptorCatalog().map(item => item.identity.id));
    baseline.add('health.weight.series');
    for (const dependency of descriptor.interfaces.dependencies) {
      if (!catalogue.some(item => item.identity.id === dependency.id && semver.satisfies(item.identity.version,dependency.range))) {
        throw new Error(`unknown or incompatible dependency ${dependency.id}`);
      }
      if (dependency.id === descriptor.identity.id) throw new Error('self dependency');
      if (baseline.has(dependency.id)) continue;
      const registered = await client.query(
        `SELECT version FROM lego_registry WHERE lego_id=$1 AND lifecycle_state='AVAILABLE_DISABLED'`,
        [dependency.id]
      );
      if (!registered.rows.some(item=>semver.satisfies(item.version as string,dependency.range))) {
        throw new Error(`unregistered dependency ${dependency.id}`);
      }
    }
    const checked = verifySignedEvidencePinned(signed, input.trustedVerifier);
    const digest = sha256(descriptor);
    if (!checked.ok || row.status !== 'REVIEW_READY' || row.publication_state !== 'absent' ||
        Date.parse(signed.evidence.expiresAt) <= Date.now() || !signed.evidence.passed ||
        signed.evidence.taskId !== input.jobId || signed.evidence.candidateDigest !== candidateDigest(candidate) ||
        signed.evidence.descriptorDigest !== digest || row.artifact_digest !== candidateDigest(candidate) ||
        row.manifest_digest !== sha256(signed) || row.contract_descriptor_digest !== digest ||
        row.contract_artifact_digest !== row.artifact_digest) throw new Error('candidate evidence binding invalid');
    const approval = await client.query(
      `SELECT d.id AS approval_id, d.reviewer_id, d.decision, d.nonce AS decision_nonce,
              d.descriptor_digest AS decision_descriptor_digest, d.artifact_digest AS decision_artifact_digest,
              d.manifest_digest AS decision_manifest_digest,
              q.id AS request_id, q.nonce, q.expires_at, q.descriptor_digest, q.artifact_digest,
              q.manifest_digest, q.job_id, q.contract_id
       FROM lego_registry_approval_decisions d
       JOIN lego_registry_approval_requests q ON q.id=d.request_id
       WHERE q.job_id=$1 AND q.contract_id=$2 AND d.reviewer_id=$3
       ORDER BY d.created_at DESC LIMIT 1`, [input.jobId, input.contractId, input.reviewerId]
    );
    if (!approval.rowCount) throw new Error('human approval missing');
    const decision = approval.rows[0]!;
    if (decision.decision !== 'APPROVED' || Date.parse(decision.expires_at) <= Date.now() ||
        decision.nonce !== decision.decision_nonce || decision.descriptor_digest !== digest ||
        decision.artifact_digest !== row.artifact_digest || decision.manifest_digest !== row.manifest_digest ||
        decision.decision_descriptor_digest !== digest || decision.decision_artifact_digest !== row.artifact_digest ||
        decision.decision_manifest_digest !== row.manifest_digest) throw new Error('approval binding invalid');
    const control = await client.query('SELECT state FROM lego_registry_control WHERE singleton');
    if (control.rows[0]?.state !== 'ACTIVE') throw new Error('registry rolled back');
    const id = randomUUID();
    const metadata = {
      taskId: input.jobId, verifierKeyId: signed.keyId,
      evidenceLocation: `synthetic:agent_artifacts/${row.artifact_id as string}`,
      kernelRange: '1', contractRange: '1', schemaRange: '1',
      reads: descriptor.effects.reads, writes: descriptor.effects.writes,
      network: descriptor.effects.egress, secrets: descriptor.effects.secrets,
      subprocesses: [] as string[]
    };
    const contentHash = sha256({ descriptor: digest, artifact: row.artifact_digest, manifest: row.manifest_digest,
      contract: input.contractId, provides: row.provides, requires: row.requires, metadata });
    await client.query(
      `INSERT INTO lego_registry (id,lego_id,version,kind,descriptor_digest,artifact_digest,manifest_digest,
       job_id,task_id,verifier_key_id,evidence_location,kernel_range,contract_range,schema_range,
       data_read_scopes,data_write_scopes,network_scopes,secret_scopes,subprocess_scopes,
       approval_id,contract_id,content_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [id,descriptor.identity.id,descriptor.identity.version,descriptor.identity.kind,digest,row.artifact_digest,
        row.manifest_digest,input.jobId,metadata.taskId,metadata.verifierKeyId,metadata.evidenceLocation,
        metadata.kernelRange,metadata.contractRange,metadata.schemaRange,metadata.reads,metadata.writes,
        metadata.network,metadata.secrets,metadata.subprocesses,decision.approval_id,input.contractId,contentHash]
    );
    await client.query('INSERT INTO lego_registry_approval_consumptions (approval_id,registry_id) VALUES ($1,$2)',
      [decision.approval_id,id]);
    await client.query('INSERT INTO lego_registry_events (id,registry_id,event) VALUES ($1,$2,$3)',
      [randomUUID(),id,'REGISTERED']);
    await client.query('COMMIT');
    return { id, state: 'AVAILABLE_DISABLED' };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function listRegistry(pool: Pool) {
  const result = await pool.query('SELECT * FROM lego_registry_public ORDER BY lego_id,version');
  return result.rows;
}
