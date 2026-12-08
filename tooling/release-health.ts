/** One HTTP probe after a release. A probe passes only when the status is 200. */
export type HttpCheck = {
  name: string;
  status: number;
};

export type ReleaseHealthInput = {
  candidateId: string;
  previousReleaseId: string;
  checks: readonly HttpCheck[];
};

export type ReleaseHealthDecision = {
  healthy: boolean;
  /** Candidate when every probe passed. Previous release when any probe failed or none ran. */
  releaseId: string;
  failed: string[];
};

/**
 * Decide which release should stay live from probe results alone.
 * This does not install, request, or roll back anything.
 */
export function decideReleaseHealth(input: ReleaseHealthInput): ReleaseHealthDecision {
  const failed = input.checks.filter(check => check.status !== 200).map(check => check.name);
  if (input.checks.length > 0 && failed.length === 0) {
    return { healthy: true, releaseId: input.candidateId, failed: [] };
  }
  return { healthy: false, releaseId: input.previousReleaseId, failed };
}
