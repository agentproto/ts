import type { Connector } from "../connector"
import { web } from "./web"
import { hackernews } from "./hackernews"
import { reddit } from "./reddit"

export { web, webTask, WebExt, WEB_CONNECTOR_ID, type WebTaskContext } from "./web"
export { extractArticle, decodeHtml, charsetOf, authorSlug, normalizeDate, MIN_WORDS, DEFAULT_MAX_CHARS, DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_LINKS, DEFAULT_MAX_LINK_BYTES, MAX_URL_LENGTH, type ArticleExtraction, type ExtractionStatus, type ExtractOptions } from "./extract"
export { hackernews, hackernewsSearchTask, HackernewsExt, HACKERNEWS_CONNECTOR_ID } from "./hackernews"
export { reddit, redditTask, RedditExt, REDDIT_CONNECTOR_ID, type RedditTaskContext } from "./reddit"

/** Every connector this package ships, in registration order. */
export const shippedConnectors: readonly Connector[] = [web, hackernews, reddit]
