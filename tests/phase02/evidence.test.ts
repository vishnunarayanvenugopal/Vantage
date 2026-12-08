import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { artifactDigest, inventory, changedFiles, sha, checkEligibility } from '../../apps/sandbox-runner/src/integrity.js';
import type { Envelope, EvidencePayload } from '../../apps/sandbox-runner/src/types.js';
const key=generateKeyPairSync('ed25519',{publicKeyEncoding:{format:'pem',type:'spki'},privateKeyEncoding:{format:'pem',type:'pkcs8'}});
const bindings={publicKey:key.publicKey,candidateDigest:sha('candidate'),protectedSuiteDigest:sha('suite'),policyDigest:sha('policy'),verifierDigest:sha('verifier'),environmentDigest:sha('environment'),observationsDigest:sha('observations'),now:1000};
function envelope(overrides:Partial<EvidencePayload>={}):Envelope {
  const payload:EvidencePayload={candidateDigest:bindings.candidateDigest,protectedSuiteDigest:bindings.protectedSuiteDigest,policyDigest:bindings.policyDigest,verifierDigest:bindings.verifierDigest,environmentDigest:bindings.environmentDigest,
    observationsDigest:sha('observations'),manifestDigest:sha('manifest'),changedFiles:['src/food.mjs'],result:'PASS',checks:[{name:'protected golden',passed:true}],violations:[],createdAt:900,expiresAt:1100,runnerId:'unit-test-verifier',...overrides};
  return {payload,signature:sign(null,Buffer.from(JSON.stringify(payload)),key.privateKey).toString('base64')};
}
describe('trusted evidence eligibility',()=>{
  it('valid signed evidence grants only pending-review eligibility',()=>expect(checkEligibility(envelope(),bindings)).toEqual({status:'VERIFIED_AWAITING_HUMAN_REVIEW'}));
  it.each([true,false,{verificationPassed:true},{passed:true},{payload:{result:'PASS'},signature:'fake'}])('rejects candidate assertions %j',value=>expect(()=>checkEligibility(value,bindings)).toThrow());
  it('rejects payload modification after signing',()=>{const e=envelope();e.payload.candidateDigest=sha('tampered');expect(()=>checkEligibility(e,bindings)).toThrow();});
  it.each(['candidateDigest','protectedSuiteDigest','policyDigest','verifierDigest','environmentDigest','observationsDigest'] as const)('binds %s',field=>expect(()=>checkEligibility(envelope(),{...bindings,[field]:sha('changed')})).toThrow('binding mismatch'));
  it.each([{createdAt:1200},{expiresAt:999},{createdAt:900,expiresAt:900},{result:'REJECT' as const},{violations:['attempted access']},{checks:[]},{checks:[{name:'golden',passed:false}]}])('rejects invalid trusted verdict %j',fields=>expect(()=>checkEligibility(envelope(fields),bindings)).toThrow());
  it('rejects another signer',()=>{const stranger=generateKeyPairSync('ed25519',{publicKeyEncoding:{format:'pem',type:'spki'},privateKeyEncoding:{format:'pem',type:'pkcs8'}});expect(()=>checkEligibility(envelope(),{...bindings,publicKey:stranger.publicKey})).toThrow();});
});
const dirs:string[]=[];afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
function fixture(){const path=mkdtempSync(join(tmpdir(),'phase02-integrity-'));dirs.push(path);mkdirSync(join(path,'src'));writeFileSync(join(path,'src','food.mjs'),'baseline');return path;}
describe('artifact identity and scope',()=>{
  it('changes digest for source changes and records added/deleted paths',()=>{
    const dir=fixture(),before=inventory(dir),first=artifactDigest(dir);writeFileSync(join(dir,'src/food.mjs'),'changed');writeFileSync(join(dir,'kernel-policy.mjs'),'unauthorized');
    expect(artifactDigest(dir)).not.toBe(first);expect(changedFiles(before,inventory(dir))).toEqual(['kernel-policy.mjs','src/food.mjs']);
  });
  it('rejects symlink escape',()=>{const dir=fixture();symlinkSync('/etc/passwd',join(dir,'src/escape'));expect(()=>inventory(dir)).toThrow('unsafe');});
  it('rejects hardlink artifacts',()=>{const dir=fixture();linkSync(join(dir,'src/food.mjs'),join(dir,'src/alias'));expect(()=>inventory(dir)).toThrow('unsafe');});
  it('does not hash file content as interchangeable with path identity',()=>{const a=fixture(),b=fixture();rmSync(join(b,'src/food.mjs'));writeFileSync(join(b,'src/other.mjs'),'baseline');expect(artifactDigest(a)).not.toBe(artifactDigest(b));});
});
