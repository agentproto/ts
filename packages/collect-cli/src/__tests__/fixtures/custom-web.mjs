import { makeConnector } from "./make.mjs"

// A user module that defines its own connector under the id of a shipped one.
export const web = makeConnector({ id: "web" })
