/**
 * 能力分析引擎
 * P0: 学科聚合 / 错误复现 / 雷达 / 增长曲线 / 短板优先级
 * P1: 瓶颈识别 / 训练收益 / 阶段报告 / 预警
 * P2: 能力关联分析 / 边际收益 / 恶性反馈回路 / 杠杆点
 */
import { v4 as uuid } from 'uuid';
import type {
  AbilityGap,
  AbilitySnapshot,
  AbilityRadarSlice,
  ErrorCategory,
  ExamRegistration,
  GapStatusHistoryItem,
  GradeLevel,
  InterviewRecord,
  MasteryLevel,
  StudentProfile,
  Subject,
  SubjectiveAnswer,
  SubjectiveDimensionScores,
  TrainingRecord,
  TrainingType,
  WarningItem,
  WarningLevel,
} from '../domain/types';
import { INTERVIEW_QUESTION_TYPES, SHENLUN_QUESTION_TYPES, scoreToLevel, TRAINING_TYPE_LABEL } from '../domain/types';
import { displayQuestionType, isClassifiedType } from '../domain/subjectiveQuestion';
import { abilityPathTail, buildAbilityPath, inferErrorCategories } from '../domain/abilityPath';
import { validateAbilityPath } from '../domain/abilityPathGuard';

/**
 * 错因数组安全访问。
 *
 * 历史训练记录里 `errorCategories` 可能整个字段缺失（类型上却是必填数组），
 * 统计函数直接 `for (const c of r.errorCategories)` 会抛
 * `undefined is not an object` → 首页渲染期崩溃 → 整页白屏（2026-11-17 事故）。
 * 读出口已在 localDB 统一补齐，这里再做一层兜底：统计函数是纯函数，
 * 也可能被导入、备份恢复、测试直接喂未归一化的数据。
 */
function categoriesOf(record: { errorCategories?: ErrorCategory[] } | null | undefined): ErrorCategory[] {
  return Array.isArray(record?.errorCategories) ? record.errorCategories : [];
}
import { getRadarDimensions } from '../domain/abilityTags';
import { normalizeAbilityPath, normalizeModule, pathBelongsToModule } from '../domain/moduleNormalize';
import { isStandardMinutesInferred } from '../domain/paperStructure';
import {
  isPseudoModule,
  normalizeExamRef,
  resolveAttemptId,
  resolveExamRef,
  resolveTrainingKind,
} from '../domain/trainingSemantics';

/**
 * ============ 口径统一（唯一来源，2026-11-09 用户验收缺陷 #4/#5/#6） ============
 *
 * 1) 掌握度：全站只有「学科掌握度」一套算法 ——
 *    0.7 × 陌生题正确率 + 0.3 × 整体正确率；无陌生题样本时退化为整体正确率。
 *    模块层记录没有稳定的陌生题样本，因此模块不复用该加权公式，UI 统一命名为「模块正确率」，
 *    避免同叫「掌握度」却不同算法。
 * 2) 目标分：全站只读报名表的目标分（见 resolveTargetPlan），优先按科目取
 *    `subjectPlans[subject]`，老记录回退到顶层 `targetScore`；不再使用写死的 80 / 85 / 95 目标线。
 * 3) 时间窗口：全站共用 `TimeWindow`（src/services/timeWindow.ts），指标标题自动带窗口。
 */
export function computeMasteryScore(
  correctRate: number,
  unfamiliarCorrectRate: number | null,
  /** 陌生题样本量；样本不足时不给陌生题 0.7 权重，避免小样本噪声主导掌握度 */
  unfamiliarSampleSize?: number,
): number {
  // 2026-12-03：陌生题样本过小时（默认 <50 题）退化为整体正确率。
  // 实测用户 940 题里只有 39 道陌生题（4.1%），却占 0.7 权重，
  // 导致 33% 的陌生题正确率把 68% 的整体正确率压成 44%。
  const minSample = MIN_UNFAMILIAR_SAMPLE;
  const usable =
    unfamiliarCorrectRate !== null &&
    (unfamiliarSampleSize === undefined || unfamiliarSampleSize >= minSample);
  return Math.round(
    usable
      ? (unfamiliarCorrectRate! * 0.7 + correctRate * 0.3) * 100
      : correctRate * 100,
  );
}

/** 陌生题参与加权所需的最小样本量（题数） */
export const MIN_UNFAMILIAR_SAMPLE = 50;

/**
 * 一组记录的统一掌握度（0-100）。
 * 与 `aggregateBySubject` 完全同一公式：先汇总题数/错误/陌生题样本，再套 `computeMasteryScore`。
 * 供 ROI、退步检测等「按时间段比较」的场景使用，避免与学科掌握度出现两套口径。
 */
export function pooledMasteryScore(records: TrainingRecord[]): number {
  const measured = records.filter(isMeasured);
  const q = records.reduce((s, r) => s + questionCountOf(r), 0);
  const err = measured.reduce((s, r) => s + errorCountOf(r), 0);
  const correctRate = q === 0 ? 0 : (q - err) / q;
  const unfamiliar = measured.filter((r) => r.isUnfamiliar);
  const uq = unfamiliar.reduce((s, r) => s + questionCountOf(r), 0);
  const uerr = unfamiliar.reduce((s, r) => s + errorCountOf(r), 0);
  return computeMasteryScore(correctRate, uq === 0 ? null : (uq - uerr) / uq, uq);
}

export interface SubjectStats {
  subject: Subject;
  totalQuestions: number;
  totalErrors: number;
  totalDurationMinutes: number;
  correctRate: number;
  /** 陌生题正确率;仅当存在陌生题记录时有效,否则为 null */
  unfamiliarCorrectRate: number | null;
  /** 陌生题样本数,便于 UI 展示"暂无陌生题数据" */
  unfamiliarSampleSize: number;
  masteryScore: number;
  level: MasteryLevel;
  errorHotspots: Array<{ category: ErrorCategory; count: number }>;
}

