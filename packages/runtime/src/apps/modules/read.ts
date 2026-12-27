/**
 * `app_modules`: what one app's module slots look like from either side of the agreement (AIP-53, "Reading a host's
 * modules"). Read-only: it binds nothing, installs nothing and repairs nothing.
 */

import type { AppRegistry } from "../registry.js"
import { evaluateBinding, modulesBoundTo, type ModuleBindingState, type ModuleReason } from "./binding.js"

export interface AppModuleEntry {
  appId: string
  bound: boolean
  reason?: ModuleReason
  detail?: string
  /** The module's descriptor as validated against the slot's schema; present only when `bound` is true. */
  descriptor?: unknown
}

export interface AppModulesSlot {
  id: string
  /** The slot's version as the host knows it: present only when that host is installed and declares the slot. */
  version?: string
  modules: AppModuleEntry[]
}

export interface AppModulesResult {
  appId: string
  slots: AppModulesSlot[]
}

const entryOf = (appId: string, state: ModuleBindingState): AppModuleEntry =>
  state.bound ? { appId, bound: true, descriptor: state.descriptor } : { appId, bound: false, reason: state.reason, detail: state.detail }

/** `undefined` when `appId` is not installed. */
export async function readAppModules(registry: AppRegistry, appId: string): Promise<AppModulesResult | undefined> {
  const app = registry.getApp(appId)
  if (!app) return undefined
  const slots: AppModulesSlot[] = []
  // As a host: every slot it declares, with the installed modules bound to it.
  for (const slot of app.moduleSlots ?? []) {
    const modules: AppModuleEntry[] = []
    for (const { module, binding } of modulesBoundTo(registry, app.appId, slot.id)) {
      modules.push(entryOf(module.appId, await evaluateBinding(registry, module, binding)))
    }
    slots.push({ id: slot.id, version: slot.version, modules })
  }
  // As a module: one entry per binding it declares, holding the module itself.
  for (const binding of app.moduleOf ?? []) {
    const state = await evaluateBinding(registry, app, binding)
    const version = state.bound ? state.slot.version : state.slotVersion
    slots.push({ id: binding.slot, ...(version !== undefined ? { version } : {}), modules: [entryOf(app.appId, state)] })
  }
  return { appId: app.appId, slots }
}
