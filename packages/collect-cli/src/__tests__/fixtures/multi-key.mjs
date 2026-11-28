import { makeConnector } from "./make.mjs"

export const ka = makeConnector({ id: "ka", transports: ["api"], access: { level: "key", secret: "KEY_A_ENV" } })
export const kb = makeConnector({ id: "kb", transports: ["api"], access: { level: "key", secret: "KEY_B_ENV" } })
