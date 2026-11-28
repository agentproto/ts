import type { Connector } from "../connector"
import { web } from "./web"

export { web, webTask, WebExt, WEB_CONNECTOR_ID, type WebTaskContext } from "./web"
export { extractArticle, decodeHtml, authorSlug, normalizeDate, MIN_WORDS, DEFAULT_MAX_CHARS, type ArticleExtraction, type ExtractionStatus, type ExtractOptions } from "./extract"

/** Every connector this package ships, in registration order. */
export const shippedConnectors: readonly Connector[] = [web]