export function aggregateBySubject(rawRecords: TrainingRecord[]): SubjectStats[] {
  // A1 口径：同一 examId 有整卷行时以整卷为准，模块行不重复计入学科统计
  const records = selectAggregationRecords(rawRecords);
  const bySubject = new Map<Subject, TrainingRecord[]>();
  for (const r of records) {
    const list = bySubject.get(r.subject) ?? [];
    list.push(r);
    bySubject.set(r.subject, list);
  }
  const stats: SubjectStats[] = [];
  for (const [subject, list] of bySubject) {
    const totalQuestions = list.reduce((s, r) => s + questionCountOf(r), 0);
    const totalErrors = list.reduce((s, r) => s + errorCountOf(r), 0);
    const totalCorrect = totalQuestions - totalErrors;
    const totalDurationMinutes = list.reduce((s, r) => s + (r.durationMinutes ?? 0), 0);
    const correctRate = totalQuestions === 0 ? 0 : totalCorrect / totalQuestions;

    // V5.11 Bug #007 修复:陌生题正确率严格按 isUnfamiliar 标记的记录计算,
    // 若无陌生题样本则显式返回 null,UI 可显示"暂无陌生题数据",避免与整体正确率混淆。
    const unfamiliar = list.filter((r) => r.isUnfamiliar);
    const unfamiliarQ = unfamiliar.reduce((s, r) => s + questionCountOf(r), 0);
    const unfamiliarErr = unfamiliar.reduce((s, r) => s + errorCountOf(r), 0);
    const unfamiliarCorrectRate = unfamiliarQ === 0 ? null : (unfamiliarQ - unfamiliarErr) / unfamiliarQ;
    // 掌握度评分:陌生题占主导 (0.7)，但样本 <50 题时退化为整体正确率，避免小样本噪声
    const masteryScore = computeMasteryScore(correctRate, unfamiliarCorrectRate, unfamiliarQ);

    const errorCounter = new Map<ErrorCategory, number>();
    for (const r of list) {
      for (const cat of categoriesOf(r)) {
        errorCounter.set(cat, (errorCounter.get(cat) ?? 0) + 1);
      }
    }
    const errorHotspots = Array.from(errorCounter.entries())
      .map(([category, count]) => ({ category, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    stats.push({
      subject,
      totalQuestions,
      totalErrors,
      totalDurationMinutes,
      correctRate,
      unfamiliarCorrectRate,
      unfamiliarSampleSize: unfamiliarQ,
      masteryScore,
      level: scoreToLevel(masteryScore),
      errorHotspots,
    });
  }
  return stats;
}

/** ============ F-03 / A1 作答树与可加层 ============ */

/**
 * 记录有效性：只排除数据质量问题（`duplicate`）与跨日期聚合行（`summary`）。
 * 结构角色全部由 `kind` / `attemptId` 决定；`scope` / `aggregationRole` / id 约定
 * 只在老记录缺 `kind` 时由 `resolveTrainingKind` 降级推导。
 *
 * 注意这里**不**按「有没有题量」过滤整条记录：缺题量的经历里往往还有用时、
 * 日期等信息，整条丢掉会连用时统计一起丢。题量与错题数的取舍统一由
 * `questionCountOf` / `errorCountOf` 成对处理（都取 0 就既不进分子也不进分母）。
 */
export function selectValidRecords(records: TrainingRecord[]): TrainingRecord[] {
  return records.filter(
    (r) => r.validity !== 'duplicate' && resolveTrainingKind(r) !== 'summary',
  );
}

/** 题量与错题数都是有效数字才算统计样本（缺失 = 未知，不当 0） */
export function isMeasured(record: TrainingRecord): boolean {
  return (
    typeof record.totalQuestions === 'number' &&
    Number.isFinite(record.totalQuestions) &&
    record.totalQuestions > 0 &&
    typeof record.errorCount === 'number' &&
    Number.isFinite(record.errorCount)
  );
}

/**
 * 统计用题量 / 错题数：**成对取值**。
 *
 * 不可测的样本两条都是 0，于是既不进分母也不进分子 —— 正确率不会被「未知」污染，
 * 而它的用时、日期仍然照常参与其它统计（所以不能整条过滤掉记录）。
 * 与 `tests/dataContract.test.ts` 的契约一致：缺失不当 0 分、不进入加权分母。
 */
export function questionCountOf(record: TrainingRecord): number {
  return isMeasured(record) ? record.totalQuestions : 0;
}

export function errorCountOf(record: TrainingRecord): number {
  return isMeasured(record) ? record.errorCount : 0;
}

function groupByAttempt(records: TrainingRecord[]): TrainingRecord[][] {
  const groups = new Map<string, TrainingRecord[]>();
  for (const r of records) {
    const key = resolveAttemptId(r);
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  return Array.from(groups.values());
}

/**
 * 学科级可加层（同一棵作答树只取一层）：
 * - 有整卷行 → 整卷；
 * - 否则有模块行 → 模块；
 * - 否则取独立记录（practice / review）。
 * 标签行（`label`）在任何情况下都不进入题量求和：粉笔标签是一题多标签的再切分，
 * 实测一张 130 题卷的标签题量和为 330，直接相加会虚增。
 *
 * `includeModuleDetails`（2026-12-04）：
 * 默认 false，保持题量口径（整卷行 130 题不拆）。
 * 传 true 时，对有整卷行且模块行加总恰好等于整卷题量的作答树，
 * 额外把模块行一并返回，供「按模块拆分」的下游使用。
 * 之所以要求「加总相等」再展开：只有粉笔同步出来的完整模块明细才满足，
 * 手工补录缺模块的卷不会因此虚增题量。
 */
export function selectAggregationRecords(
  records: TrainingRecord[],
  options?: { includeModuleDetails?: boolean },
): TrainingRecord[] {
  const includeDetails = options?.includeModuleDetails === true;
  const selected: TrainingRecord[] = [];
  for (const group of groupByAttempt(selectValidRecords(records))) {
    const exams = group.filter((r) => resolveTrainingKind(r) === 'exam');
    if (exams.length > 0) {
      selected.push(...exams);
      if (includeDetails) {
        const modules = group.filter((r) => resolveTrainingKind(r) === 'module');
        if (modules.length > 0) {
          const examQ = exams.reduce((s, r) => s + questionCountOf(r), 0);
          const moduleQ = modules.reduce((s, r) => s + questionCountOf(r), 0);
          // 仅当模块加总与整卷题量一致才展开，避免重复计数
          if (examQ > 0 && moduleQ === examQ) selected.push(...modules);
        }
      }
      continue;
    }
    const modules = group.filter((r) => resolveTrainingKind(r) === 'module');
    if (modules.length > 0) {
      selected.push(...modules);
      continue;
    }
    selected.push(...group.filter((r) => resolveTrainingKind(r) !== 'label'));
  }
  return selected;
}

/** ============ F-04 / A2 模块统计与周环比 ============ */

/**
 * 模块级可加层（同一棵作答树只取一层）：
 * - 有模块行 → 模块；
 * - 否则有整卷行 → 整卷（避免只有整卷时数据整体丢失）；
 * - 标签行不参与模块题量。
 * 时间分配、模块统计、雷达的模块兜底统一使用本函数。
 */
export function selectModuleLevelRecords(records: TrainingRecord[]): TrainingRecord[] {
  const selected: TrainingRecord[] = [];
  for (const group of groupByAttempt(selectValidRecords(records))) {
    const modules = group.filter((r) => resolveTrainingKind(r) === 'module');
    if (modules.length > 0) {
      selected.push(...modules);
      continue;
    }
    const exams = group.filter((r) => resolveTrainingKind(r) === 'exam');
    if (exams.length > 0) {
      selected.push(...exams);
      continue;
    }
    selected.push(...group.filter((r) => resolveTrainingKind(r) !== 'label'));
  }
  return selected;
}

/** 测验页：按规范化 examRef 找出同一张卷的全部训练记录（含标签行） */
export function findExamTrainings(
  records: TrainingRecord[],
  examId: string,
): TrainingRecord[] {
  const ref = normalizeExamRef(examId);
  if (!ref) return [];
  return records.filter((r) => resolveExamRef(r) === ref);
}

export interface ExamModuleProjection {
  module: string;
  total: number;
  errors: number;
  score: number;
  level: MasteryLevel;
}

/**
 * `exams.moduleBreakdown` 的投影：以模块行（kind=module）为唯一数据源，
 * 不再依赖录入时手写的副本。返回 null 表示没有模块行，调用方回退到已存快照。
 */
export function deriveExamModuleBreakdown(
  records: TrainingRecord[],
  examId: string,
): ExamModuleProjection[] | null {
  const ref = normalizeExamRef(examId);
  if (!ref) return null;
  const moduleRecords = selectModuleLevelRecords(records).filter(
    (r) => resolveExamRef(r) === ref && resolveTrainingKind(r) === 'module',
  );
  if (moduleRecords.length === 0) return null;

  const groups = new Map<string, { module: string; total: number; errors: number }>();
  for (const r of moduleRecords) {
    const module = normalizeModule(r.module, r.subject, r.gradeLevel);
    if (!module) continue;
    const group = groups.get(module) ?? { module, total: 0, errors: 0 };
    group.total += questionCountOf(r);
    group.errors += errorCountOf(r);
    groups.set(module, group);
  }
  if (groups.size === 0) return null;
  return Array.from(groups.values()).map((g) => {
    const score = g.total === 0 ? 0 : Math.round(((g.total - g.errors) / g.total) * 1000) / 10;
    return { ...g, score, level: scoreToLevel(score) };
  });
}

/**
 * 测验页唯一口径：模块行投影优先，录入时保存的快照兜底。
 * 页面展示与修复任务生成都必须走这里，避免两处口径不一致。
 */
export function resolveExamModuleBreakdown(
  records: TrainingRecord[],
  examId: string,
  stored?: readonly ExamModuleProjection[] | null,
): ExamModuleProjection[] {
  return deriveExamModuleBreakdown(records, examId) ?? (stored ? [...stored] : []);
}

export interface ModuleStatsItem {
  subject: Subject;
  module: string;
  totalQuestions: number;
  totalErrors: number;
  correctRate: number | null;
  masteryScore: number | null;
  totalDurationMinutes: number;
  avgMinutesPerQuestion: number | null;
  sampleCount: number;
  lastSeenAt: string | null;
}

/**
 * 模块级聚合：排除整卷行、保留模块行，按一级模块归并。
 * 无题量样本时 correctRate / masteryScore / avgMinutesPerQuestion 为 null（不补 0）。
 */
export function buildModuleStats(records: TrainingRecord[]): ModuleStatsItem[] {
  // 模块级口径：同一棵作答树优先模块行、否则整卷行；不套用学科级的整卷优先。
  const moduleRecords = selectModuleLevelRecords(records);

  const groups = new Map<string, { subject: Subject; module: string; list: TrainingRecord[] }>();
  for (const r of moduleRecords) {
    const module = normalizeModule(r.module, r.subject, r.gradeLevel);
    if (!module || isPseudoModule(module)) continue;
    const key = `${r.subject}::${module}`;
    const group = groups.get(key) ?? { subject: r.subject, module, list: [] };
    group.list.push(r);
    groups.set(key, group);
  }

  const stats: ModuleStatsItem[] = [];
  for (const { subject, module, list } of groups.values()) {
    const totalQuestions = list.reduce((s, r) => s + questionCountOf(r), 0);
    const totalErrors = list.reduce((s, r) => s + errorCountOf(r), 0);
    const totalDurationMinutes = list.reduce((s, r) => s + (r.durationMinutes ?? 0), 0);
    const correctRate =
      totalQuestions === 0 ? null : (totalQuestions - totalErrors) / totalQuestions;
    const masteryScore = correctRate === null ? null : Math.round(correctRate * 100);
    const avgMinutesPerQuestion =
      totalQuestions === 0 ? null : +(totalDurationMinutes / totalQuestions).toFixed(2);
    const lastSeenAt = list.reduce<string | null>(
      (latest, r) => (latest === null || r.date > latest ? r.date : latest),
      null,
    );
    stats.push({
      subject,
      module,
      totalQuestions,
      totalErrors,
      correctRate,
      masteryScore,
      totalDurationMinutes,
      avgMinutesPerQuestion,
      sampleCount: list.length,
      lastSeenAt,
    });
  }
  return stats;
}

export interface WeeklyDelta {
  currentWeek: string;
  previousWeek: string | null;
  currentAcc: number;
  previousAcc: number | null;
  /** 百分数：15 表示 +15 个百分点 */
  deltaCorrectRate: number | null;
  deltaQuestions: number | null;
  deltaDurationMinutes: number | null;
}

/** 周一 00:00 起算的本地周键（结果形如 2026-11-09） */
function mondayWeekKey(dateISO: string): string {
  // 按本地年月日构造，避免 new Date('YYYY-MM-DD') 被当作 UTC 解析导致跨时区整周偏移
  const [y0, m0, d0] = dateISO.slice(0, 10).split('-').map(Number);
  const d = new Date(y0, (m0 ?? 1) - 1, d0 ?? 1);
  if (Number.isNaN(d.getTime())) return dateISO.slice(0, 10);
  const day = d.getDay(); // 0=周日
  const diff = day === 0 ? -6 : 1 - day;
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff);
  const y = monday.getFullYear();
  const m = String(monday.getMonth() + 1).padStart(2, '0');
  const dd = String(monday.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/**
 * 学科周环比：当前周 = 有数据的最近一周，上一周 = 次近一周。
 * 只有一周数据时 previousWeek / delta 相关字段为 null。
 */
export function buildWeeklyDelta(records: TrainingRecord[], subject: Subject): WeeklyDelta | null {
  const scoped = selectAggregationRecords(records).filter((r) => r.subject === subject);
  if (scoped.length === 0) return null;

  const buckets = new Map<string, TrainingRecord[]>();
  for (const r of scoped) {
    const key = mondayWeekKey(r.date);
    const list = buckets.get(key) ?? [];
    list.push(r);
    buckets.set(key, list);
  }
  const weeks = Array.from(buckets.keys()).sort().reverse();
  const currentWeek = weeks[0];
  const previousWeek = weeks[1] ?? null;

  const summarize = (list: TrainingRecord[]) => {
    const questions = list.reduce((s, r) => s + questionCountOf(r), 0);
    const errors = list.reduce((s, r) => s + errorCountOf(r), 0);
    const duration = list.reduce((s, r) => s + (r.durationMinutes ?? 0), 0);
    const acc = questions === 0 ? 0 : +(((questions - errors) / questions) * 100).toFixed(1);
    return { questions, duration, acc };
  };

  const current = summarize(buckets.get(currentWeek) ?? []);
  if (previousWeek === null) {
    return {
      currentWeek,
      previousWeek: null,
      currentAcc: current.acc,
      previousAcc: null,
      deltaCorrectRate: null,
      deltaQuestions: null,
      deltaDurationMinutes: null,
    };
  }
  const previous = summarize(buckets.get(previousWeek) ?? []);
  return {
    currentWeek,
    previousWeek,
    currentAcc: current.acc,
    previousAcc: previous.acc,
    deltaCorrectRate: +(current.acc - previous.acc).toFixed(1),
    deltaQuestions: current.questions - previous.questions,
    deltaDurationMinutes: current.duration - previous.duration,
  };
}

/** ============ F-05 / A3 限时达标 ============ */

/**
 * 推断标记判定统一委托给数据契约模块（src/domain/paperStructure.ts）：
 * 优先读结构化 `standardMinutesInferred`，历史记录缺该字段时回退 note 文本含「推断」。
 * 推断值不与真实用时混算，限时达标率只统计真实基准记录，推断记录单独计数。
 */
export function isInferredStandardMinutes(record: TrainingRecord): boolean {
  return isStandardMinutesInferred(record);
}

export function isTimedMet(record: TrainingRecord): boolean | null {
  if (record.standardMinutes === undefined || record.durationMinutes === undefined) return null;
  if (record.standardMinutes <= 0 || record.durationMinutes <= 0 || record.totalQuestions <= 0) return null;
  if (isInferredStandardMinutes(record)) return null;
  return record.durationMinutes <= record.standardMinutes;
}

export interface TimedCompliance {
  rate: number | null;
  /** 真实基准的有效样本数 */
  sampleSize: number;
  /** 被排除的推断基准记录数（不作为分母） */
  inferredSamples: number;
}

/** 仅统计可判定记录；推断基准与缺失基准都不进入分母，无样本时 rate=null */
export function timedComplianceRate(records: TrainingRecord[]): TimedCompliance {
  let met = 0;
  let sampleSize = 0;
  let inferredSamples = 0;
  for (const r of records) {
    if (isInferredStandardMinutes(r) && (r.standardMinutes ?? 0) > 0) {
      inferredSamples += 1;
      continue;
    }
    const result = isTimedMet(r);
    if (result === null) continue;
    sampleSize += 1;
    if (result) met += 1;
  }
  return {
    rate: sampleSize === 0 ? null : +((met / sampleSize) * 100).toFixed(1),
    sampleSize,
    inferredSamples,
  };
}

/** ============ F-08 / T1 目标分差 ============ */

export interface TargetGap {
  target: number;
  /** 无有效样本时为 null（不把缺失当 0 分展示） */
  current: number | null;
  gap: number | null;
  reached: boolean;
  /** 参与计算的有效题量（有效样本数） */
  sampleQuestions: number;
}

/**
 * 目标分为掌握度口径；targetScore 缺失或越界（<0 或 >100）返回 null。
 * current 为按题量加权的整体正确率；无有效样本时 current/gap 为 null，由 UI 显示「暂无样本」。
 */
export function computeTargetGap(stats: SubjectStats[], targetScore?: number): TargetGap | null {
  if (targetScore === undefined || targetScore === null) return null;
  if (!Number.isFinite(targetScore) || targetScore < 0 || targetScore > 100) return null;

  const totalQuestions = stats.reduce((s, item) => s + item.totalQuestions, 0);
  const totalCorrect = stats.reduce((s, item) => s + (item.totalQuestions - item.totalErrors), 0);
  if (totalQuestions === 0) {
    return { target: targetScore, current: null, gap: null, reached: false, sampleQuestions: 0 };
  }
  const current = Math.round((totalCorrect / totalQuestions) * 100);
  const gap = +(targetScore - current).toFixed(1);
  return { target: targetScore, current, gap, reached: gap <= 0, sampleQuestions: totalQuestions };
}

export interface TargetPlan {
  targetScore: number;
  examDate?: string;
}

function isValidTarget(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

/**
 * 从考试报名中解析指定科目的目标分与考试时间（0-100，掌握度口径）：
 * 1) 有 `subjectPlans` 的新记录只认该科目，绝不跨科目回退；
 * 2) 无 `subjectPlans` 的老记录，顶层 `targetScore` 作为该科目的历史目标；
 * 优先取最近一场未来考试，其次取最近一次已设置目标的报名；
 * 只取当前学员的记录，避免多学员串号；无有效目标返回 undefined。
 */
export function resolveTargetPlan(
  registrations: ExamRegistration[],
  studentId: string | undefined,
  subject: Subject,
  today = new Date().toISOString().slice(0, 10),
): TargetPlan | undefined {
  const candidates: TargetPlan[] = [];
  for (const r of registrations) {
    if (studentId !== undefined && r.studentId !== studentId) continue;
    if (r.subjectPlans) {
      const plan = r.subjectPlans[subject];
      // 已分科记录：该科目没填目标分就不参与，避免用行测目标分去算申论
      if (!plan || !isValidTarget(plan.targetScore)) continue;
      candidates.push({ targetScore: plan.targetScore, examDate: plan.examDate ?? r.examDate });
    } else if (isValidTarget(r.targetScore)) {
      candidates.push({ targetScore: r.targetScore, examDate: r.examDate });
    }
  }
  if (candidates.length === 0) return undefined;
  const dateOf = (c: TargetPlan) => c.examDate ?? '';
  const upcoming = candidates.filter((c) => dateOf(c) >= today).sort((a, b) => dateOf(a).localeCompare(dateOf(b)));
  if (upcoming.length > 0) return upcoming[0];
  return [...candidates].sort((a, b) => dateOf(b).localeCompare(dateOf(a)))[0];
}

/** ============ F-09 / V1 时间分配 ============ */
export interface TimeAllocationItem {
  module: string;
  totalMinutes: number;
  share: number;
  avgMinutesPerQuestion: number | null;
  sessionCount: number;
}

/**
 * 仅统计有效用时（durationMinutes > 0），按模块级口径去重（整卷与模块并存时保留模块明细）、
 * 按一级模块归并；share 以有效总时长为分母，空集合返回 []。
 * 卷型/活动类型（整卷、错题复盘）不是考点模块，统一收进 `整卷` / `错题复盘` 两个整体桶，
 * 保证总时长不丢但不会以伪模块名出现在时间分配里。
 */
export function buildTimeAllocation(records: TrainingRecord[]): TimeAllocationItem[] {
  const timed = selectModuleLevelRecords(records).filter((r) => (r.durationMinutes ?? 0) > 0);

  const groups = new Map<string, { module: string; minutes: number; questions: number; sessions: number }>();
  for (const r of timed) {
    const normalized = normalizeModule(r.module, r.subject, r.gradeLevel);
    if (!normalized) continue;
    const module = normalized.startsWith('错题复盘')
      ? '错题复盘'
      : normalized === '行测整卷'
        ? '整卷'
        : normalized;
    const group = groups.get(module) ?? { module, minutes: 0, questions: 0, sessions: 0 };
    group.minutes += r.durationMinutes ?? 0;
    group.questions += r.totalQuestions;
    group.sessions += 1;
    groups.set(module, group);
  }

  const totalMinutes = Array.from(groups.values()).reduce((s, g) => s + g.minutes, 0);
  if (totalMinutes === 0) return [];

  return Array.from(groups.values())
    .map((g) => ({
      module: g.module,
      totalMinutes: +g.minutes.toFixed(1),
      share: +((g.minutes / totalMinutes) * 100).toFixed(1),
      avgMinutesPerQuestion: g.questions === 0 ? null : +(g.minutes / g.questions).toFixed(2),
      sessionCount: g.sessions,
    }))
    .sort((a, b) => b.totalMinutes - a.totalMinutes);
}

/** ============ F-07 / S1 申论四维 ============ */

export interface SubjectiveDimensionSummary {
  samples: number;
  avg: {
    points: number | null;
    structure: number | null;
    language: number | null;
    logic: number | null;
  };
  weakest: string | null;
}

const DIMENSION_KEYS = ['points', 'structure', 'language', 'logic'] as const;

export type SubjectiveDimensionKey = (typeof DIMENSION_KEYS)[number];

/** 申论四维中文名（「四维评分汇总」卡与雷达共用，避免两处文案漂移） */
export const SUBJECTIVE_DIMENSION_LABEL: Record<SubjectiveDimensionKey, string> = {
  points: '要点',
  structure: '结构',
  language: '语言',
  logic: '逻辑',
};

/** 四维雷达：轴就是四维本身，样本数与「四维评分汇总」一致 */
export interface DimensionRadar {
  slices: AbilityRadarSlice[];
  /** 参与平均的样本数（申论=至少填了一维的作答数；面试=至少有一维评分的记录数） */
  samples: number;
}

/**
 * 只统计存在 dimensionScores 的作答；每维只对已填值求平均；
 * weakest 为均值最低的维度（键名），无样本时为 null。
 */
export function buildSubjectiveDimensions(records: SubjectiveAnswer[]): SubjectiveDimensionSummary {
  // 只有至少填了一个维度分的作答才计入样本，避免空对象抬高 samples
  const scoped = records.filter(
    (r) =>
      r.dimensionScores !== undefined &&
      DIMENSION_KEYS.some((key) => {
        const v = r.dimensionScores?.[key];
        return typeof v === 'number' && Number.isFinite(v);
      }),
  );
  const avg = { points: null as number | null, structure: null as number | null, language: null as number | null, logic: null as number | null };

  if (scoped.length === 0) return { samples: 0, avg, weakest: null };

  for (const key of DIMENSION_KEYS) {
    const values = scoped
      .map((r) => r.dimensionScores?.[key])
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    avg[key] = values.length === 0 ? null : +(values.reduce((s, v) => s + v, 0) / values.length).toFixed(1);
  }

  const ranked = DIMENSION_KEYS.filter((k) => avg[k] !== null).sort((a, b) => (avg[a] as number) - (avg[b] as number));
  return { samples: scoped.length, avg, weakest: ranked[0] ?? null };
}

/**
 * 申论四维雷达切片：与「四维评分汇总」卡**同源**（buildSubjectiveDimensions）。
 *
 * 为什么不是「题型得分雷达」：题型是 5 个（归纳概括 / 综合分析 / …），作答少时轴长短不齐，
 * 且老记录缺题型会整条不计；四维是每条作答都填的、「四维评分汇总」卡已经在用的口径，
 * 两个面板对同一批数据必须给出同一组数字，用户才能对照。
 * 缺失维度不画轴（不补 0）：补 0 会在图上造出「这一维很弱」的假象。
 */
export function buildSubjectiveDimensionRadar(records: SubjectiveAnswer[]): DimensionRadar {
  const summary = buildSubjectiveDimensions(records);
  const slices = DIMENSION_KEYS.flatMap((key) => {
    const score = summary.avg[key];
    return score === null
      ? []
      : [{ key, label: SUBJECTIVE_DIMENSION_LABEL[key], score }];
  });
  return { slices, samples: summary.samples };
}

export interface SubjectiveMastery {
  /** 0-100 掌握度 */
  score: number | null;
  /** rating: 四维评分均值；paperScore: 无四维时套卷得分率；training: 两处都没有时退回训练记录；none: 全部无样本 */
  source: 'rating' | 'paperScore' | 'training' | 'none';
  /** 参与计算的样本数（rating 为有维度分的作答数，paperScore 为有得分/满分的套卷数） */
  ratedCount: number;
  /** 该次作答没有维度分、退回训练记录的作答数（仅用于提示） */
  unratedCount: number;
  /** 单题作答数（mode 缺省视为单题） */
  singleCount: number;
  /** 套卷作答数 */
  paperCount: number;
  dims: SubjectiveDimensionSummary;
}

/** 单题 / 套卷的作答构成（用于页面标注统计口径，不改变任何既有指标） */
export interface SubjectiveComposition {
  singleCount: number;
  paperCount: number;
  /** 有维度分的单题 / 套卷数量 */
  singleRated: number;
  paperRated: number;
  /** 有得分与满分的套卷数量（可退回得分率） */
  paperWithScore: number;
}

export function buildSubjectiveComposition(records: SubjectiveAnswer[]): SubjectiveComposition {
  const isPaper = (r: SubjectiveAnswer) => r.mode === 'paper';
  const hasDims = (r: SubjectiveAnswer) =>
    r.dimensionScores !== undefined &&
    DIMENSION_KEYS.some((key) => {
      const v = r.dimensionScores?.[key];
      return typeof v === 'number' && Number.isFinite(v);
    });
  const hasScore = (r: SubjectiveAnswer) =>
    typeof r.paperScore === 'number' &&
    Number.isFinite(r.paperScore) &&
    typeof r.paperFullMark === 'number' &&
    Number.isFinite(r.paperFullMark) &&
    r.paperFullMark > 0;
  const papers = records.filter(isPaper);
  return {
    singleCount: records.length - papers.length,
    paperCount: papers.length,
    singleRated: records.filter((r) => !isPaper(r) && hasDims(r)).length,
    paperRated: papers.filter(hasDims).length,
    paperWithScore: papers.filter(hasScore).length,
  };
}

/**
 * 申论掌握度口径（2026-11-09 统一）：
 * 1. 优先用 `subjectiveAnswers` 的四维评分：取各维均值的平均数（有分的维度才参与）；
 *    套卷同样走这一口径——单题与套卷谁有维度分谁参与，两者都有时四维永远优先于卷面得分率；
 * 2. 完全没有维度分时，套卷若有得分/满分，用得分率（得分 / 满分 × 100）的均值；
 * 3. 以上都没有时，退回该学科训练记录的掌握度（`aggregateBySubject` 同口径）；
 * 4. 全部无样本时返回 null，由页面显示空态，不伪造数字。
 *
 * 注意：这里只读两个 store，不写入、不生成副本，也不改变训练记录统计。
 */
export function buildSubjectiveMastery(
  answers: SubjectiveAnswer[],
  trainings: TrainingRecord[],
): SubjectiveMastery {
  const dims = buildSubjectiveDimensions(answers);
  const composition = buildSubjectiveComposition(answers);
  if (dims.samples > 0) {
    const values = DIMENSION_KEYS.map((k) => dims.avg[k]).filter((v): v is number => v !== null);
    const avg = values.length === 0 ? null : values.reduce((s, v) => s + v, 0) / values.length;
    return {
      score: avg === null ? null : Math.round(avg * 10) / 10,
      source: 'rating',
      ratedCount: dims.samples,
      unratedCount: answers.length - dims.samples,
      singleCount: composition.singleCount,
      paperCount: composition.paperCount,
      dims,
    };
  }
  // 无四维：套卷得分率兜底（仅套卷有卷面分，单题没有得分字段）
  const rates = answers
    .filter(
      (r) =>
        r.mode === 'paper' &&
        typeof r.paperScore === 'number' &&
        Number.isFinite(r.paperScore) &&
        typeof r.paperFullMark === 'number' &&
        Number.isFinite(r.paperFullMark) &&
        r.paperFullMark > 0,
    )
    .map((r) => Math.max(0, Math.min(1, (r.paperScore as number) / (r.paperFullMark as number))) * 100);
  if (rates.length > 0) {
    return {
      score: Math.round((rates.reduce((s, v) => s + v, 0) / rates.length) * 10) / 10,
      source: 'paperScore',
      ratedCount: rates.length,
      unratedCount: answers.length - rates.length,
      singleCount: composition.singleCount,
      paperCount: composition.paperCount,
      dims,
    };
  }
  const stats = aggregateBySubject(trainings).find((s) => s.subject === 'shenlun');
  return {
    score: stats ? stats.masteryScore : null,
    source: stats ? 'training' : 'none',
    ratedCount: 0,
    unratedCount: answers.length,
    singleCount: composition.singleCount,
    paperCount: composition.paperCount,
    dims,
  };
}

/** 题目级作答条目（单题一条；套卷按每道分题拆一条） */
export interface SubjectiveQuestionEntry {
  questionKey: string | null;
  questionType: string;
  questionNo?: string;
  paperSource?: string;
  paperYear?: string;
  answeredAt: string;
  recordId: string;
  studentId?: string;
  content: string;
  score?: number;
  fullMark?: number;
  /** 卷面得分率（0-100），无得分/满分时为 null */
  scoreRate: number | null;
  /** 题目级四维，缺省继承整卷四维 */
  dims: SubjectiveDimensionScores;
  rated: boolean;
  /** true=来自套卷的分题，false=单题记录 */
  isPaperQuestion: boolean;
  /** 解析后的失分原因：题目级非空时优先，否则继承整卷级；空数组=未记录错因 */
  errorCategories: ErrorCategory[];
  /** true=错因来自整卷级继承 */
  errorInherited: boolean;
}

export interface SubjectiveTypeStat {
  questionType: string;
  /** 该题型的作答次数（单题 + 套卷分题，各计 1 次） */
  attempts: number;
  singleCount: number;
  paperQuestionCount: number;
  /** 有得分/满分的次数 */
  scoreSamples: number;
  avgScoreRate: number | null;
  /** 有四维评分的次数 */
  dimSamples: number;
  avgDims: Record<'points' | 'structure' | 'language' | 'logic', number | null>;
}

export interface SubjectiveQuestionHistory {
  questionKey: string;
  questionType: string;
  paperSource?: string;
  questionNo?: string;
  attempts: number;
  firstAnsweredAt: string;
  latestAnsweredAt: string;
  entries: SubjectiveQuestionEntry[];
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * 把 subjectiveAnswers 摊平成题目级条目：
 * - 单题：一条记录 = 一次作答；
 * - 套卷：paperQuestions 的每一题 = 一次作答，四维缺省继承整卷四维；
 * - 老记录没有 questionKey / questionType → questionKey=null、题型「未分类」。
 */
export function flattenSubjectiveQuestions(records: SubjectiveAnswer[]): SubjectiveQuestionEntry[] {
  const entries: SubjectiveQuestionEntry[] = [];
  for (const r of records) {
    const answeredAt = r.answeredAt ?? r.createdAt ?? `${r.date}T00:00:00.000Z`;
    if (r.mode === 'paper') {
      const source = r.paperSource ?? r.paperTitle;
      const recordErrors = categoriesOf(r);
      for (const q of Array.isArray(r.paperQuestions) ? r.paperQuestions : []) {
        if (!q) continue; // 历史数据里分题可能整条是 null
        const questionErrors = categoriesOf(q);
        const scoreValid =
          typeof q.score === 'number' && Number.isFinite(q.score) &&
          typeof q.fullMark === 'number' && Number.isFinite(q.fullMark) && q.fullMark > 0;
        entries.push({
          questionKey: q.questionKey ?? null,
          questionType: displayQuestionType(q.questionType),
          questionNo: q.no,
          paperSource: source,
          paperYear: r.paperYear,
          answeredAt,
          recordId: r.id,
          studentId: r.studentId,
          content: q.content ?? '',
          score: q.score,
          fullMark: q.fullMark,
          scoreRate: scoreValid ? round1(Math.max(0, Math.min(1, (q.score as number) / (q.fullMark as number))) * 100) : null,
          dims: q.dimensionScores ?? r.dimensionScores ?? {},
          rated: hasAnyDimension(q.dimensionScores ?? r.dimensionScores),
          isPaperQuestion: true,
          errorCategories: questionErrors.length > 0 ? questionErrors : recordErrors,
          errorInherited: questionErrors.length === 0 && recordErrors.length > 0,
        });
      }
      continue;
    }
    entries.push({
      questionKey: r.questionKey ?? null,
      questionType: displayQuestionType(r.questionType),
      questionNo: r.questionNo,
      paperSource: r.paperSource,
      paperYear: r.paperYear,
      answeredAt,
      recordId: r.id,
      studentId: r.studentId,
      content: r.content,
      scoreRate: null,
      dims: r.dimensionScores ?? {},
      rated: hasAnyDimension(r.dimensionScores),
      isPaperQuestion: false,
      errorCategories: categoriesOf(r),
      errorInherited: false,
    });
  }
  return entries;
}

function hasAnyDimension(dims?: SubjectiveDimensionScores): boolean {
  if (!dims) return false;
  return DIMENSION_KEYS.some((k) => typeof dims[k] === 'number' && Number.isFinite(dims[k]));
}

/** 按题型聚合：得分率与四维评分，「未分类」不参与（页面单独标注数量） */
export function buildSubjectiveByType(records: SubjectiveAnswer[]): SubjectiveTypeStat[] {
  const groups = new Map<string, SubjectiveQuestionEntry[]>();
  for (const e of flattenSubjectiveQuestions(records)) {
    if (!isClassifiedType(e.questionType)) continue;
    const arr = groups.get(e.questionType) ?? [];
    arr.push(e);
    groups.set(e.questionType, arr);
  }
  return Array.from(groups.entries())
    .map(([questionType, list]) => {
      const scored = list.filter((e) => e.scoreRate !== null);
      const rated = list.filter((e) => e.rated);
      const avgDims = {} as SubjectiveTypeStat['avgDims'];
      for (const key of DIMENSION_KEYS) {
        const values = rated
          .map((e) => e.dims[key])
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        avgDims[key] = values.length === 0 ? null : round1(values.reduce((s, v) => s + v, 0) / values.length);
      }
      return {
        questionType,
        attempts: list.length,
        singleCount: list.filter((e) => !e.isPaperQuestion).length,
        paperQuestionCount: list.filter((e) => e.isPaperQuestion).length,
        scoreSamples: scored.length,
        avgScoreRate:
          scored.length === 0 ? null : round1(scored.reduce((s, e) => s + (e.scoreRate as number), 0) / scored.length),
        dimSamples: rated.length,
        avgDims,
      };
    })
    .sort((a, b) => b.attempts - a.attempts);
}

/**
 * 按 questionKey 自动形成版本链：同一 key 的作答按 answeredAt 升序排成版本序列。
 * 没有 questionKey 的老记录不进入这里（页面仍按记录链展示）。
 */
export function buildSubjectiveQuestionHistory(records: SubjectiveAnswer[]): SubjectiveQuestionHistory[] {
  const groups = new Map<string, SubjectiveQuestionEntry[]>();
  for (const e of flattenSubjectiveQuestions(records)) {
    if (!e.questionKey) continue;
    const arr = groups.get(e.questionKey) ?? [];
    arr.push(e);
    groups.set(e.questionKey, arr);
  }
  return Array.from(groups.entries())
    .map(([questionKey, list]) => {
      const sorted = [...list].sort((a, b) => a.answeredAt.localeCompare(b.answeredAt));
      const latest = sorted[sorted.length - 1];
      return {
        questionKey,
        questionType: latest.questionType,
        paperSource: latest.paperSource,
        questionNo: latest.questionNo,
        attempts: sorted.length,
        firstAnsweredAt: sorted[0].answeredAt,
        latestAnsweredAt: latest.answeredAt,
        entries: sorted,
      };
    })
    .sort((a, b) => b.latestAnsweredAt.localeCompare(a.latestAnsweredAt));
}

/** ============ 申论错因：新作答 + 历史训练记录的只读合并口径 ============ */

export interface SubjectiveErrorStat {
  category: ErrorCategory;
  /** 出现次数（按题目计次；套卷的整卷级错因会摊到每道分题） */
  count: number;
  /** 占全部错因选择次数的比例（0-100） */
  share: number;
  /** 来自申论作答（新入口）的次数 */
  answerCount: number;
  /** 来自历史申论训练记录的次数 */
  trainingCount: number;
}

export interface SubjectiveErrorTypeRow {
  questionType: string;
  /** 该题型下「有错因记录」的作答次数（用于交叉分析，不是该题型总作答次数） */
  attempts: number;
  counts: Array<{ category: ErrorCategory; count: number }>;
}

export interface SubjectiveErrorSummary {
  /** 错因选择总次数 = answerSelections + trainingSelections */
  selections: number;
  answerSelections: number;
  trainingSelections: number;
  /** 新作答摊平后的题目级条目数 */
  answerEntries: number;
  /** 新作答中未记录错因的条目数（老记录 / 选填未选） */
  untaggedEntries: number;
  /** 套卷题目级未填、继承整卷级错因的条目数 */
  inheritedEntries: number;
  /** 有错因的历史申论训练记录数 */
  trainingRecords: number;
  rows: SubjectiveErrorStat[];
  byType: SubjectiveErrorTypeRow[];
}

/**
 * 错因汇总（只读合并）：
 * - 新作答：按题目级摊平，题目级错因优先，缺省继承整卷级；
 * - 历史申论训练记录：读取时并入，不迁移、不回写、不修改原记录；
 * - 历史训练记录只有 questionType 命中申论题型枚举时才参与「题型 × 错因」交叉。
 */
export function buildSubjectiveErrorStats(
  records: SubjectiveAnswer[],
  trainings: TrainingRecord[] = [],
): SubjectiveErrorSummary {
  const entries = flattenSubjectiveQuestions(records);
  const totals = new Map<ErrorCategory, { answer: number; training: number }>();
  const typeCounts = new Map<string, { attempts: number; counts: Map<ErrorCategory, number> }>();
  let answerSelections = 0;
  let trainingSelections = 0;
  let untaggedEntries = 0;
  let inheritedEntries = 0;

  const bump = (category: ErrorCategory, source: 'answer' | 'training') => {
    const cur = totals.get(category) ?? { answer: 0, training: 0 };
    cur[source] += 1;
    totals.set(category, cur);
  };
  const typeBucket = (questionType: string) => {
    const cur = typeCounts.get(questionType) ?? { attempts: 0, counts: new Map<ErrorCategory, number>() };
    typeCounts.set(questionType, cur);
    return cur;
  };

  for (const e of entries) {
    if (e.errorCategories.length === 0) {
      untaggedEntries += 1;
      continue;
    }
    if (e.errorInherited) inheritedEntries += 1;
    answerSelections += e.errorCategories.length;
    const bucket = isClassifiedType(e.questionType) ? typeBucket(e.questionType) : null;
    if (bucket) bucket.attempts += 1;
    for (const category of e.errorCategories) {
      bump(category, 'answer');
      if (bucket) bucket.counts.set(category, (bucket.counts.get(category) ?? 0) + 1);
    }
  }

  const trainingRecords = trainings.filter(
    (t) => t.subject === 'shenlun' && (t.errorCategories?.length ?? 0) > 0,
  );
  for (const t of trainingRecords) {
    trainingSelections += t.errorCategories.length;
    const type = t.questionType?.trim() ?? '';
    const bucket = (SHENLUN_QUESTION_TYPES as readonly string[]).includes(type) ? typeBucket(type) : null;
    if (bucket) bucket.attempts += 1;
    for (const category of t.errorCategories) {
      bump(category, 'training');
      if (bucket) bucket.counts.set(category, (bucket.counts.get(category) ?? 0) + 1);
    }
  }

  const selections = answerSelections + trainingSelections;
  const rows: SubjectiveErrorStat[] = Array.from(totals.entries())
    .map(([category, v]) => ({
      category,
      count: v.answer + v.training,
      share: selections === 0 ? 0 : round1(((v.answer + v.training) / selections) * 100),
      answerCount: v.answer,
      trainingCount: v.training,
    }))
    .sort((a, b) => b.count - a.count);

  const byType: SubjectiveErrorTypeRow[] = Array.from(typeCounts.entries())
    .map(([questionType, v]) => ({
      questionType,
      attempts: v.attempts,
      counts: Array.from(v.counts.entries())
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count),
    }))
    .sort((a, b) => b.attempts - a.attempts);

  return {
    selections,
    answerSelections,
    trainingSelections,
    answerEntries: entries.length,
    untaggedEntries,
    inheritedEntries,
    trainingRecords: trainingRecords.length,
    rows,
    byType,
  };
}

/** ============ 面试：独立统计口径（不与申论掌握度混算） ============ */

const INTERVIEW_DIMENSION_KEYS = ['content', 'structure', 'expression', 'fluency'] as const;

export type InterviewDimensionKey = (typeof INTERVIEW_DIMENSION_KEYS)[number];

/** 面试四维中文名（与面试记录页一致：内容 / 结构 / 表达 / 流畅） */
export const INTERVIEW_DIMENSION_LABEL: Record<InterviewDimensionKey, string> = {
  content: '内容',
  structure: '结构',
  expression: '表达',
  fluency: '流畅',
};

/** 单条记录某个维度的有效分：自评/他评都在时取平均，只有一方时取该方，都没有为 null */
function interviewDimensionValue(record: InterviewRecord, key: InterviewDimensionKey): number | null {
  const self = record.selfScore?.[key];
  const teacher = record.teacherScore?.[key];
  const selfValid = typeof self === 'number' && Number.isFinite(self) && self > 0 ? self : null;
  const teacherValid = typeof teacher === 'number' && Number.isFinite(teacher) && teacher > 0 ? teacher : null;
  if (selfValid !== null && teacherValid !== null) return (selfValid + teacherValid) / 2;
  return selfValid ?? teacherValid;
}

/**
 * 面试四维雷达：与 interviewScorePercent 同一取值口径（自评/他评各自取平均后按 5 分制折算），
 * 区别只是这里不把四维压成一个数，而是保留每一维 —— 综合得分 68 分看不出问题在「内容」还是「流畅」。
 */
export function buildInterviewDimensionRadar(records: InterviewRecord[]): DimensionRadar {
  let samples = 0;
  const buckets = new Map<InterviewDimensionKey, number[]>();

  for (const record of records) {
    let rated = false;
    for (const key of INTERVIEW_DIMENSION_KEYS) {
      const value = interviewDimensionValue(record, key);
      if (value === null) continue;
      rated = true;
      const bucket = buckets.get(key) ?? [];
      bucket.push(value);
      buckets.set(key, bucket);
    }
    if (rated) samples += 1;
  }

  const slices = INTERVIEW_DIMENSION_KEYS.flatMap((key) => {
    const values = buckets.get(key) ?? [];
    if (values.length === 0) return [];
    const percent = round1(((values.reduce((s, v) => s + v, 0) / values.length) / 5) * 100);
    return [{ key, label: INTERVIEW_DIMENSION_LABEL[key], score: percent }];
  });

  return { slices, samples };
}

/** 面试作答时间：优先录入时采集的 answeredAt，老记录退回 createdAt */
export const interviewAnsweredAt = (r: InterviewRecord): string =>
  r.answeredAt ?? r.createdAt ?? `${r.date}T00:00:00.000Z`;

/**
 * 面试综合得分（0-100）：每个维度自评/他评都在时取平均，仅一方时取该方；
 * 再对四个维度取平均后按 5 分制折算百分比。没有任何有效评分为 null。
 */
export function interviewScorePercent(record: InterviewRecord): number | null {
  const values: number[] = [];
  for (const key of INTERVIEW_DIMENSION_KEYS) {
    const value = interviewDimensionValue(record, key);
    if (value !== null) values.push(value);
  }
  if (values.length === 0) return null;
  return round1(((values.reduce((s, v) => s + v, 0) / values.length) / 5) * 100);
}

export interface InterviewTypeStat {
  questionType: string;
  attempts: number;
  ratedCount: number;
  /** 综合得分（0-100），无双评/自评时为 null */
  avgScore: number | null;
}

export interface InterviewTagStat {
  tag: string;
  count: number;
  share: number;
}

export interface InterviewStats {
  total: number;
  /** 题型命中面试枚举的记录数 */
  classifiedCount: number;
  /** 题型不在枚举内（含老自由文本）的记录数 */
  unclassifiedTypeCount: number;
  /** 缺 questionKey（无来源/题号）的记录数，不参与自动版本链 */
  withoutKeyCount: number;
  ratedCount: number;
  avgScore: number | null;
  selfCount: number;
  teacherCount: number;
  bothCount: number;
  byType: InterviewTypeStat[];
  tags: InterviewTagStat[];
  tagSelections: number;
  /** 未记录面试错因的记录数 */
  untaggedCount: number;
}

export function buildInterviewStats(records: InterviewRecord[]): InterviewStats {
  const byTypeMap = new Map<string, { attempts: number; scores: number[] }>();
  const tagCounts = new Map<string, number>();
  let classifiedCount = 0;
  let withoutKeyCount = 0;
  let ratedCount = 0;
  let scoreSum = 0;
  let selfCount = 0;
  let teacherCount = 0;
  let bothCount = 0;
  let tagSelections = 0;
  let untaggedCount = 0;

  for (const r of records) {
    const type = r.questionType?.trim() ?? '';
    const typeClassified = (INTERVIEW_QUESTION_TYPES as readonly string[]).includes(type);
    if (!r.questionKey) withoutKeyCount += 1;
    if (typeClassified) {
      classifiedCount += 1;
      const bucket = byTypeMap.get(type) ?? { attempts: 0, scores: [] };
      bucket.attempts += 1;
      const score = interviewScorePercent(r);
      if (score !== null) bucket.scores.push(score);
      byTypeMap.set(type, bucket);
    }
    const score = interviewScorePercent(r);
    if (score !== null) {
      ratedCount += 1;
      scoreSum += score;
    }
    const hasSelf = !!r.selfScore;
    const hasTeacher = !!r.teacherScore;
    if (hasSelf) selfCount += 1;
    if (hasTeacher) teacherCount += 1;
    if (hasSelf && hasTeacher) bothCount += 1;
    const tags = r.errorTags ?? [];
    if (tags.length === 0) untaggedCount += 1;
    else tagSelections += tags.length;
    for (const tag of tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }

  const byType: InterviewTypeStat[] = Array.from(byTypeMap.entries())
    .map(([questionType, v]) => ({
      questionType,
      attempts: v.attempts,
      ratedCount: v.scores.length,
      avgScore:
        v.scores.length === 0 ? null : round1(v.scores.reduce((s, n) => s + n, 0) / v.scores.length),
    }))
    .sort((a, b) => b.attempts - a.attempts);

  const tags: InterviewTagStat[] = Array.from(tagCounts.entries())
    .map(([tag, count]) => ({
      tag,
      count,
      share: tagSelections === 0 ? 0 : round1((count / tagSelections) * 100),
    }))
    .sort((a, b) => b.count - a.count);

  return {
    total: records.length,
    classifiedCount,
    unclassifiedTypeCount: records.length - classifiedCount,
    withoutKeyCount,
    ratedCount,
    avgScore: ratedCount === 0 ? null : round1(scoreSum / ratedCount),
    selfCount,
    teacherCount,
    bothCount,
    byType,
    tags,
    tagSelections,
    untaggedCount,
  };
}

export interface InterviewHistoryGroup {
  questionKey: string;
  questionType: string;
  paperSource?: string;
  questionNo?: string;
  attempts: number;
  firstAnsweredAt: string;
  latestAnsweredAt: string;
  entries: InterviewRecord[];
}

/** 面试自动版本链：同一 questionKey 按作答时间升序排版本，不依赖 parentId */
export function buildInterviewQuestionHistory(records: InterviewRecord[]): InterviewHistoryGroup[] {
  const groups = new Map<string, InterviewRecord[]>();
  for (const r of records) {
    if (!r.questionKey) continue;
    const arr = groups.get(r.questionKey) ?? [];
    arr.push(r);
    groups.set(r.questionKey, arr);
  }
  return Array.from(groups.entries())
    .map(([questionKey, list]) => {
      const sorted = [...list].sort((a, b) => interviewAnsweredAt(a).localeCompare(interviewAnsweredAt(b)));
      const latest = sorted[sorted.length - 1];
      return {
        questionKey,
        questionType: latest.questionType,
        paperSource: latest.paperSource,
        questionNo: latest.questionNo,
        attempts: sorted.length,
        firstAnsweredAt: interviewAnsweredAt(sorted[0]),
        latestAnsweredAt: interviewAnsweredAt(latest),
        entries: sorted,
      };
    })
    .sort((a, b) => b.latestAnsweredAt.localeCompare(a.latestAnsweredAt));
}

export function calcErrorRecurrence(
  records: TrainingRecord[],
  category: ErrorCategory,
  window: number = 20,
): number {
  const recent = records.slice(0, window);
  if (recent.length === 0) return 0;
  // 历史训练记录可能没有 errorCategories（早于错因字段），缺失按「无错因」计，避免整页抛异常
  const hits = recent.filter((r) => (r.errorCategories ?? []).includes(category)).length;
  return hits / recent.length;
}

export function buildRadarSlices(
  records: TrainingRecord[],
  abilities: AbilitySnapshot[],
  gradeLevel: GradeLevel,
  subject: Subject,
  targetScore?: number,
): AbilityRadarSlice[] {
  const dims = getRadarDimensions(gradeLevel, subject);
  if (dims.length === 0) return [];

  // 去重口径（验收缺陷 #7）：模块兜底统计前先剔除与模块行重复的整卷行，
  // 此前直接用原始记录导致整卷+模块被重复计入。
  const scoped = selectModuleLevelRecords(records).filter((r) => r.subject === subject);
  // 与能力中心一致：按归一化路径去重，避免 `xingce/言语理解` 与
  // `xingce/言语理解与表达` 被当成两个能力点重复平均（2026-11-13 线上 9 组重复路径）。
  const abilityByPath = new Map<string, AbilitySnapshot>();
  for (const a of abilities) {
    if (a.subject !== subject) continue;
    const key = normalizeAbilityPath(a.abilityPath, subject, gradeLevel);
    const prev = abilityByPath.get(key);
    if (!prev || a.evaluationTime > prev.evaluationTime) {
      abilityByPath.set(key, a);
    }
  }

  return dims.map((dim) => {
    // 口径（2026-12-03 调整）：优先用窗口内训练记录算真实正确率，
    // 能力快照只在完全没有训练记录时兜底。
    // 原因：快照是人工/系统评估值，与用户在「各模块正确率」卡看到的数字口径不同，
    // 两处对同一模块给出不同分数会让雷达图显得「对不上」。
    const moduleRecs = scoped.filter(
      (r) => dim.modules.some((m) => normalizeModule(r.module, subject, gradeLevel) === m),
    );
    const q = moduleRecs.reduce((s, r) => s + questionCountOf(r), 0);
    const err = moduleRecs.reduce((s, r) => s + errorCountOf(r), 0);
    let score = 0;
    if (q > 0) {
      score = Math.round(((q - err) / q) * 100);
    } else {
      const relatedSnapshots = Array.from(abilityByPath.values()).filter((a) =>
        dim.modules.some((m) => pathBelongsToModule(a.abilityPath, m, subject, gradeLevel)),
      );
      score =
        relatedSnapshots.length > 0
          ? Math.round(relatedSnapshots.reduce((s, a) => s + a.score, 0) / relatedSnapshots.length)
          : 50;
    }
    return {
      key: dim.key,
      label: `${dim.label} · ${dim.weight}%`,
      weight: dim.weight,
      score,
      // 目标线统一读报名 targetScore；未设置时不画目标线（不再写死 80）
      ...(targetScore !== undefined ? { targetScore } : {}),
    };
  });
}

export function buildGrowthSeries(records: TrainingRecord[], subject: Subject) {
  // 去重口径（验收缺陷 #7）：增长曲线此前用原始记录，整卷+模块重复计入；
  // 与学科统计统一走 A1 学科级去重。
  const scoped = selectAggregationRecords(records).filter((r) => r.subject === subject);
  const buckets = new Map<string, TrainingRecord[]>();
  for (const r of scoped) {
    const week = weekKey(r.date);
    const list = buckets.get(week) ?? [];
    list.push(r);
    buckets.set(week, list);
  }
  const raw = Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, list]) => {
      const q = list.reduce((s, r) => s + questionCountOf(r), 0);
      const err = list.reduce((s, r) => s + errorCountOf(r), 0);
      const score = q === 0 ? 0 : Math.round(((q - err) / q) * 100);
      const unfamiliarList = list.filter((r) => r.isUnfamiliar);
      const uq = unfamiliarList.reduce((s, r) => s + questionCountOf(r), 0);
      const ue = unfamiliarList.reduce((s, r) => s + errorCountOf(r), 0);
      const unfamiliar = uq === 0 ? score : Math.round(((uq - ue) / uq) * 100);
      return { week, score, unfamiliar, samples: q };
    });
  // V5.11 §18 + §30.9(九段心法·涌现) · 涌现点标注
  // 需要有前置至少 5 周的样本, 且当前分数比前 5 周均值高 ≥ 12 分, 视为"非线性跃迁"
  return raw.map((pt, idx) => {
    if (idx < 5) return { ...pt, emergence: false as const };
    const prev = raw.slice(Math.max(0, idx - 5), idx);
    const enoughSamples = prev.every((p) => p.samples > 0) && pt.samples > 0;
    if (!enoughSamples) return { ...pt, emergence: false as const };
    const mean = prev.reduce((s, p) => s + p.score, 0) / prev.length;
    const jump = pt.score - mean;
    return { ...pt, emergence: jump >= 12, jumpDelta: jump };
  });
}

function weekKey(dateISO: string): string {
  const d = new Date(dateISO);
  const start = new Date(d.getFullYear(), 0, 1);
  const days = Math.floor((d.getTime() - start.getTime()) / 86400000);
  const week = Math.ceil((days + start.getDay() + 1) / 7);
  return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** ============ 主观题（申论 / 面试）得分曲线 ============ */

/**
 * 为什么申论 / 面试不能复用 `buildGrowthSeries`：
 * 这两个学科按设计**不进 `trainings`**（`TRAINING_EXCLUDED_SUBJECTS`，它们的口径是评分而不是题量+错题数），
 * 所以按 `subject === 'shenlun'` 去训练表里找，永远是空集。
 * 它们的得分来源只有两处：申论四维评分 / 套卷得分率（`subjectiveAnswers`）、
 * 面试四维自评+他评（`interviewRecords`）。
 */
export interface SubjectiveGrowthPoint {
  week: string;
  /** 0-100 的周均得分 */
  score: number;
  /** 参与本周均值的作答条数（版本链已去重） */
  samples: number;
}

/**
 * 申论单条作答的得分（0-100）：
 * 1. 有四维评分 → 有分维度的均值（与 `buildSubjectiveMastery` 同口径）；
 * 2. 无四维但有卷面分 → 套卷得分率；
 * 3. 都没有 → null。未知不当 0：宁可不画这个点，也不拉低整周均分。
 */
export function subjectiveAnswerScore(answer: SubjectiveAnswer): number | null {
  const dims = DIMENSION_KEYS.map((k) => answer.dimensionScores?.[k]).filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  );
  if (dims.length > 0) return round1(dims.reduce((s, v) => s + v, 0) / dims.length);

  const score = answer.paperScore;
  const full = answer.paperFullMark;
  if (
    typeof score === 'number' &&
    Number.isFinite(score) &&
    typeof full === 'number' &&
    Number.isFinite(full) &&
    full > 0
  ) {
    return round1(Math.max(0, Math.min(1, score / full)) * 100);
  }
  return null;
}

/** 按周求均值；`date` 用记录的业务日期，与训练曲线的周口径一致 */
function weeklyScoreSeries(entries: Array<{ date: string; score: number }>): SubjectiveGrowthPoint[] {
  const buckets = new Map<string, number[]>();
  for (const entry of entries) {
    const week = weekKey(entry.date);
    const list = buckets.get(week) ?? [];
    list.push(entry.score);
    buckets.set(week, list);
  }
  return Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, scores]) => ({
      week,
      score: Math.round(scores.reduce((s, v) => s + v, 0) / scores.length),
      samples: scores.length,
    }));
}

/**
 * 同一道题的多版本只取最新一条。
 *
 * 申论按 `questionKey` 自动成链（老记录没有 key 时退回 `parentId`，都没有就各自独立）。
 * 不去重的话，同一题反复改稿会把那一天的曲线变成「改了几稿」的计数，而不是得分水平。
 */
function latestPerChain<T extends { id: string; parentId?: string; questionKey?: string }>(
  records: T[],
  answeredAt: (record: T) => string,
  version: (record: T) => number,
): T[] {
  const latest = new Map<string, T>();
  const rank = (record: T) => `${answeredAt(record)}#${String(version(record)).padStart(6, '0')}`;
  for (const record of records) {
    const key = record.questionKey?.trim() || record.parentId || record.id;
    const prev = latest.get(key);
    if (!prev || rank(record) > rank(prev)) latest.set(key, record);
  }
  return Array.from(latest.values());
}

/** 申论得分曲线：四维均值优先，套卷得分率兜底；没有任何评分的作答不画点 */
export function buildSubjectiveGrowthSeries(answers: SubjectiveAnswer[]): SubjectiveGrowthPoint[] {
  const scored = latestPerChain(
    answers,
    (r) => r.answeredAt ?? r.createdAt ?? r.date,
    (r) => r.version ?? 0,
  )
    .map((r) => ({ date: r.date, score: subjectiveAnswerScore(r) }))
    .filter((entry): entry is { date: string; score: number } => entry.score !== null);
  return weeklyScoreSeries(scored);
}

/** 面试综合得分曲线：复用 `interviewScorePercent`（0-100），版本链同样只取最新 */
export function buildInterviewGrowthSeries(records: InterviewRecord[]): SubjectiveGrowthPoint[] {
  const scored = latestPerChain(
    records,
    interviewAnsweredAt,
    (r) => r.version ?? 0,
  )
    .map((r) => ({ date: r.date, score: interviewScorePercent(r) }))
    .filter((entry): entry is { date: string; score: number } => entry.score !== null);
  return weeklyScoreSeries(scored);
}

export function prioritizeGaps(gaps: AbilityGap[]): AbilityGap[] {
  const weightSeverity = (s: AbilityGap['severity']) => (s === 'serious' ? 3 : s === 'medium' ? 2 : 1);
  return [...gaps].sort((a, b) => {
    const wa = weightSeverity(a.severity) * a.occurrenceCount;
    const wb = weightSeverity(b.severity) * b.occurrenceCount;
    return wb - wa;
  });
}

/** ============ 主观题学科（申论 / 面试）的「模块面板」替代口径 ============ */

/**
 * 申论 / 面试在能力中心里不能复用「各模块正确率」「模块时间分配」两卡：
 * 它们不写训练记录（没有模块行、没有题量/错题数），所以那两卡对它们是结构性空集。
 * 这里给出同形状的替代：按题型给得分、按题型给用时。
 */
export interface SubjectiveTypeScore {
  label: string;
  /** 0-100；四维均值优先，无四维时用卷面得分率，都没有为 null */
  score: number | null;
  /** 作答次数（套卷按分题计） */
  attempts: number;
}

function meanOfDims(dims: Record<'points' | 'structure' | 'language' | 'logic', number | null>): number | null {
  const values = DIMENSION_KEYS.map((key) => dims[key]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (values.length === 0) return null;
  return round1(values.reduce((s, v) => s + v, 0) / values.length);
}

/** 申论：各题型得分（题型来自作答的 questionType，套卷按分题摊开） */
export function buildSubjectiveTypeScores(answers: SubjectiveAnswer[]): SubjectiveTypeScore[] {
  return buildSubjectiveByType(answers).map((row) => ({
    label: row.questionType,
    // 四维优先（与掌握度同口径），没有四维才退回卷面得分率
    score: meanOfDims(row.avgDims) ?? row.avgScoreRate,
    attempts: row.attempts,
  }));
}

/** 面试：各题型得分（复用 interviewScorePercent 的 5 分制折算） */
export function buildInterviewTypeScores(records: InterviewRecord[]): SubjectiveTypeScore[] {
  const byType = new Map<string, number[]>();
  for (const record of records) {
    const type = record.questionType?.trim();
    if (!type) continue;
    const score = interviewScorePercent(record);
    if (score === null) continue;
    const list = byType.get(type) ?? [];
    list.push(score);
    byType.set(type, list);
  }
  return Array.from(byType.entries())
    .map(([label, scores]) => ({
      label,
      score: round1(scores.reduce((s, v) => s + v, 0) / scores.length),
      attempts: scores.length,
    }))
    .sort((a, b) => b.attempts - a.attempts);
}

export interface SubjectiveUsage {
  label: string;
  minutes: number;
  /** 占比（%） */
  share: number;
  sessions: number;
}

/**
 * 主观题用时分布：申论读 `durationMinutes`、面试读 `answerSec`。
 * 只统计填了用时的记录 —— 与训练口径的 `buildTimeAllocation` 一致，不拿 0 冒充「很快」。
 */
export function buildSubjectiveTimeAllocation(answers: SubjectiveAnswer[]): SubjectiveUsage[] {
  const groups = new Map<string, { minutes: number; sessions: number }>();
  for (const answer of answers) {
    const minutes = typeof answer.durationMinutes === 'number' && answer.durationMinutes > 0 ? answer.durationMinutes : 0;
    if (minutes === 0) continue;
    const label = answer.questionType?.trim() || (answer.mode === 'paper' ? '套卷' : '未分类');
    const group = groups.get(label) ?? { minutes: 0, sessions: 0 };
    group.minutes += minutes;
    group.sessions += 1;
    groups.set(label, group);
  }
  return toUsage(groups);
}

/** 面试用时分布：answerSec 折分钟（整场作答时长） */
export function buildInterviewTimeAllocation(records: InterviewRecord[]): SubjectiveUsage[] {
  const groups = new Map<string, { minutes: number; sessions: number }>();
  for (const record of records) {
    const seconds = typeof record.answerSec === 'number' && record.answerSec > 0 ? record.answerSec : 0;
    if (seconds === 0) continue;
    const label = record.questionType?.trim() || '未分类';
    const group = groups.get(label) ?? { minutes: 0, sessions: 0 };
    group.minutes += seconds / 60;
    group.sessions += 1;
    groups.set(label, group);
  }
  return toUsage(groups);
}

function toUsage(groups: Map<string, { minutes: number; sessions: number }>): SubjectiveUsage[] {
  const total = Array.from(groups.values()).reduce((s, g) => s + g.minutes, 0);
  if (total === 0) return [];
  return Array.from(groups.entries())
    .map(([label, g]) => ({
      label,
      minutes: +g.minutes.toFixed(1),
      share: +((g.minutes / total) * 100).toFixed(1),
      sessions: g.sessions,
    }))
    .sort((a, b) => b.minutes - a.minutes);
}

// ============ P1 分析 ============

/** 训练收益: 单位时间能力增量 (Northstar Metric) */
export interface TrainingROI {
  trainingType: TrainingType;
  label: string;
  hours: number;
  abilityDelta: number;
  perHour: number;
  sampleSize: number;
}

export function analyzeTrainingROI(records: TrainingRecord[]): TrainingROI[] {
  const byType = new Map<TrainingType, TrainingRecord[]>();
  for (const r of records) {
    const list = byType.get(r.trainingType) ?? [];
    list.push(r);
    byType.set(r.trainingType, list);
  }
  const rois: TrainingROI[] = [];
  for (const [type, list] of byType) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date));
    const half = Math.floor(sorted.length / 2);
    const early = sorted.slice(0, half);
    const late = sorted.slice(half);
    // 口径统一：早期/晚期都用统一掌握度（含陌生题加权），不再用原始正确率
    const hours = list.reduce((s, r) => s + (r.durationMinutes ?? 0), 0) / 60;
    const delta = pooledMasteryScore(late) - pooledMasteryScore(early);
    rois.push({
      trainingType: type,
      label: TRAINING_TYPE_LABEL[type],
      hours: +hours.toFixed(1),
      abilityDelta: +delta.toFixed(1),
      perHour: hours === 0 ? 0 : +(delta / hours).toFixed(2),
      sampleSize: list.length,
    });
  }
  return rois.sort((a, b) => b.perHour - a.perHour);
}

