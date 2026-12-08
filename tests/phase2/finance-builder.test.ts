import { describe, expect, it } from 'vitest';
import { buildPhase2Envelope } from '../../apps/phase2-builder/src/ar1a-adapter.js';
import { buildCandidate } from '../../apps/phase2-builder/src/candidates.js';
import { candidateDigest, sha256 } from '../../apps/phase2-builder/src/contracts.js';
import { syntheticRefundSpendRows, syntheticSpendRows } from '../../apps/phase2-builder/src/finance-candidates.js';
import { authorizedReads, descriptorRegistry, knownCapabilities } from '../../apps/phase2-builder/src/registry.js';
import { goldenSpendConcentration, verifyCandidate, verifyCandidateAsync } from '../../apps/phase2-builder/src/verifier.js';
import { inferBuildPlan, validateBuildPlan } from '../../apps/health-web/src/build-plan.js';
import { createComposerAgent } from '../../apps/health-web/src/composer-agent.js';

const taskId = '33333333-3333-4333-8333-333333333333';
const context = (kind: 'BUILD_BACKEND_LEGO_V1' | 'BUILD_UI_LEGO_V1' | 'BUILD_COMPOSITE_V1') => ({
  envelope: buildPhase2Envelope(taskId, kind, 'Review monthly spending concentration', undefined, undefined, 'finance-concentration'),
  registry: descriptorRegistry(), authorizedReads: authorizedReads(), capabilities: knownCapabilities()
});

describe('Phase 6 finance LEGO family', () => {
  it('plans three bounded jobs and rejects a client-edited recipe', () => {
    const plan = inferBuildPlan('Show spending concentration and top category share');
    expect(plan.recipeId).toBe('finance-concentration');
    expect(plan.jobs.map(job => job.role)).toEqual(['backend', 'ui', 'composite']);
    expect(() => validateBuildPlan({ ...plan, requestedCapability: 'kernel.admin' })).toThrow();
  });

  it('keeps the existing Finance page usable while identifying the missing enhancement', async () => {
    const result = await createComposerAgent(null)({ request: 'Show spending concentration and top category share', current: {
      schemaVersion: 1, title: 'Weight workspace', queries: [],
      components: [{ id: 'heading', lego: 'ui.heading@1', text: 'Weight workspace', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } }]
    } });
    expect(result.status).toBe('preview');
    expect(result.pageSpec.queries.some(query => query.source === 'finance.spend.monthly-summary@1')).toBe(true);
    expect(result.pageSpec.components.some(component => component.lego === 'ui.bar-chart@1')).toBe(true);
    expect(result.gaps.some(gap => gap.buildRecipeId === 'finance-concentration')).toBe(true);
    expect(result.gaps.some(gap => gap.kind === 'permission-required')).toBe(false);
  });

  it('keeps INR and USD separate and reconciles top share', () => {
    const result = goldenSpendConcentration(syntheticSpendRows);
    expect(result.map(group => [group.currency, group.totalMinorUnits, group.topCategory, group.topShare]))
      .toEqual([['INR', 90000, 'Housing', 0.5556], ['USD', 3000, 'Books', 1]]);
    const refunded = goldenSpendConcentration(syntheticRefundSpendRows);
    expect(refunded[0]).toMatchObject({ totalMinorUnits: 45000, concentrationBaseMinorUnits: 50000, topCategory: 'Housing', topShare: 1 });
  });

  it('verifies backend, UI and composite descriptors without publication', () => {
    for (const kind of ['BUILD_BACKEND_LEGO_V1', 'BUILD_UI_LEGO_V1', 'BUILD_COMPOSITE_V1'] as const) {
      const result = verifyCandidate(buildCandidate(kind, 'finance-concentration'), context(kind));
      expect(result.rejection).toBeNull();
      expect(result.passed).toBe(true);
    }
  });

  it('rejects an undeclared finance field in the UI render binding', () => {
    const candidate = buildCandidate('BUILD_UI_LEGO_V1', 'finance-concentration');
    const file = candidate.files.find(item => item.path.endsWith('.render.json'))!;
    file.content = file.content.replace('summary[].topShare', 'summary[].accountPassword');
    file.digest = sha256(file.content);
    candidate.artifactDigest = candidateDigest(candidate);
    const result = verifyCandidate(candidate, context('BUILD_UI_LEGO_V1'));
    expect(result.passed).toBe(false);
    expect(result.checks.find(check => check.id === 'ui-unknown-binding')?.passed).toBe(false);
  });

  it('rejects candidate-controlled easy UI fixture input', () => {
    const candidate = buildCandidate('BUILD_UI_LEGO_V1', 'finance-concentration');
    candidate.fixtures[0]!.input = [];
    candidate.fixtures[0]!.expected = [];
    candidate.artifactDigest = candidateDigest(candidate);
    const result = verifyCandidate(candidate, context('BUILD_UI_LEGO_V1'));
    expect(result.passed).toBe(false);
    expect(result.checks.find(check => check.id === 'ui-protected-input')?.passed).toBe(false);
  });

  it('rejects wrong backend source even when candidate fixtures remain correct', async () => {
    const candidate = buildCandidate('BUILD_BACKEND_LEGO_V1', 'finance-concentration');
    const source = candidate.files.find(item => item.path.endsWith('.js'))!;
    source.content = 'export function computeSpendConcentration(rows) { return rows.map(row => ({currency:row.currency,totalMinorUnits:row.minorUnits,topCategory:row.category,topShare:1,categories:[row]})); }';
    source.digest = sha256(source.content);
    candidate.artifactDigest = candidateDigest(candidate);
    const result = await verifyCandidateAsync(candidate, context('BUILD_BACKEND_LEGO_V1'));
    expect(result.passed).toBe(false);
    expect(result.checks.find(check => check.id === 'backend-execution')?.passed).toBe(false);
  }, 30_000);

  it('runs protected backend inputs even when a candidate supplies no fixtures', async () => {
    const candidate = buildCandidate('BUILD_BACKEND_LEGO_V1', 'finance-concentration');
    const source = candidate.files.find(item => item.path.endsWith('.js'))!;
    source.content = 'export function computeSpendConcentration() { return []; }';
    source.digest = sha256(source.content);
    candidate.fixtures = [];
    candidate.artifactDigest = candidateDigest(candidate);
    const result = await verifyCandidateAsync(candidate, context('BUILD_BACKEND_LEGO_V1'));
    expect(result.passed).toBe(false);
    expect(result.checks.find(check => check.id === 'backend-execution')?.passed).toBe(false);
  }, 30_000);
});
