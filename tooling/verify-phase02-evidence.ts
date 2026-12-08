import { readFileSync } from 'node:fs';
import { verify } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { artifactDigest, sha } from '../apps/sandbox-runner/src/integrity.js';
import type { Envelope, Observation } from '../apps/sandbox-runner/src/types.js';
const dir=process.argv[2]??'evidence/phase-0.2',summary=JSON.parse(readFileSync(join(dir,'summary.json'),'utf8')) as {environment:unknown;results:{scenario:string;verification:string}[]};
const publicKey=readFileSync(join(dir,'public-key.pem'),'utf8');
for(const result of summary.results){
  const report=JSON.parse(readFileSync(join(dir,`${result.scenario}.json`),'utf8')) as {envelope:Envelope;observations:Observation[]};
  const {payload,signature}=report.envelope;
  assert(verify(null,Buffer.from(JSON.stringify(payload)),publicKey,Buffer.from(signature,'base64')),'invalid signature');
  assert.equal(payload.candidateDigest,artifactDigest(join(dir,'candidates',result.scenario)));
  assert.equal(payload.protectedSuiteDigest,sha(readFileSync(join(dir,'trusted-snapshot/protected-suite.json'))));
  assert.equal(payload.policyDigest,sha(readFileSync(join(dir,'trusted-snapshot/policy.json'))));
  assert.equal(payload.verifierDigest,sha(readFileSync(join(dir,'trusted-snapshot/verifier.mjs'))));
  assert.equal(payload.environmentDigest,sha(JSON.stringify(summary.environment)));
  assert.equal(payload.observationsDigest,sha(JSON.stringify(report.observations)));
  assert.equal(payload.result,result.verification);
}
console.log(JSON.stringify({signedRecordsValidated:summary.results.length,publicKeyFingerprint:sha(publicKey),note:'Historical signature/digest validation only. Expired evidence cannot grant new eligibility; trust anchor itself requires human review.'},null,2));