/** 阶段报告: 输入/产出/瓶颈/决策 */
export interface StageReport {
  fromDate: string;
  toDate: string;
  trainingsCount: number;
  totalQuestions: number;
  totalErrors: number;
  totalHours: number;
  masteryDelta: Record<Subject, number>;
  topBottlenecks: string[];
  errorRecurrence: Array<{ category: ErrorCategory; rate: number }>;
  suggestions: string[];
}

export function buildStageReport(records: TrainingRecord[], gaps: AbilityGap[], fromDate: string, toDate: string): StageReport {
  const scoped = records.filter((r) => r.date >= fromDate && r.date <= toDate);
  const totalQuestions = scoped.reduce((s, r) => s + questionCountOf(r), 0);
  const totalErrors = scoped.reduce((s, r) => s + errorCountOf(r), 0);
  const totalHours = +(scoped.reduce((s, r) => s + (r.durationMinutes ?? 0), 0) / 60).toFixed(1);

  const halfDate = new Date(new Date(fromDate).getTime() + (new Date(toDate).getTime() - new Date(fromDate).getTime()) / 2)
    .toISOString()
    .slice(0, 10);
  const early = scoped.filter((r) => r.date < halfDate);
  const late = scoped.filter((r) => r.date >= halfDate);

  const bySubject = (arr: TrainingRecord[], subject: Subject) => {
    const s = arr.filter((r) => r.subject === subject);
    const q = s.reduce((sum, r) => sum + r.totalQuestions, 0);
    const err = s.reduce((sum, r) => sum + r.errorCount, 0);
    return q === 0 ? null : Math.round(((q - err) / q) * 100);
  };

  const masteryDelta = {} as Record<Subject, number>;
  const subjects: Subject[] = ['math', 'physics', 'xingce', 'shenlun', 'mianshi'];
  for (const s of subjects) {
    const e = bySubject(early, s);
    const l = bySubject(late, s);
    if (e !== null && l !== null) masteryDelta[s] = l - e;
  }

  const errorMap = new Map<ErrorCategory, number>();
  for (const r of scoped) {
    for (const c of categoriesOf(r)) errorMap.set(c, (errorMap.get(c) ?? 0) + 1);
  }
  const errorRecurrence = Array.from(errorMap.entries())
    .map(([category, count]) => ({ category, rate: scoped.length === 0 ? 0 : +(count / scoped.length).toFixed(2) }))
    .sort((a, b) => b.rate - a.rate)
    .slice(0, 5);

  const topBottlenecks = prioritizeGaps(gaps.filter((g) => g.status !== 'verified'))
    .slice(0, 3)
    .map((g) => abilityPathTail(g.abilityPath) ?? '未标注能力');

  const suggestions: string[] = [];
  if (totalHours < 5) suggestions.push('本阶段训练投入不足 5 小时，建议提高训练频次');
  if (topBottlenecks.length > 0) suggestions.push(`优先修复能力短板: ${topBottlenecks.join('、')}`);
  if (Object.values(masteryDelta).some((d) => d < -3)) suggestions.push('部分学科掌握度下降，建议回归错题复习');
  if (errorRecurrence[0] && errorRecurrence[0].rate > 0.3) suggestions.push(`错误复现率偏高: ${errorRecurrence[0].category}, 建议专项训练`);

  return {
    fromDate,
    toDate,
    trainingsCount: scoped.length,
    totalQuestions,
    totalErrors,
    totalHours,
    masteryDelta,
    topBottlenecks,
    errorRecurrence,
    suggestions,
  };
}

