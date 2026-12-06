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
