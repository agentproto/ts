/**
 * Model manifest: what a model host publishes about one served model alias.
 * It names the version in place, the previous version (for rollback), and for
 * each weight format the address, sha256 fingerprint, size, quantization and
 * output-contract version. Everything here is pure: no I/O, no clock.
 */
import { z } from "zod"

export const MANIFEST_FORMATS = ["safetensors", "gguf", "mlx"] as const
export type ManifestFormat = (typeof MANIFEST_FORMATS)[number]

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "sha256 must be 64 lowercase hex characters")

export const ManifestVariantSchema = z.object({
  /** Where the weights are (URL or provider-neutral address). */
  address: z.string().min(1),
  sha256: sha256Hex,
  sizeBytes: z.number().int().positive(),
  quantization: z.string().min(1),
  /** Version of the output contract (prompt template / tool-call format) this variant honours. */
  outputContractVersion: z.string().min(1),
})
export type ManifestVariant = z.infer<typeof ManifestVariantSchema>

const variantsSchema = z
  .object({
    safetensors: ManifestVariantSchema.optional(),
    gguf: ManifestVariantSchema.optional(),
    mlx: ManifestVariantSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), "at least one format is required")

/** One published version of a model: its variants per format. */
export const ManifestVersionSchema = z.object({
  version: z.string().min(1),
  formats: variantsSchema,
})
export type ManifestVersion = z.infer<typeof ManifestVersionSchema>

export const ModelManifestSchema = z
  .object({
    /** Stable alias callers use; the version behind it moves. */
    alias: z.string().min(1),
    /** Version currently in place. */
    current: ManifestVersionSchema,
    /** Version served before `current`, kept for rollback. */
    previous: ManifestVersionSchema.optional(),
  })
  .refine((m) => !m.previous || m.previous.version !== m.current.version, {
    message: "previous version must differ from current",
    path: ["previous"],
  })
export type ModelManifest = z.infer<typeof ModelManifestSchema>

/** Parse an unknown value; throws a ZodError on an invalid manifest. */
export function parseModelManifest(input: unknown): ModelManifest {
  return ModelManifestSchema.parse(input)
}

export interface DeviceProfile {
  /** Apple Silicon (arm64 macOS). */
  appleSilicon: boolean
  /** Formats the local engines can load; absent = all. */
  supportedFormats?: readonly ManifestFormat[]
}

export interface VariantChoice {
  format: ManifestFormat
  variant: ManifestVariant
}

/**
 * Pick the variant for a device: Apple Silicon prefers mlx when published,
 * otherwise gguf, otherwise safetensors. Other devices prefer gguf, then
 * safetensors, then mlx. Returns undefined when nothing usable exists.
 */
export function chooseVariant(version: ManifestVersion, device: DeviceProfile): VariantChoice | undefined {
  const order: readonly ManifestFormat[] = device.appleSilicon
    ? ["mlx", "gguf", "safetensors"]
    : ["gguf", "safetensors", "mlx"]
  for (const format of order) {
    if (device.supportedFormats && !device.supportedFormats.includes(format)) continue
    const variant = version.formats[format]
    if (variant) return { format, variant }
  }
  return undefined
}

export type UpdateDecision =
  | { action: "none"; reason: "up_to_date" }
  | { action: "install"; reason: "not_installed" }
  | { action: "update"; reason: "new_version" | "fingerprint_changed" }
  | { action: "refuse"; reason: "no_usable_variant" }

export interface InstalledModel {
  version: string
  sha256: string
}

/**
 * Decide whether to install or update. A new version string triggers an update;
 * the same version with a different fingerprint also does (a republished
 * artifact), and is reported distinctly.
 */
export function decideUpdate(
  manifest: ModelManifest,
  device: DeviceProfile,
  installed: InstalledModel | undefined,
): UpdateDecision {
  const choice = chooseVariant(manifest.current, device)
  if (!choice) return { action: "refuse", reason: "no_usable_variant" }
  if (!installed) return { action: "install", reason: "not_installed" }
  if (installed.version !== manifest.current.version) return { action: "update", reason: "new_version" }
  if (installed.sha256 !== choice.variant.sha256) return { action: "update", reason: "fingerprint_changed" }
  return { action: "none", reason: "up_to_date" }
}

/** The version to fall back to, with its variant for the device; undefined when there is none. */
export function rollbackTarget(
  manifest: ModelManifest,
  device: DeviceProfile,
): { version: string; choice: VariantChoice } | undefined {
  if (!manifest.previous) return undefined
  const choice = chooseVariant(manifest.previous, device)
  return choice ? { version: manifest.previous.version, choice } : undefined
}