/** 预警系统 (PRD §10.7) */
export function computeWarnings(
  students: StudentProfile[] | null,
  records: TrainingRecord[],
  gaps: AbilityGap[],
): WarningItem[] {
  const warnings: WarningItem[] = [];
  const today = new Date();
  const daySince = (from: Date) => Math.floor((today.getTime() - from.getTime()) / 86400000);

  const evaluate = (studentId?: string, name?: string, gradeLevel?: GradeLevel) => {
    const scoped = records.filter((r) => (studentId ? r.studentId === studentId : true));
    const scopedGaps = gaps.filter((g) => (studentId ? g.studentId === studentId : true));
    if (scoped.length === 0) {
      warnings.push({ studentId, studentName: name ?? '本人', level: 'attention', reason: '暂无训练记录' });
      return;
    }
    const lastDate = scoped[0]?.date ?? '';
    const gap = lastDate ? daySince(new Date(lastDate)) : 999;
    const threshold =
      gradeLevel === 'primary' ? 3 : gradeLevel === 'junior' ? 5 : gradeLevel === 'senior' ? 7 : 14;
    let level: WarningLevel = 'normal';
    let reason = '稳步进步中';
    if (gap >= threshold * 2) {
      level = 'high';
      reason = `已 ${gap} 天未训练 (阈值 ${threshold} 天)`;
    } else if (gap >= threshold) {
      level = 'attention';
      reason = `已 ${gap} 天未训练`;
    }

    const unresolved = scopedGaps.filter((g) => g.status === 'unresolved');
    if (unresolved.length >= 5 && level !== 'high') {
      level = 'attention';
      reason += ` · 累计 ${unresolved.length} 个未修复能力缺口`;
    }

    // 能力退步检测: 近半月 vs 之前半月的统一掌握度（与学科掌握度同口径，阈值 5 分）
    const twoWeeksAgo = new Date();
    twoWeeksAgo.setDate(twoWeeksAgo.getDate() - 14);
    const recent = scoped.filter((r) => new Date(r.date) >= twoWeeksAgo);
    const earlier = scoped.filter((r) => new Date(r.date) < twoWeeksAgo);
    if (recent.length > 3 && earlier.length > 3) {
      if (pooledMasteryScore(recent) - pooledMasteryScore(earlier) < -5) {
        level = 'high';
        reason = '近两周能力有退步趋势';
      }
    }

    warnings.push({ studentId, studentName: name ?? '本人', level, reason, since: lastDate });
  };

  if (students && students.length > 0) {
    for (const s of students) evaluate(s.id, s.name, s.gradeLevel);
  } else {
    evaluate();
  }
  return warnings;
}

