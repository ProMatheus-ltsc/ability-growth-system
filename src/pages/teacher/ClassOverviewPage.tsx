import { useEffect, useMemo, useState } from 'react';
import { LayoutDashboard, Users, TrendingUp, AlertOctagon, Radar as RadarIcon } from 'lucide-react';
import { ResponsiveGrid, TableScroll } from '@shared/core';
import { PageHeader } from '../../components/PageHeader';
import { EmptyState } from '../../components/EmptyState';
import { MasteryBar } from '../../components/MasteryBar';
import { AbilityRadar } from '../../components/RadarChart';
import { getAllRecords, findTrainingsByStudent, findGaps } from '../../services/localDB';
import { aggregateBySubject, buildRadarSlices, computeWarnings } from '../../services/analytics';
import type {
  StudentProfile,
  TrainingRecord,
  AbilityGap,
  WarningItem,
  GradeLevel,
  Subject,
  AbilityRadarSlice,
} from '../../domain/types';
import { GRADE_LEVEL_LABEL, SUBJECT_LABEL, SUBJECT_MATRIX } from '../../domain/types';
import { useAppSession } from '../../hooks/useAppSession';

interface StudentRollup {
  student: StudentProfile;
  masteryAvg: number;
  totalQuestions: number;
  unresolvedGaps: number;
  lastTrainingDate?: string;
}

