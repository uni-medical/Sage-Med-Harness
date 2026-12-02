// LOCKED: false
import assert from 'node:assert/strict';
import { hash, stableJson, type Subject, type RecordValue, type MaterialReference, type FileReference, type ModelIdentity } from '../../../medical-entry-common/src/index.js';
import { json } from '../../../../src/common/json.js';

export class ScreeningViolation extends Error {}

export type ScreeningStatus = 'pass' | 'review' | 'reject' | 'blocked';
export type CheckKind = 'static' | 'install' | 'business';
export interface ScreeningPolicy {
  id: string; version: string; allowedLicenses: string[]; requireLabels: boolean;
  runnerIds: { static: string; install: string; business: string }; maxChecks: number;
}
export interface OracleAssertion { pointer: string; equals?: unknown; contains?: string; number?: number; tolerance?: number }
export interface BusinessCase { id: string; args: RecordValue; assertions: OracleAssertion[]; scope: string }
export interface ScreeningSourceFile extends FileReference { entryId: string; revision: string }
export interface ScreeningCandidate { inventoryEntry: RecordValue; materialRoot: string; materials: MaterialReference[]; sourceFiles?: ScreeningSourceFile[]; businessCases: BusinessCase[]; productionDigest?: string }
export interface ScreeningCheck { id: string; kind: CheckKind; runnerId: string; case?: BusinessCase }
export interface ScreeningMedicalAssessment { decision: 'supported' | 'review' | 'unsupported'; scope: string; citations: { materialId: string; quote: string }[]; needs: string[] }
export interface ScreeningPlan {
  _locked: false; schemaVersion: 1; kind: 'medical-entry-screening-plan'; subject: Subject; candidate: ScreeningCandidate;
  policy: ScreeningPolicy; policyDigest: string; checks: ScreeningCheck[]; medical: ScreeningMedicalAssessment;
  model: ModelIdentity | null; usage: RecordValue; planDigest: string;
}
export interface ScreeningCheckResult {
  id: string; kind: CheckKind; runnerId: string; runnerVersion: string; status: ScreeningStatus;
  reason: string; facts: RecordValue; files: FileReference[]; durationMs: number;
}
export interface ScreeningReport {
  _locked: false; schemaVersion: 1; kind: 'medical-entry-screening-report'; subject: Subject; policyDigest: string; planDigest: string;
  checkedAt: string; status: ScreeningStatus; gates: { id: string; status: ScreeningStatus; reasons: string[] }[];
  checks: ScreeningCheckResult[]; model: ModelIdentity | null; review: RecordValue | null; labelReport: FileReference | null;
  materials: FileReference[];
  intakeArtifacts: { qa: FileReference | null; business: FileReference | null };
  usage: RecordValue; execution: { checks: number; durationMs: number }; reportDigest: string;
}
export interface CheckContext {
  entry: RecordValue; subject: Subject; materialRoot: string; materials: MaterialReference[]; directory: string; signal: AbortSignal;
  sourceFiles: ScreeningSourceFile[];
  previous: ScreeningCheckResult[];
}
export interface ScreeningCheckRunner {
  id: string; version: string; kinds: CheckKind[];
  run(check: ScreeningCheck, context: CheckContext): Promise<Omit<ScreeningCheckResult, 'id' | 'kind' | 'runnerId' | 'runnerVersion' | 'durationMs'>>;
}
/** 数据：政策、原材料和报告；算法：按原有确定性 JSON 计算绑定摘要，不将摘要当成作者认证。 */
export function screeningDigest(value: unknown, field: 'planDigest' | 'reportDigest'): string {
  const payload = { ...(value as RecordValue) }; delete payload[field]; return hash(stableJson(payload));
}
/** 数据：应用预先定义的独立参考；算法：只接受可解释的有界断言，禁止从被测输出再生成期望值。 */
export function validateBusinessCases(cases: BusinessCase[]): void {
  assert(Array.isArray(cases) && cases.length <= 8 && new Set(cases.map(item => item.id)).size === cases.length, 'Expected at most 8 unique business cases');
  for (const item of cases) {
    assert(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(item.id) && item.scope.trim(), 'Invalid business case identity/scope');
    assert(item.args && typeof item.args === 'object' && !Array.isArray(item.args) && Buffer.byteLength(stableJson(item.args)) <= 64000, 'Invalid fixed business inputs');
    json(item.args, 'fixed business inputs');
    assert(Array.isArray(item.assertions) && item.assertions.length > 0 && item.assertions.length <= 32, 'Business oracle requires 1..32 independent assertions');
    for (const assertion of item.assertions) {
      assert(typeof assertion.pointer === 'string' && (assertion.pointer === '' || assertion.pointer.startsWith('/')), 'Invalid oracle pointer');
      const modes = Number(Object.hasOwn(assertion, 'equals')) + Number(Object.hasOwn(assertion, 'contains')) + Number(Object.hasOwn(assertion, 'number'));
      assert(modes === 1, 'Each oracle assertion needs exactly one fixed comparison');
      if (Object.hasOwn(assertion, 'equals')) json(assertion.equals, 'fixed oracle expected value');
      if (assertion.number !== undefined) assert(Number.isFinite(assertion.number) && Number.isFinite(assertion.tolerance ?? 0) && (assertion.tolerance ?? 0) >= 0, 'Invalid numerical reference');
      if (assertion.contains !== undefined) assert(typeof assertion.contains === 'string' && assertion.contains.length > 0, 'Empty text reference');
    }
  }
}