// ============ P2 深度分析 ============

/** 边际收益: 累计小时 vs 掌握度增量 */
export interface MarginalYield {
  subject: Subject;
  points: Array<{ cumulativeHours: number; mastery: number; delta: number }>;
  diminishingReturnHour?: number;
}

export function analyzeMarginalYield(records: TrainingRecord[], subject: Subject): MarginalYield {
  const sorted = records.filter((r) => r.subject === subject).sort((a, b) => a.date.localeCompare(b.date));
  let cumH = 0;
  let cumQ = 0;
  let cumE = 0;
  const points: MarginalYield['points'] = [];
  let prev = 0;
  for (const r of sorted) {
    cumH += (r.durationMinutes ?? 0) / 60;
    cumQ += r.totalQuestions;
    cumE += r.errorCount;
    const mastery = cumQ === 0 ? 0 : Math.round(((cumQ - cumE) / cumQ) * 100);
    points.push({ cumulativeHours: +cumH.toFixed(1), mastery, delta: mastery - prev });
    prev = mastery;
  }
  // 边际递减点：滑动窗口斜率显著变小
  let diminishingReturnHour: number | undefined;
  for (let i = 5; i < points.length - 2; i++) {
    const before = (points[i].mastery - points[i - 5].mastery) / (points[i].cumulativeHours - points[i - 5].cumulativeHours || 1);
    const after = (points[i + 2].mastery - points[i].mastery) / (points[i + 2].cumulativeHours - points[i].cumulativeHours || 1);
    if (before > 1 && after < before * 0.3) {
      diminishingReturnHour = points[i].cumulativeHours;
      break;
    }
  }
  return { subject, points, diminishingReturnHour };
}

