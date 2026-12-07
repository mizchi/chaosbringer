/**
 * One script's timings inside a long animation frame, already moved onto the epoch
 * clock. Numbers only; produced by PerfAccumulator from `LoafScriptTiming`.
 */
export interface EpochLoafScriptTiming {
  /** script entry startTime, epoch ms */
  epochStart: number;
  /** when the script began executing, epoch ms; absent when the browser reported 0 */
  epochExecutionStart?: number;
  duration: number;
  pauseDuration: number;
  forcedStyleAndLayoutDuration: number;
  /** index into the frame's capped `scripts` list when this script was kept there */
  kept?: number;
}
