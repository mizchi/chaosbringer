# Changelog

## 0.1.0 (unreleased)

### Features

* First version: the runtime-neutral core contract — `SessionSpec` (`launch` | `connect`, `bind` only with `launch`) and `assertSessionSpec`, the `Session` interface, `BrowserHandle` / `PageHandle` with driver-neutral events and a typed `native` escape hatch, `PageLoadOptions`, `Capabilities` probed as yes / no / unknown with helpers that never read unknown as yes, and `MissingBrowserError`. The `./playwright` and `./cdp` entries are empty until their adapters land ([#228](https://github.com/mizchi/chaosbringer/issues/228)).
