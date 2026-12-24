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

// `$AGENTPROTO_HOME` set by the shell that launched the run would send every
// reader of the daemon's home back to the real directory. Dropped once, when
// the setup file loads (before each test file); a suite that needs it sets it
// itself, and its own value is left alone.
delete process.env.AGENTPROTO_HOME
