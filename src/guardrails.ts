import { asObject } from './boat.ts';

export const MAX_SPIKE_STARTS = 10;
export const MAX_CONCURRENT = 2;
export const MAX_TTL_SECONDS = 900;
export const COMPUTE_BUDGET_SECONDS = 9000; // raised with owner approval 2026-12-14 after parallel-session contention cleared; still 10% of the 90000s trial budget
export const SOURCE_TTL_SECONDS = 900;
export const FORK_TTL_SECONDS = 240;

export type StartWindow = {
  limit: number | null;
  remaining: number | null;
  used: number | null;
};

export type LimitsSnapshot = {
  raw: Record<string, unknown>;
  activeSandboxes: number | null;
  canStart: boolean | null;
  smallAvailable: boolean;
  smallUnavailableReason: string | null;
  starts: {
    day: StartWindow;
    hour: StartWindow;
    minute: StartWindow;
    unlimited: boolean;
  };
  trialComputeUsedSeconds: number | null;
  creditUsedSeconds: number | null;
  trialComputeCapSeconds: number | null;
};

export type ArmPlan = {
  runningFork: boolean;
  exactComparison: boolean;
  requiredStarts: number;
  plannedStarts: number;
  worstCaseComputeSeconds: number;
  reasons: string[];
};

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function windowOrNull(value: unknown): StartWindow {
  const object = asObject(value);
  return {
    limit: numberOrNull(object?.limit),
    remaining: numberOrNull(object?.remaining),
    used: numberOrNull(object?.used),
  };
}

export function normalizeLimits(stdout: string): LimitsSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const raw = asObject(parsed);
  if (!raw) return null;
  const machineTypes = Array.isArray(raw.machineTypes) ? raw.machineTypes : [];
  const small = machineTypes.map(asObject).find((entry) => entry?.type === 'small');
  const starts = asObject(raw.starts);
  return {
    raw,
    activeSandboxes: numberOrNull(raw.activeSandboxes),
    canStart: typeof raw.canStart === 'boolean' ? raw.canStart : null,
    smallAvailable: small?.available === true,
    smallUnavailableReason: typeof small?.reason === 'string' ? small.reason : null,
    starts: {
      day: windowOrNull(starts?.day),
      hour: windowOrNull(starts?.hour),
      minute: windowOrNull(starts?.minute),
      unlimited: starts?.unlimited === true,
    },
    trialComputeUsedSeconds: numberOrNull(raw.trialComputeUsedSeconds),
    creditUsedSeconds: numberOrNull(raw.creditUsedSeconds),
    trialComputeCapSeconds: numberOrNull(raw.trialComputeCapSeconds),
  };
}

export function buildArmPlan(limits: LimitsSnapshot): ArmPlan {
  const dayRemaining = limits.starts.day.remaining;
  const hourRemaining = limits.starts.hour.remaining;
  const startsRemaining = [dayRemaining, hourRemaining]
    .filter((value): value is number => value != null)
    .reduce((minimum, value) => Math.min(minimum, value), Number.POSITIVE_INFINITY);
  const boundedRemaining = Number.isFinite(startsRemaining) ? startsRemaining : MAX_SPIKE_STARTS;
  const requiredStarts = 4;
  const runningForkWorstCaseStarts = 3;
  const exactComparisonStarts = 2;
  const runningFork = boundedRemaining >= requiredStarts + runningForkWorstCaseStarts;
  const exactComparison = boundedRemaining >= requiredStarts + runningForkWorstCaseStarts + exactComparisonStarts;
  const plannedStarts = requiredStarts + (runningFork ? runningForkWorstCaseStarts : 0) + (exactComparison ? exactComparisonStarts : 0);
  const worstCaseComputeSeconds =
    SOURCE_TTL_SECONDS +
    FORK_TTL_SECONDS +
    (runningFork ? runningForkWorstCaseStarts * FORK_TTL_SECONDS : 0) +
    (exactComparison ? SOURCE_TTL_SECONDS + FORK_TTL_SECONDS : 0);
  const reasons = [];
  if (!runningFork) reasons.push('running fork disabled: fewer than seven starts remain in account windows');
  if (!exactComparison) reasons.push('exact comparison disabled: fewer than nine starts remain in account windows');
  return { runningFork, exactComparison, requiredStarts, plannedStarts, worstCaseComputeSeconds, reasons };
}

export function evaluatePreflight(limits: LimitsSnapshot, plan: ArmPlan): string[] {
  const issues: string[] = [];
  if (limits.canStart === false) issues.push('boat reports canStart=false');
  if (!limits.smallAvailable) issues.push(`small machine unavailable${limits.smallUnavailableReason ? `: ${limits.smallUnavailableReason}` : ''}`);
  if ((limits.activeSandboxes ?? 0) !== 0) issues.push(`expected zero active sandboxes before measurement, found ${limits.activeSandboxes ?? 'unknown'}`);
  if (limits.activeSandboxes == null) issues.push('active sandbox count missing from limits output');
  if ((limits.activeSandboxes ?? 0) > MAX_CONCURRENT) issues.push('active count already exceeds spike concurrency cap');
  if (!limits.starts.unlimited) {
    if (limits.starts.day.remaining != null && limits.starts.day.remaining < plan.requiredStarts) issues.push('daily account start window cannot fit required arms');
    if (limits.starts.hour.remaining != null && limits.starts.hour.remaining < plan.requiredStarts) issues.push('hourly account start window cannot fit required arms');
  }
  if (plan.plannedStarts > MAX_SPIKE_STARTS) issues.push(`planned starts ${plan.plannedStarts} exceed spike cap ${MAX_SPIKE_STARTS}`);
  const computeUsed = Math.max(limits.trialComputeUsedSeconds ?? 0, limits.creditUsedSeconds ?? 0);
  if (computeUsed + plan.worstCaseComputeSeconds >= COMPUTE_BUDGET_SECONDS) {
    issues.push(`compute preflight fails: used ${computeUsed}s plus worst-case ${plan.worstCaseComputeSeconds}s is not below ${COMPUTE_BUDGET_SECONDS}s`);
  }
  if (SOURCE_TTL_SECONDS > MAX_TTL_SECONDS || FORK_TTL_SECONDS > MAX_TTL_SECONDS) issues.push('configured TTL exceeds 900 seconds');
  return issues;
}