/** 恶性反馈回路识别: 错误持续复现且无修复动作 */
export interface FeedbackLoop {
  category: ErrorCategory;
  weeks: number;
  recurrenceRate: number;
  attemptedFixes: number;
}

export function detectFeedbackLoops(records: TrainingRecord[], gaps: AbilityGap[]): FeedbackLoop[] {
  const now = Date.now();
  const eightWeeksAgo = now - 8 * 7 * 86400000;
  const errorMap = new Map<ErrorCategory, { weeks: Set<string>; count: number }>();
  for (const r of records) {
    if (new Date(r.date).getTime() < eightWeeksAgo) continue;
    for (const c of categoriesOf(r)) {
      const entry = errorMap.get(c) ?? { weeks: new Set(), count: 0 };
      entry.weeks.add(weekKey(r.date));
      entry.count += 1;
      errorMap.set(c, entry);
    }
  }

  const loops: FeedbackLoop[] = [];
  for (const [category, entry] of errorMap) {
    if (entry.weeks.size < 4) continue;
    const attemptedFixes = gaps.filter((g) => g.errorCategory === category && (g.status === 'in-progress' || g.status === 'verified')).length;
    loops.push({
      category,
      weeks: entry.weeks.size,
      recurrenceRate: +(entry.count / Math.max(1, records.length)).toFixed(2),
      attemptedFixes,
    });
  }
  return loops.sort((a, b) => b.recurrenceRate - a.recurrenceRate);
}

