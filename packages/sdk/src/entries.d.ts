declare module "*/entries.mjs" {
  export const ENTRIES: Record<string, string>
  export const isThirdParty: (id: string) => boolean
}