export function ClassOverviewPage() {
  const { prefs } = useAppSession();
  const [rollups, setRollups] = useState<StudentRollup[]>([]);
  const [warnings, setWarnings] = useState<WarningItem[]>([]);
  /**
   * 默认只看「教师自己的学段」（2026-12-05）：
   * 此前默认 'all'，初中老师会看到学段筛选里挂着成年人/公考的学生，
   * 班级总数、平均掌握度、雷达、学生一览全都被别的学段污染。
   */
  const [gradeFilter, setGradeFilter] = useState<GradeLevel | 'all'>(prefs.gradeLevel);
  const [allTrainings, setAllTrainings] = useState<TrainingRecord[]>([]);

  useEffect(() => {
    (async () => {
      const list = await getAllRecords('students');
      // 只统计教师自己学段的学生（2026-12-05）：否则会去读别的学段学生的
      // 训练/缺口，既多打请求，也让「全班」统计口径含别人的数据。
      const scopedStudents = list.filter((s) => s.gradeLevel === prefs.gradeLevel);
      const rollupList: StudentRollup[] = [];
      const allWarnings: WarningItem[] = [];
      const trainingsAll: TrainingRecord[] = [];
      const allGaps: AbilityGap[] = [];
      for (const s of scopedStudents) {
        const [tr, g] = await Promise.all([findTrainingsByStudent(s.id), findGaps(s.id)]);
        trainingsAll.push(...tr);
        allGaps.push(...g);
        const stats = aggregateBySubject(tr);
        const masteryAvg = stats.length === 0 ? 0 : Math.round(stats.reduce((a, b) => a + b.masteryScore, 0) / stats.length);
        const totalQuestions = stats.reduce((a, b) => a + b.totalQuestions, 0);
        rollupList.push({
          student: s,
          masteryAvg,
          totalQuestions,
          unresolvedGaps: g.filter((it) => it.status === 'unresolved').length,
          lastTrainingDate: tr[0]?.date,
        });
      }
      setRollups(rollupList);
      setAllTrainings(trainingsAll);
      allWarnings.push(...computeWarnings(scopedStudents, trainingsAll, allGaps));
      setWarnings(allWarnings);
    })();
  }, [prefs.gradeLevel]);

  const filtered = useMemo(
    () => (gradeFilter === 'all' ? rollups : rollups.filter((r) => r.student.gradeLevel === gradeFilter)),
    [rollups, gradeFilter],
  );

  const activeCount = filtered.filter((r) => r.totalQuestions > 0).length;
  const avgMastery = filtered.length === 0 ? 0 : Math.round(filtered.reduce((a, r) => a + r.masteryAvg, 0) / filtered.length);
  const highWarnings = warnings.filter((w) => w.level === 'high').length;

  // V5.11 Bug #026 修复:全班平均能力雷达图叠加(按当前学段筛选)
  // 从各学段学生的训练记录聚合出学科掌握度,再取平均得到"全班雷达"
  const dominantGrade: GradeLevel = useMemo(() => {
    if (gradeFilter !== 'all') return gradeFilter;
    // 若"全部",选出学生最多的学段作为雷达主体
    const counts: Record<GradeLevel, number> = { primary: 0, junior: 0, senior: 0, adult: 0 };
    for (const r of filtered) counts[r.student.gradeLevel]++;
    const entries = Object.entries(counts) as Array<[GradeLevel, number]>;
    entries.sort((a, b) => b[1] - a[1]);
    return entries[0]?.[0] ?? 'adult';
  }, [filtered, gradeFilter]);
  const radarSubjects = SUBJECT_MATRIX[dominantGrade];
  const [classRadarSubject, setClassRadarSubject] = useState<Subject | null>(null);
  useEffect(() => {
    if (!classRadarSubject || !radarSubjects.includes(classRadarSubject)) {
      setClassRadarSubject(radarSubjects[0] ?? null);
    }
  }, [dominantGrade]); // eslint-disable-line react-hooks/exhaustive-deps
  const classRadar: AbilityRadarSlice[] = useMemo(() => {
    if (!classRadarSubject) return [];
    const scoped = allTrainings.filter((t) =>
      filtered.some((r) => r.student.id === t.studentId) && t.subject === classRadarSubject,
    );
    return buildRadarSlices(scoped, [], dominantGrade, classRadarSubject);
  }, [classRadarSubject, allTrainings, filtered, dominantGrade]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="班级总览仪表盘"
        description="一屏掌握全班训练状态、能力分布、共性短板与预警学生。"
      />

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-slate-500">学段筛选:</span>
        {/*
          只列教师自己所属的学段（2026-12-05）：
          一个初中老师没有高中/成人学生，把其他学段放进筛选器只会让人误点。
          顶部教师身份已由 profile 固定学段，这里不再提供「全部」。
        */}
        {[prefs.gradeLevel].map((g) => (
          <button
            key={g}
            className="px-2 py-1 rounded bg-blue-100 text-blue-700"
            onClick={() => setGradeFilter(g)}
          >
            {GRADE_LEVEL_LABEL[g]}
          </button>
        ))}
      </div>

      <ResponsiveGrid minItemWidth="160px" gap="0.75rem">
        <StatCard icon={<Users size={18} />} label="学生总数" value={filtered.length} tone="blue" />
        <StatCard icon={<TrendingUp size={18} />} label="活跃学生" value={activeCount} tone="emerald" />
        <StatCard icon={<LayoutDashboard size={18} />} label="全班平均掌握度" value={`${avgMastery}%`} tone="slate" />
        <StatCard icon={<AlertOctagon size={18} />} label="高危预警" value={highWarnings} tone="red" />
      </ResponsiveGrid>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="card p-5">
          <h2 className="font-semibold mb-3">全班能力热力图 (学生 × 学科)</h2>
          {filtered.length === 0 ? (
            <EmptyState icon={Users} title="还没有学生" />
          ) : (
            <TableScroll label="全班能力热力图">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-slate-500">
                    <th className="text-left py-1">学生</th>
                    {(Object.keys(SUBJECT_LABEL) as Array<keyof typeof SUBJECT_LABEL>).map((s) => (
                      <th key={s} className="py-1 text-center">
                        {SUBJECT_LABEL[s]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((r) => (
                    <HeatRow key={r.student.id} rollup={r} />
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )}
        </div>

        {/* V5.11 Bug #026 修复:全班平均能力雷达图叠加 */}
        <div className="card p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="font-semibold flex items-center gap-2">
              <RadarIcon size={16} className="text-blue-600" />
              全班平均能力雷达({GRADE_LEVEL_LABEL[dominantGrade]})
            </h2>
            <div className="flex items-center gap-1">
              {radarSubjects.slice(0, 3).map((s) => (
                <button
                  key={s}
                  className={`px-2 py-0.5 rounded text-xs ${
                    classRadarSubject === s
                      ? 'bg-blue-600 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                  onClick={() => setClassRadarSubject(s)}
                >
                  {SUBJECT_LABEL[s]}
                </button>
              ))}
            </div>
          </div>
          {classRadar.length === 0 ? (
            <EmptyState icon={RadarIcon} title="暂无雷达数据" description="需要学生的训练记录数据聚合" />
          ) : (
            <AbilityRadar slices={classRadar} />
          )}
        </div>

        <div className="card p-5">
          <h2 className="font-semibold mb-3">学生一览</h2>
          {filtered.length === 0 ? (
            <EmptyState icon={Users} title="还没有学生" />
          ) : (
            <div className="space-y-2 max-h-[400px] overflow-y-auto">
              {filtered.map((r) => {
                const w = warnings.find((it) => it.studentId === r.student.id);
                return (
                  <div key={r.student.id} className="border border-slate-100 rounded-lg p-2 text-sm">
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-1">
                        {w && (
                          <span className={`w-2 h-2 rounded-full ${w.level === 'high' ? 'bg-red-500' : w.level === 'attention' ? 'bg-yellow-500' : 'bg-emerald-500'}`}></span>
                        )}
                        <b>{r.student.name}</b>
                        <span className="text-xs text-slate-400 ml-1">{GRADE_LEVEL_LABEL[r.student.gradeLevel]}</span>
                      </span>
                      <span className="text-xs text-slate-500">
                        {r.totalQuestions} 题 · 未修复 {r.unresolvedGaps}
                      </span>
                    </div>
                    <MasteryBar score={r.masteryAvg} className="mt-1" />
                    {w && w.level !== 'normal' && (
                      <div className="text-xs text-orange-600 mt-1">⚠ {w.reason}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function HeatRow({ rollup }: { rollup: StudentRollup }) {
  const [subjectScores, setSubjectScores] = useState<Record<string, number | null>>({});
  useEffect(() => {
    (async () => {
      const tr = await findTrainingsByStudent(rollup.student.id);
      const stats = aggregateBySubject(tr);
      const map: Record<string, number | null> = {};
      for (const k of Object.keys(SUBJECT_LABEL)) {
        const found = stats.find((s) => s.subject === k);
        map[k] = found ? found.masteryScore : null;
      }
      setSubjectScores(map);
    })();
  }, [rollup.student.id]);

  const heatColor = (score: number | null) => {
    if (score === null) return 'bg-slate-100 text-slate-400';
    if (score >= 86) return 'bg-emerald-500 text-white';
    if (score >= 61) return 'bg-emerald-300';
    if (score >= 26) return 'bg-yellow-200';
    return 'bg-red-200';
  };

  return (
    <tr className="border-b border-slate-50">
      <td className="py-1 pr-2">
        <b>{rollup.student.name}</b>
        <div className="text-[10px] text-slate-400">{GRADE_LEVEL_LABEL[rollup.student.gradeLevel]}</div>
      </td>
      {(Object.keys(SUBJECT_LABEL) as Array<keyof typeof SUBJECT_LABEL>).map((s) => (
        <td key={s} className="py-1 px-1 text-center">
          <div className={`inline-block w-10 h-6 rounded text-center leading-6 text-[11px] ${heatColor(subjectScores[s] ?? null)}`}>
            {subjectScores[s] ?? '-'}
          </div>
        </td>
      ))}
    </tr>
  );
}

function StatCard({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: number | string; tone: string }) {
  const toneMap: Record<string, string> = {
    blue: 'bg-blue-50 text-blue-700',
    emerald: 'bg-emerald-50 text-emerald-700',
    slate: 'bg-slate-100 text-slate-700',
    red: 'bg-red-50 text-red-700',
  };
  return (
    <div className={`rounded-xl p-3 ${toneMap[tone]}`}>
      <div className="flex items-center gap-2 opacity-80 text-xs">
        {icon} {label}
      </div>
      <div className="text-2xl font-bold mt-1">{value}</div>
    </div>
  );
}
