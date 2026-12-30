/**
 * The `access` setting: which entries the access registry has a say on (`apps/owner-opening/access-door.ts`).
 * The value schema accepts anything: a wrong value must reach the door, which refuses on it, instead of being dropped when the file is loaded.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

/** Read by `telegramDoorSwitch`, never judged by the configuration schema. */
export const accessValueSchema = z.unknown()

export const ACCESS_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "access",
    schema: accessValueSchema,
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Access records per entry",
    help:
      'Object { doors: { telegram: "registry" } }. With doors.telegram set to "registry", the owner opening of an app from a Telegram Mini App also needs the access ' +
      "registry (access/registry.json) to allow the account app.screen.open on that app, on top of apps.ownerOpening; a registry that is missing or not " +
      "valid refuses every such entry. Absent: the registry plays no part. Any other value, or an unknown key, refuses every such entry. Read again at " +
      "every check. Use agentproto access init --telegram-id <id> --door telegram when creating the registry, " +
      "or agentproto access door telegram on|off to change the switch. config_set never writes it.",
    default: {},
  },
]
