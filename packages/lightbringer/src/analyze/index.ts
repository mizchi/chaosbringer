// lightbringer/analyze — the framework-agnostic CDP/Performance-event analysis
// layer. Pure functions that turn raw CDP Network records, getMetrics deltas,
// trace events, coverage entries, and in-page timing arrays into report
// fragments. No Playwright / network / filesystem dependency; the collector
// (capture + report assembly) and the CLI build on top of these.
export { round } from "./util";
export type { EpochWindow } from "./util";

export {
  shortenUrl,
  summarizeInitiator,
  hostOf,
  registrableDomain,
  isThirdParty,
  unionLength,
  countWaves,
  buildThirdParty,
  buildInitiators,
  buildGlobalNetwork,
  buildSpanNetwork,
} from "./network";
export type {
  Initiator,
  InitiatorStat,
  ThirdPartyBreakdown,
  SpanNetwork,
  NetworkReport,
  NetReq,
  CdpInitiator,
  BfcacheReason,
} from "./network";
export { buildNavigations } from "./navigation";
export type { NavigationReport, NavigationDocument } from "./navigation";
export { parseServerTiming, requestPhases, queuedInterval, isBelowHigh, priorityRank, requestDetail } from "./request-detail";
export type {
  CdpResourceTiming,
  RequestPhases,
  RequestPriority,
  RequestDetail,
  ServerTimingEntry,
} from "./request-detail";
export { buildNetworkFindings, peakOverlap, QUEUE_FINDING_MS, HTTP1_CONNECTIONS_PER_HOST } from "./request-findings";
export type { NetworkFindings, LowPriorityLcp, QueuedRequest, ServerTimeSplit, SpanWindow } from "./request-findings";

export { auditNetwork, NETWORK_AUDIT_THRESHOLDS } from "./network-audit";
export { summarizeHeapProfile } from "./heap-profile";
export type { HeapProfileReport, HeapAllocator, SamplingHeapProfileNode } from "./heap-profile";
export { buildWaterfall, toSpanWaterfall, WATERFALL_THRESHOLDS, SPAN_WATERFALL_PATH_MAX } from "./waterfall";
export type {
  Waterfall,
  WaterfallNode,
  WaterfallEdge,
  WaterfallAdvice,
  WaterfallAdviceKind,
  SpanWaterfall,
} from "./waterfall";
export { buildCompositing, compositeFailureReasons } from "./compositing";
export type { CompositingReport, NonCompositedAnimation, LayerStats } from "./compositing";
export type { NetworkAudit, NetworkAdvice, NetworkAdviceKind, OriginStat } from "./network-audit";

export { diffMetrics, buildTraceRender, buildSpanCpu } from "./render";
export type { SpanRender, SpanCpu, LoafScriptReport, TraceEvent } from "./render";

export { diffMemory, buildTrends } from "./memory";
export type { SpanMemory, MemoryTrend } from "./memory";

export { mergeRanges, jsUsedRanges, buildCoverage } from "./coverage";
export type {
  CoverageFile,
  CoverageReport,
  Coverage,
  CoverageArtifact,
  JSCoverageEntry,
  CSSCoverageEntry,
} from "./coverage";

export { pickAttribution, buildSpanInteraction, buildSpanFrames } from "./vitals";
export type { VitalSample, SpanInteraction, SpanFrames, EpochEvent } from "./vitals";

export { buildSpanLayoutShift, LAYOUT_SHIFT_SOURCES_MAX } from "./layout-shift";
export type {
  Rect,
  LayoutShiftSource,
  EpochLayoutShift,
  SpanLayoutShift,
  SpanLayoutShiftSource,
} from "./layout-shift";
export { attributeInteraction, INTERACTION_SCRIPTS_MAX } from "./interaction";
export type {
  InteractionTiming,
  AttributableLoaf,
  EpochLoafScriptTiming,
  InteractionScript,
  InteractionBreakdown,
  InteractionAttribution,
  InteractionSubpart,
} from "./interaction";
