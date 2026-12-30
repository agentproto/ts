/** Neutral records shared by the access tests. */

import type { Binding, Identity, Person } from "../format.js"

export const AT = "2026-01-02T03:04:05Z"

export const identity = (subject: string, more: Partial<Identity> = {}): Identity => ({
  provider: "telegram",
  subject,
  origin: "proved",
  linked_by: null,
  added_at: AT,
  proved_at: AT,
  state: "active",
  ...more,
})

export const person = (id: string, more: Partial<Person> = {}): Person => ({
  id,
  name: "Someone",
  state: "active",
  created_by: "system",
  identities: [identity(`subject-${id}`)],
  ...more,
})

export const binding = (id: string, more: Partial<Binding> = {}): Binding => ({
  id,
  who: "user://ada",
  role: more.permissions ? null : "role://owner",
  permissions: null,
  on: "host",
  effect: "allow",
  until: null,
  when: null,
  given_by: "system",
  given_at: AT,
  origin: "manual",
  ...more,
})

export const raw = (more: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  revision: 3,
  persons: [person("ada"), person("bob")],
  bindings: [],
  roles: [],
  groups: [],
  agents: [],
  ...more,
})
