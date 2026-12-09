// LOCKED: false
import type { JsonObject } from '../common/json.js';
import type { CompositionCandidate, CompositionPolicy, QueryRequirements } from './composition.js';
import type { EntryRecommendation } from './recommendation.js';

export interface TaskCheck { passed: boolean; detail: string }
export interface TaskDelivery {
  answer: string; claims: { text: string; evidenceIds: string[] }[];
  needs: string[]; conflicts: string[];
}
export interface TaskObservation {
  id: string; kind: 'observation' | 'guidance' | 'execution_error'; entryId: string; content: JsonObject;
}
export interface TaskDefinition {
  id: string; category: string; query: string; inputs: JsonObject;
  constraints: string[]; directory: string;
  verify?: (observations: JsonObject[], inputs: JsonObject) => TaskCheck;
  verifyDelivery?: (delivery: TaskDelivery, observations: TaskObservation[], inputs: JsonObject) => TaskCheck;
  requirements?: QueryRequirements;
}
export interface Candidate {
  entryId: string; catalogId: string; name: string; description: string; type: string;
  score: number; revision: string; installationId: string;
}
export interface SearchResult {
  candidates: Candidate[]; excluded: { catalogId: string; reason: string }[]; warnings: unknown[];
  recommendation?: EntryRecommendation;
}
export interface ScaffoldSearch {
  discover(query: string, tags?: string[]): Promise<SearchResult>;
  readonly policy?: CompositionPolicy;
  executionCandidates?(entryIds: string[]): CompositionCandidate[];
  assertCurrent?(entryIds?: string[]): Promise<void>;
  observeMountedSchema?(entryId: string, parameters: JsonObject, asset?: JsonObject): void;
}
export interface ToolExecution { signal: AbortSignal; concludeTurn(): void }
export interface AgentTool {
  name: string; description: string; parameters: JsonObject;
  execute(args: JsonObject, execution: ToolExecution): Promise<JsonObject>;
}
export interface ToolRegistry { register(tool: AgentTool): () => void }
export interface InputPreparation {
  readFile(args: JsonObject, signal: AbortSignal): Promise<JsonObject>;
  prepare(args: JsonObject, signal: AbortSignal): Promise<JsonObject>;
  verify(): Promise<void>;
}
export interface MountedCapability {
  kind: 'cli' | 'skill' | 'mcp-tool' | 'host-tool';
  asset: JsonObject;
  source: { source: string; revision: string; installationId: string };
  verify(): Promise<void>;
  execute(args: JsonObject, signal: AbortSignal): Promise<JsonObject>;
}
export interface CapabilityProvider {
  mount(entryId: string, signal: AbortSignal): Promise<MountedCapability>;
  close(): Promise<void>;
}
