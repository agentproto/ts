/**
 * The names the daemon adds to a local-file action's arguments. A leaf module:
 * the import parser reads them without loading the transfer itself.
 */

export const LOCAL_FILE_SIZE_ARG = "fileSizeBytes"
export const LOCAL_FILE_SHA256_ARG = "fileSha256"
/** What the import says of the destination: its words, not something the daemon computed. */
export const LOCAL_FILE_DESTINATION_ARG = "destinationDeclaredByImport"
/** The configured companion command: shown, and part of the content the agreement covers. */
export const LOCAL_FILE_COMMAND_ARG = "fileCommand"
/** A path argument under one of these names would be replaced on the card. */
export const LOCAL_FILE_RESERVED_ARGS: ReadonlySet<string> = new Set([
  LOCAL_FILE_SIZE_ARG,
  LOCAL_FILE_SHA256_ARG,
  LOCAL_FILE_COMMAND_ARG,
  LOCAL_FILE_DESTINATION_ARG,
  "fileDestination",
])
