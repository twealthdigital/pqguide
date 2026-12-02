import type { AppStoreState } from '../../../services/archiveRepository';

/**
 * Deterministic analysis for the Super Admin AI.
 *
 * Every figure is calculated in code from recorded platform data. The model
 * restates these results; it never does its own arithmetic and never turns a
 * statistical flag into a cause. Nothing here is a prediction.
 *
 * Source: the Super Admin's browser platform store (see platformSnapshot.ts).
 */

export const DAY_MS = 86_400_000;
export const WEEKS = 8;
export const MIN_EVENTS_FOR_TREND = 10;
export const FLAT_BAND_PERCENT = 5;
export const MIN_STUDENTS_FOR_RATE = 5;
export const ANOMALY_MIN_Z = 2;
export const ANOMALY_MIN_ABS_DIFF = 3;
export const ANOMALY_MIN_PRIOR_MEAN = 2;

export type TrendDirection = 'up' | 'down' | 'flat' | 'no_baseline' | 'no_activity';

export interface MetricTrend {
  metric: string;
  last30Days: number;
  previous30Days: number;
  change: number;
  percentChange: number | null;
  direction: TrendDirection;
  sufficientData: boolean;
}

export interface WeeklyAnomaly {
  metric: string;
  thisWeek: number;
  priorWeeklyMean: number;
  priorWeeklyStdDev: number;
  zScore: number | null;
  direction: 'spike' | 'drop';
}

export interface SchoolComparison {
  school: string;
  students: number;
  activeStudentsLast30Days: number;
  activeRatePercent: number | null;
  publishedPastQuestionsPerStudent: number | null;
  studyMaterialsPerStudent: number | null;
}

export interface PlatformAnalysis {
  basis: {
    kind: 'calculated';
    windows: string;
    thresholds: Record<string, number>;
    notes: string[];
  };
  /** Rolling 7-day windows ending now, oldest first. */
  weeklySeries: Record<string, number[]>;
  trends: MetricTrend[];
  weeklyAnomalies: WeeklyAnomaly[];
  schoolComparison: {
    schools: SchoolComparison[];
    highestActiveRate: SchoolComparison | null;
    lowestActiveRate: SchoolComparison | null;
    rateComparisonNote: string;
  };
  studentLevelShare: Array<{ level: string; students: number; percentOfStudents: number }>;
}

