// The core barrel. Everything under src/core is runtime-neutral: the
// boundary rule `roadrunner-core-no-driver-import` scans this directory.
export {
  cdpDomainSupport,
  entryTypeSupport,
  isYes,
  unknownCapabilities,
  type Capabilities,
  type EntryTypesProbe,
  type InterceptionPoint,
  type Tri,
} from "./capabilities.js";
export {
  isMissingBrowserError,
  isRoadrunnerError,
  MissingBrowserError,
  RoadrunnerError,
  type RoadrunnerErrorCode,
} from "./errors.js";
export type {
  BrowserHandle,
  CdpDomain,
  CdpSessionLike,
  ColorScheme,
  ConsoleEvent,
  ContextOptions,
  GotoResult,
  PageCdp,
  PageErrorEvent,
  PageEventMap,
  PageEventName,
  PageHandle,
  PageLoadOptions,
  RequestEvent,
  RequestFailedEvent,
  ResponseEvent,
  ScreenshotOptions,
  Viewport,
  WaitUntil,
} from "./handles.js";
export {
  assertSessionSpec,
  ENGINES,
  type BindOptions,
  type BindSpec,
  type ConnectSpec,
  type Engine,
  type LaunchSpec,
  type Session,
  type SessionSpec,
} from "./session.js";
