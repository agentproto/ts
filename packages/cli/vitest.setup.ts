// First: nothing may resolve a home before this replaces it.
import "../../vitest.isolate-home"
import { setDataLocationTempRoots } from "@agentproto/runtime/app-data-location"

// Package-wide hermetic gate for the AIP-53 forbidden-locations control
// (@agentproto/runtime's app-data-location.ts): it refuses data dirs under
// the platform's temp tree (/tmp, /var/folders, os.tmpdir()) — exactly where
// every hermetic fixture in this package lives, the temp `$HOME` the install
// suites point at included, so the data plan's default root would be refused
// in every install test. Narrow the control to no temp root for this package;
// a test that exercises the temporary-directory rule points the control at
// the roots it wants refused and restores with setDataLocationTempRoots(undefined).
setDataLocationTempRoots([])