function round(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

interface Dated {
  at: string | undefined;
  value: number;
}

function ageDays(at: string | undefined, now: number): number | null {
  if (!at) return null;
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return null;
  const age = (now - t) / DAY_MS;
  return age < 0 ? null : age;
}

function weekly(items: Dated[], now: number): number[] {
  const buckets = new Array<number>(WEEKS).fill(0);
  for (const item of items) {
    const age = ageDays(item.at, now);
    if (age === null) continue;
    const idx = Math.floor(age / 7);
    if (idx < WEEKS) buckets[WEEKS - 1 - idx] += item.value;
  }
  return buckets;
}

function windowSum(items: Dated[], now: number, fromDay: number, toDay: number): number {
  let sum = 0;
  for (const item of items) {
    const age = ageDays(item.at, now);
    if (age !== null && age >= fromDay && age < toDay) sum += item.value;
  }
  return sum;
}

function trendOf(metric: string, items: Dated[], now: number): MetricTrend {
  const last = windowSum(items, now, 0, 30);
  const prev = windowSum(items, now, 30, 60);
  let direction: TrendDirection;
  let percentChange: number | null = null;
  if (last === 0 && prev === 0) direction = 'no_activity';
  else if (prev === 0) direction = 'no_baseline';
  else {
    percentChange = round(((last - prev) / prev) * 100, 1);
    direction =
      Math.abs(percentChange) < FLAT_BAND_PERCENT ? 'flat' : percentChange > 0 ? 'up' : 'down';
  }
  return {
    metric,
    last30Days: last,
    previous30Days: prev,
    change: last - prev,
    percentChange,
    direction,
    sufficientData: last + prev >= MIN_EVENTS_FOR_TREND,
  };
}

function anomalyOf(metric: string, series: number[]): WeeklyAnomaly | null {
  const prior = series.slice(0, WEEKS - 1);
  const latest = series[WEEKS - 1];
  const mean = prior.reduce((a, b) => a + b, 0) / prior.length;
  if (mean < ANOMALY_MIN_PRIOR_MEAN) return null;
  const variance = prior.reduce((a, b) => a + (b - mean) ** 2, 0) / prior.length;
  const std = Math.sqrt(variance);
  const diff = latest - mean;
  if (Math.abs(diff) < ANOMALY_MIN_ABS_DIFF) return null;
  let z: number | null = null;
  if (std === 0) {
    if (Math.abs(diff) < Math.max(ANOMALY_MIN_ABS_DIFF, mean)) return null;
  } else {
    z = diff / std;
    if (Math.abs(z) < ANOMALY_MIN_Z) return null;
  }
  return {
    metric,
    thisWeek: latest,
    priorWeeklyMean: round(mean, 1),
    priorWeeklyStdDev: round(std, 1),
    zScore: z === null ? null : round(z, 1),
    direction: diff > 0 ? 'spike' : 'drop',
  };
}

export function buildPlatformAnalysis(store: AppStoreState, now: Date = new Date()): PlatformAnalysis {
  const t = now.getTime();
  const students = store.accounts.filter((a) => a.role === 'student');
  const one = (at: string | undefined, value = 1): Dated => ({ at, value });

  const metrics: Array<{ name: string; items: Dated[] }> = [
    { name: 'newStudents', items: students.map((s) => one(s.createdAt)) },
    { name: 'activityEvents', items: store.userActivities.map((e) => one(e.timestamp)) },
    {
      name: 'logins',
      items: store.userActivities.filter((e) => e.type === 'login').map((e) => one(e.timestamp)),
    },
    {
      name: 'examsCompletedRecordedAsActivity',
      items: store.userActivities.filter((e) => e.type === 'exam_completed').map((e) => one(e.timestamp)),
    },
    {
      name: 'verifiedPayments',
      items: store.payments.filter((p) => p.status === 'verified_auto').map((p) => one(p.verifiedAt ?? p.createdAt)),
    },
    {
      name: 'verifiedRevenueNaira',
      items: store.payments
        .filter((p) => p.status === 'verified_auto')
        .map((p) => one(p.verifiedAt ?? p.createdAt, p.amountNaira)),
    },
    {
      name: 'uploads',
      items: [
        ...store.documents.map((d) => one(d.uploadedAt)),
        ...store.materials.map((m) => one(m.uploadedAt)),
        ...store.academicDocuments.map((d) => one(d.submittedAt)),
      ],
    },
    { name: 'supportTickets', items: store.supportTickets.map((x) => one(x.createdAt)) },
  ];

  const weeklySeries: Record<string, number[]> = {};
  const trends: MetricTrend[] = [];
  const weeklyAnomalies: WeeklyAnomaly[] = [];
  for (const m of metrics) {
    const series = weekly(m.items, t);
    weeklySeries[m.name] = series;
    trends.push(trendOf(m.name, m.items, t));
    const a = anomalyOf(m.name, series);
    if (a) weeklyAnomalies.push(a);
  }

  const recentActive = (lastActiveAt: string | undefined) => {
    const age = ageDays(lastActiveAt, t);
    return age !== null && age < 30;
  };

  const schools: SchoolComparison[] = store.schools.map((school) => {
    const own = students.filter((s) => s.schoolId === school.id || s.schoolCode === school.code);
    const pq = store.documents.filter(
      (d) => d.status === 'published' && (d.schoolId === school.id || d.schoolCode === school.code)
    ).length;
    const mats = store.materials.filter(
      (m) => (m.status ?? 'published') === 'published' && (m.schoolId === school.id || m.schoolCode === school.code)
    ).length;
    const active = own.filter((s) => recentActive(s.lastActiveAt)).length;
    return {
      school: school.shortName || school.name,
      students: own.length,
      activeStudentsLast30Days: active,
      activeRatePercent: own.length ? round((active / own.length) * 100, 1) : null,
      publishedPastQuestionsPerStudent: own.length ? round(pq / own.length, 2) : null,
      studyMaterialsPerStudent: own.length ? round(mats / own.length, 2) : null,
    };
  });

  const rankable = schools.filter(
    (s) => s.students >= MIN_STUDENTS_FOR_RATE && s.activeRatePercent !== null
  );
  const byRate = [...rankable].sort((a, b) => (b.activeRatePercent ?? 0) - (a.activeRatePercent ?? 0));

  const levelCounts = new Map<string, number>();
  for (const s of students) levelCounts.set(s.level ?? 'unspecified', (levelCounts.get(s.level ?? 'unspecified') ?? 0) + 1);

  return {
    basis: {
      kind: 'calculated',
      windows:
        'last30Days is the 30 days up to now; previous30Days is the 30 days before that; weeklySeries are 8 rolling 7-day windows ending now, oldest first.',
      thresholds: {
        minEventsForTrend: MIN_EVENTS_FOR_TREND,
        flatBandPercent: FLAT_BAND_PERCENT,
        minStudentsForRate: MIN_STUDENTS_FOR_RATE,
        anomalyMinZScore: ANOMALY_MIN_Z,
        anomalyMinAbsoluteDifference: ANOMALY_MIN_ABS_DIFF,
      },
      notes: [
        'These are calculated from recorded data. They are not predictions.',
        'A trend with sufficientData=false must not be described as a trend.',
        'A weekly anomaly is a statistical flag. It does not explain why it happened.',
      ],
    },
    weeklySeries,
    trends,
    weeklyAnomalies,
    schoolComparison: {
      schools: schools.slice(0, 15),
      highestActiveRate: byRate[0] ?? null,
      lowestActiveRate: byRate.length > 1 ? byRate[byRate.length - 1] : null,
      rateComparisonNote: `Highest and lowest active rate only compare schools with at least ${MIN_STUDENTS_FOR_RATE} students.`,
    },
    studentLevelShare: [...levelCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([level, count]) => ({
        level,
        students: count,
        percentOfStudents: students.length ? round((count / students.length) * 100, 1) : 0,
      })),
  };
}