/** 杠杆点识别: 修复该能力可带动多个关联能力 (基于迁移矩阵) */
export interface Leverage {
  ability: string;
  masteryScore: number;
  transferReach: number;
  score: number;
}

/** 能力增长速率(斜率) */
export function computeGrowthRate(series: Array<{ week: string; score: number }>): number {
  if (series.length < 2) return 0;
  const first = series[0].score;
  const last = series[series.length - 1].score;
  return +((last - first) / series.length).toFixed(2);
}

// ============ V5.11 Bug #005 修复 · 错题自动归集为能力缺口 ============
// ============ V5.11 Bug #009 修复 · 训练完成后自动生成能力快照 ============

/**
 * 从单条训练记录派生能力缺口(gap) - 打通"训练→反馈→修复"P0 核心闭环
 *
 * 归集规则:
 * - 错题数 ≥ 3 或 错题率 ≥ 40% → 归为缺口
 * - 严重度分档:错题率 ≥ 70% serious / ≥ 40% medium / 其它 light
 * - 已验证缺口同 key 再次出现 → 复用 id、置 in-progress、occurrenceCount+1、reopenedCount+1、追加 reappeared 历史
 * - 未验证缺口同 key → 合并计数并追加 merged 历史；新建缺口带 created 历史
 * - 每个 errorCategory 派生一条缺口;若训练未打错误标签,则用默认 concept 兜底
 */
