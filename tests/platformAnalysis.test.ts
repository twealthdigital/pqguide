import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { buildAiChatSystemPrompt } from '../server/aiChat.ts';
import {
  FLAT_BAND_PERCENT,
  MIN_EVENTS_FOR_TREND,
  MIN_STUDENTS_FOR_RATE,
  WEEKS,
  buildPlatformAnalysis,
} from '../src/features/admin/super-admin/platformAnalysis.ts';
import { buildPlatformSnapshot } from '../src/features/admin/super-admin/platformSnapshot.ts';
import type { AppStoreState } from '../src/services/archiveRepository.ts';

const NOW = new Date('2026-12-02T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

function base(overrides: Record<string, unknown> = {}): AppStoreState {
  return {
    schools: [],
    sessions: [],
    documents: [],
    materials: [],
    academicDocuments: [],
    notifications: [],
    accounts: [],
    auditLogs: [],
    payments: [],
    userActivities: [],
    supportTickets: [],
    siteCms: {},
    telemetry: { totalVisits: 0, uniqueVisitorIds: [] },
    marquee: {},
    selectedSchoolId: '',
    recentDocIds: [],
    readSuperAdminNotifIds: [],
    ...overrides,
  } as unknown as AppStoreState;
}

const logins = (ages: number[]) => ages.map((a, i) => ({ id: `e${i}`, timestamp: daysAgo(a), type: 'login' }));
const trend = (a: ReturnType<typeof buildPlatformAnalysis>, m: string) => a.trends.find((t) => t.metric === m)!;

describe('Step 7: trends are calculated, not guessed', () => {
  test('period-over-period change, percent and direction (up)', () => {
    // 12 logins in the last 30 days, 8 in the 30 before.
    const ages = [...Array(12).fill(0).map((_, i) => i + 1), ...Array(8).fill(0).map((_, i) => 31 + i)];
    const a = buildPlatformAnalysis(base({ userActivities: logins(ages) }), NOW);
    const t = trend(a, 'logins');
    assert.deepEqual(
      [t.last30Days, t.previous30Days, t.change, t.percentChange, t.direction, t.sufficientData],
      [12, 8, 4, 50, 'up', true]
    );
  });

  test('down trend', () => {
    const ages = [...Array(6).fill(0).map((_, i) => i + 1), ...Array(12).fill(0).map((_, i) => 31 + i)];
    const t = trend(buildPlatformAnalysis(base({ userActivities: logins(ages) }), NOW), 'logins');
    assert.equal(t.direction, 'down');
    assert.equal(t.percentChange, -50);
  });

  test('change inside the flat band is flat', () => {
    assert.equal(FLAT_BAND_PERCENT, 5);
    const ages = [...Array(21).fill(0).map((_, i) => i + 1), ...Array(22).fill(0).map((_, i) => 31 + (i % 28))];
    const t = trend(buildPlatformAnalysis(base({ userActivities: logins(ages) }), NOW), 'logins');
    assert.equal(t.percentChange, -4.5);
    assert.equal(t.direction, 'flat');
  });

  test('no previous period gives no_baseline and null percent', () => {
    const t = trend(buildPlatformAnalysis(base({ userActivities: logins([1, 2, 3]) }), NOW), 'logins');
    assert.equal(t.direction, 'no_baseline');
    assert.equal(t.percentChange, null);
  });

  test('no records gives no_activity', () => {
    const t = trend(buildPlatformAnalysis(base(), NOW), 'logins');
    assert.equal(t.direction, 'no_activity');
  });

  test('small samples are flagged as insufficient data', () => {
    assert.equal(MIN_EVENTS_FOR_TREND, 10);
    const t = trend(buildPlatformAnalysis(base({ userActivities: logins([1, 2, 40]) }), NOW), 'logins');
    assert.equal(t.sufficientData, false);
  });

  test('revenue trend sums naira, not counts', () => {
    const payments = [
      { id: 'a', status: 'verified_auto', amountNaira: 1000, createdAt: daysAgo(2) },
      { id: 'b', status: 'verified_auto', amountNaira: 3200, createdAt: daysAgo(5) },
      { id: 'c', status: 'verified_auto', amountNaira: 1000, createdAt: daysAgo(40) },
      { id: 'd', status: 'failed', amountNaira: 9999, createdAt: daysAgo(3) },
    ];
    const a = buildPlatformAnalysis(base({ payments }), NOW);
    assert.equal(trend(a, 'verifiedRevenueNaira').last30Days, 4200);
    assert.equal(trend(a, 'verifiedRevenueNaira').previous30Days, 1000);
    assert.equal(trend(a, 'verifiedPayments').last30Days, 2);
  });

  test('future-dated and malformed timestamps are ignored', () => {
    const events = [
      { id: '1', timestamp: new Date(NOW.getTime() + 86_400_000).toISOString(), type: 'login' },
      { id: '2', timestamp: 'not-a-date', type: 'login' },
      { id: '3', timestamp: undefined, type: 'login' },
    ];
    const t = trend(buildPlatformAnalysis(base({ userActivities: events }), NOW), 'logins');
    assert.equal(t.last30Days, 0);
  });
});

describe('Step 7: weekly series and anomalies', () => {
  test('weekly buckets are rolling 7-day windows, oldest first', () => {
    const a = buildPlatformAnalysis(base({ userActivities: logins([0.5, 3, 8, 15, 20, 55]) }), NOW);
    const s = a.weeklySeries.logins;
    assert.equal(s.length, WEEKS);
    assert.equal(s[WEEKS - 1], 2); // 0.5 and 3 days ago
    assert.equal(s[WEEKS - 2], 1); // 8 days ago
    assert.equal(s[WEEKS - 3], 2); // 15 and 20 days ago
    assert.equal(s[0], 1); // 55 days ago is in week 8 (idx 7)
  });

  test('a clear spike is flagged with a z-score', () => {
    // 5 or so logins per prior week (varying), then 20 this week.
    const priorCounts = [4, 6, 5, 5, 4, 6, 5];
    const ages: number[] = [];
    priorCounts.forEach((c, w) => {
      for (let i = 0; i < c; i++) ages.push((WEEKS - 1 - w) * 7 + 1 + (i % 5));
    });
    for (let i = 0; i < 20; i++) ages.push(i % 6);
    const a = buildPlatformAnalysis(base({ userActivities: logins(ages) }), NOW);
    const f = a.weeklyAnomalies.find((x) => x.metric === 'logins');
    assert.ok(f, 'expected a flag');
    assert.equal(f!.direction, 'spike');
    assert.equal(f!.thisWeek, 20);
    assert.ok((f!.zScore ?? 0) >= 2);
  });

  test('a clear drop is flagged', () => {
    const ages: number[] = [];
    for (let w = 1; w < WEEKS; w++) for (let i = 0; i < 10 + (w % 2); i++) ages.push(w * 7 + (i % 6));
    const a = buildPlatformAnalysis(base({ userActivities: logins(ages) }), NOW);
    const f = a.weeklyAnomalies.find((x) => x.metric === 'logins');
    assert.equal(f?.direction, 'drop');
    assert.equal(f?.thisWeek, 0);
  });

  test('steady activity is not flagged', () => {
    const ages: number[] = [];
    for (let w = 0; w < WEEKS; w++) for (let i = 0; i < 5; i++) ages.push(w * 7 + (i % 6));
    assert.deepEqual(buildPlatformAnalysis(base({ userActivities: logins(ages) }), NOW).weeklyAnomalies, []);
  });

  test('tiny volumes are never flagged', () => {
    const a = buildPlatformAnalysis(base({ userActivities: logins([1, 2, 3, 30]) }), NOW);
    assert.deepEqual(a.weeklyAnomalies, []);
  });
});

describe('Step 7: comparisons', () => {
  function student(id: string, schoolId: string, level: string, activeDaysAgo: number) {
    return { id, role: 'student', schoolId, schoolCode: schoolId, level, lastActiveAt: daysAgo(activeDaysAgo), createdAt: daysAgo(100) };
  }
  const schools = [
    { id: 'A', code: 'A', name: 'Alpha', shortName: 'Alpha', isActive: true },
    { id: 'B', code: 'B', name: 'Beta', shortName: 'Beta', isActive: true },
    { id: 'C', code: 'C', name: 'Tiny', shortName: 'Tiny', isActive: true },
    { id: 'D', code: 'D', name: 'Empty', shortName: 'Empty', isActive: true },
  ];
  const accounts = [
    ...Array.from({ length: 10 }, (_, i) => student(`a${i}`, 'A', '100L', i < 8 ? 2 : 60)),
    ...Array.from({ length: 5 }, (_, i) => student(`b${i}`, 'B', '200L', i < 1 ? 2 : 60)),
    student('c1', 'C', '200L', 1),
  ];
  const documents = [
    ...Array.from({ length: 5 }, (_, i) => ({ id: `d${i}`, schoolId: 'A', schoolCode: 'A', status: 'published', uploadedAt: daysAgo(3) })),
    { id: 'dx', schoolId: 'A', schoolCode: 'A', status: 'draft', uploadedAt: daysAgo(3) },
  ];
  const a = buildPlatformAnalysis(base({ schools, accounts, documents }), NOW);
  const byName = (n: string) => a.schoolComparison.schools.find((s) => s.school === n)!;

  test('active rate and per-student resource ratios', () => {
    assert.equal(byName('Alpha').activeRatePercent, 80);
    assert.equal(byName('Alpha').publishedPastQuestionsPerStudent, 0.5);
    assert.equal(byName('Beta').activeRatePercent, 20);
    assert.equal(byName('Beta').publishedPastQuestionsPerStudent, 0);
  });

  test('schools with no students get null ratios, not zero or NaN', () => {
    assert.equal(byName('Empty').activeRatePercent, null);
    assert.equal(byName('Empty').publishedPastQuestionsPerStudent, null);
  });

  test('highest and lowest compare only schools with enough students', () => {
    assert.equal(MIN_STUDENTS_FOR_RATE, 5);
    assert.equal(a.schoolComparison.highestActiveRate?.school, 'Alpha');
    assert.equal(a.schoolComparison.lowestActiveRate?.school, 'Beta');
    assert.match(a.schoolComparison.rateComparisonNote, /at least 5 students/);
  });

  test('a single rankable school gives no lowest', () => {
    const only = buildPlatformAnalysis(base({ schools: schools.slice(0, 1), accounts: accounts.slice(0, 10) }), NOW);
    assert.equal(only.schoolComparison.highestActiveRate?.school, 'Alpha');
    assert.equal(only.schoolComparison.lowestActiveRate, null);
  });

  test('level shares add up to about 100 percent', () => {
    const total = a.studentLevelShare.reduce((s, l) => s + l.percentOfStudents, 0);
    assert.ok(Math.abs(total - 100) < 0.2);
    assert.equal(a.studentLevelShare[0].level, '100L');
    assert.equal(a.studentLevelShare[0].students, 10);
  });
});

describe('Step 7: robustness, snapshot merge and prompt rules', () => {
  test('empty store works and is deterministic', () => {
    const a = buildPlatformAnalysis(base(), NOW);
    assert.deepEqual(a, buildPlatformAnalysis(base(), NOW));
    assert.deepEqual(a.weeklyAnomalies, []);
    assert.deepEqual(a.studentLevelShare, []);
    assert.equal(a.schoolComparison.highestActiveRate, null);
  });

  test('analysis states it is calculated and not predictive', () => {
    const a = buildPlatformAnalysis(base(), NOW);
    assert.equal(a.basis.kind, 'calculated');
    assert.ok(a.basis.notes.some((n) => /not predictions/.test(n)));
  });

  test('the snapshot embeds the analysis and stays free of personal data', () => {
    const store = base({
      accounts: [{ id: 'x', role: 'student', fullName: 'Hidden Person', email: 'h@private.example', matricNumber: 'M-999', schoolId: 'A', level: '100L', createdAt: daysAgo(1), lastActiveAt: daysAgo(1) }],
      schools: [{ id: 'A', code: 'A', name: 'Alpha', shortName: 'Alpha', isActive: true }],
    });
    const snap = buildPlatformSnapshot(store, NOW);
    assert.ok(snap.analysis.trends.length > 0);
    assert.doesNotMatch(JSON.stringify(snap), /Hidden Person|private\.example|M-999/);
  });

  test('the snapshot with analysis stays well under the request size cap', () => {
    assert.ok(JSON.stringify(buildPlatformSnapshot(base(), NOW)).length < 20_000);
  });

  test('prompt requires Recorded / Calculated / Estimate labels', () => {
    const p = buildAiChatSystemPrompt('{"x":1}');
    for (const phrase of [
      'Recorded',
      'Calculated',
      'Estimate',
      'never present an Estimate as a recorded fact',
      'Do not do your own arithmetic',
      'sufficientData is false',
      'statistical flag only',
      'Make no prediction unless asked',
    ]) {
      assert.ok(p.includes(phrase), phrase);
    }
  });
});
