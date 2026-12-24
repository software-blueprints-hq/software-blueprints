import nightlyResults from '../data/verificationResults.json';

/** The `verification` block of a catalog entry (src/data/catalog.json). */
export interface Verification {
  runtime: string;
  docker: string;
  testSuite: string;
  /** The suite runs in CI on every push. scripts/test-cli.js checks this against RUNNABLE_SUITES. */
  ciSuite?: boolean;
  lastVerified?: string;
  /** The Docker stack is part of the nightly run. */
  compose?: { profile: string; service: string };
}

interface NightlyResult {
  status: 'passed' | 'failed' | 'timed_out';
  checks: number | null;
  lastRun: string;
  lastPassed: string | null;
  runUrl: string | null;
}

export type VerificationState = 'passed' | 'failed' | 'ci' | 'unrecorded';

export interface VerificationStatus {
  state: VerificationState;
  label: string;
  runUrl?: string;
}

// Written by .github/workflows/nightly-verify.yml (scripts/merge-verification.js).
export const NIGHTLY = nightlyResults as Record<string, NightlyResult>;

export const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The only place a blueprint's test status is decided. Green needs a recorded nightly pass. */
export function verificationStatus(id: string, v: Verification): VerificationStatus {
  const r = v.compose ? NIGHTLY[id] : undefined;
  if (r) {
    const runUrl = r.runUrl ?? undefined;
    if (r.status === 'passed') {
      return { state: 'passed', label: `Nightly Docker run passed${r.checks ? ` · ${r.checks} checks` : ''} · ${day(r.lastRun)}`, runUrl };
    }
    const last = r.lastPassed ? `last passed ${day(r.lastPassed)}` : 'never passed';
    return { state: 'failed', label: `Nightly Docker run ${r.status === 'timed_out' ? 'timed out' : 'failed'} · ${day(r.lastRun)} (${last})`, runUrl };
  }
  if (v.ciSuite) {
    return { state: 'ci', label: v.compose ? 'Tests run in CI on every push · nightly Docker run awaiting its first result' : 'Tests run in CI on every push' };
  }
  return { state: 'unrecorded', label: 'No recorded test run' };
}