export function deriveGapsFromTraining(
  record: TrainingRecord,
  existingGaps: AbilityGap[],
): AbilityGap[] {
  const errorRate = record.totalQuestions === 0 ? 0 : record.errorCount / record.totalQuestions;
  // 阈值:错题 <3 且错误率 <40% 不派生 gap
  if (record.errorCount < 3 && errorRate < 0.4) return [];

  const now = new Date().toISOString();
  const severity: AbilityGap['severity'] =
    errorRate >= 0.7 ? 'serious' : errorRate >= 0.4 ? 'medium' : 'light';

  // 错因：显式标签优先，缺失时按模块/题型/备注推断（不再一律兜底成 concept）
  const categories: ErrorCategory[] = inferErrorCategories(record);
  // 路径：统一口径（按学科定深度、模块名归一化），与 deriveSnapshotFromTraining 共用。
  // 再过一遍白名单校验：行测第 3/4 段必须在标签库里，防止脚本写入自由字符串把同一考点裂成多条。
  const draftedPath = buildAbilityPath(record);
  const checked = validateAbilityPath(draftedPath, record.subject, record.gradeLevel as GradeLevel, true);
  const abilityPath = checked.normalized || draftedPath;

  const updated: AbilityGap[] = [];
  for (const category of categories) {
    // 同学生 + 同能力路径 + 同错误类型的缺口（不再限定未验证，已验证也参与重开）
    const existing = existingGaps.find(
      (g) =>
        g.studentId === record.studentId &&
        g.subject === record.subject &&
        g.abilityPath === abilityPath &&
        g.errorCategory === category,
    );

    if (!existing) {
      updated.push({
        id: uuid(),
        studentId: record.studentId,
        gradeLevel: record.gradeLevel,
        subject: record.subject,
        abilityPath,
        errorCategory: category,
        severity,
        status: 'unresolved',
        sourceRecordIds: [record.id],
        occurrenceCount: 1,
        reopenedCount: 0,
        firstSeenAt: now,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
        statusHistory: [{ status: 'unresolved', at: now, source: 'auto', reason: 'created', recordId: record.id }],
      });
      continue;
    }

    // 同一训练重复处理：不再追加计数与历史，避免重复写入
    if (existing.sourceRecordIds.includes(record.id)) continue;

    const seenRecordIds = [...existing.sourceRecordIds, record.id].slice(-20);

    if (existing.status === 'verified') {
      // 已验证缺口再次出现 → 复用 id 并重开为 in-progress（清空 verifiedAt，避免脏态）
      const { verifiedAt: _staleVerifiedAt, ...reopened } = existing;
      updated.push({
        ...reopened,
        gradeLevel: existing.gradeLevel ?? record.gradeLevel,
        status: 'in-progress',
        occurrenceCount: existing.occurrenceCount + 1,
        reopenedCount: (existing.reopenedCount ?? 0) + 1,
        lastSeenAt: now,
        updatedAt: now,
        severity: severityMax(existing.severity, severity),
        sourceRecordIds: seenRecordIds,
        statusHistory: appendStatusHistory(existing.statusHistory, {
          status: 'in-progress',
          at: now,
          source: 'auto',
          reason: 'reappeared',
          recordId: record.id,
          from: 'verified',
        }),
      });
    } else {
      // 未验证缺口合并计数
      updated.push({
        ...existing,
        gradeLevel: existing.gradeLevel ?? record.gradeLevel,
        occurrenceCount: existing.occurrenceCount + 1,
        lastSeenAt: now,
        updatedAt: now,
        severity: severityMax(existing.severity, severity),
        sourceRecordIds: seenRecordIds,
        statusHistory: appendStatusHistory(existing.statusHistory, {
          status: existing.status,
          at: now,
          source: 'auto',
          reason: 'merged',
          recordId: record.id,
        }),
      });
    }
  }
  return updated;
}

/** 追加历史项；同一时刻（at）同等状态的重复触发不重复追加 */
function appendStatusHistory(
  history: GapStatusHistoryItem[] | undefined,
  item: GapStatusHistoryItem,
): GapStatusHistoryItem[] {
  const list = history ?? [];
  // 同一记录重复触发（同 recordId）或同一时刻同状态同原因不重复追加
  const duplicated = list.some(
    (h) =>
      (item.recordId !== undefined && h.recordId === item.recordId) ||
      (h.at === item.at && h.status === item.status && h.reason === item.reason),
  );
  return duplicated ? list : [...list, item];
}

function severityMax(a: AbilityGap['severity'], b: AbilityGap['severity']): AbilityGap['severity'] {
  const rank = { light: 1, medium: 2, serious: 3 } as const;
  return rank[a] >= rank[b] ? a : b;
}

/**
 * V5.11 Bug #009 修复 · 从训练记录派生能力快照(建立基线 + 增长追踪)
 *
 * 快照规则:
 * - 学科 × 模块 一级快照:每次训练后即写入,evaluationTime = record.date
 * - 分档:陌生题正确率 ≥ 85% 精通 · 61-85% 熟练 · 26-60% 初步 · 0-25% 未掌握
 * - 置信度: 陌生题样本 ≥ 5 → 0.9 / 1-4 → 0.6 / 0 → 0.4
 * - source = 'training'(与 exam / manual 区分)
 */
export function deriveSnapshotFromTraining(record: TrainingRecord): AbilitySnapshot {
  const correctRate = record.totalQuestions === 0 ? 0 : (record.totalQuestions - record.errorCount) / record.totalQuestions;
  const score = Math.round(correctRate * 100);
  const level = scoreToLevel(score);
  const confidence = record.isUnfamiliar
    ? (record.totalQuestions >= 5 ? 0.9 : 0.6)
    : 0.4;
  return {
    id: uuid(),
    studentId: record.studentId,
    gradeLevel: record.gradeLevel,
    subject: record.subject,
    abilityPath: buildAbilityPath(record),
    score,
    level,
    confidence,
    source: 'training',
    sampleTotal: record.totalQuestions,
    sampleCorrect: record.totalQuestions - record.errorCount,
    evidence: `${TRAINING_TYPE_LABEL[record.trainingType]} · ${record.date} · ${record.totalQuestions}题错${record.errorCount}`,
    evaluationTime: record.date + 'T' + (new Date().toISOString().split('T')[1] ?? '00:00:00.000Z'),
    createdAt: new Date().toISOString(),
  };
}

// ============ V5.11 Bug #028 修复 · 预警 5 类具体规则 ============
// 长期未训练(已有) · 能力停滞 · 能力退步 · 错误恶化 · 心理状态(累计未修复缺口)

export interface WarningRule {
  key: 'no-training' | 'stagnation' | 'regression' | 'error-worsen' | 'mental';
  label: string;
}

export const WARNING_RULES: WarningRule[] = [
  { key: 'no-training', label: '长期未训练' },
  { key: 'stagnation', label: '能力停滞' },
  { key: 'regression', label: '能力退步' },
  { key: 'error-worsen', label: '错误恶化' },
  { key: 'mental', label: '心理状态偏差' },
];
