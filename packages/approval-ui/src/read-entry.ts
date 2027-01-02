/**
 * The parts of this package that read the daemon's answers and write plain text, with no React: `@agentproto/approval-ui/read`.
 * A page that renders without React imports this entry, so nothing of the components is bundled with it.
 */
export { readApproval, readApprovalList } from "./read.js"
export { approvalIdFromSearch, singleRequestView, type SingleRequestView } from "./single.js"
export { describePreview, COMPACT, FULL, type Bounds, type LeftOut, type PreviewModel } from "./preview-model.js"
export { approvalsOfInbox, inboxUnavailable, readInbox, readInboxEntry, type InboxDecidedBy, type InboxEntry, type InboxOption, type InboxPage, type InboxPrompt } from "./inbox.js"
export { DEFAULT_LABELS, label, labelOfValue, type LabelKey, type Labels } from "./labels.js"
export { cleanText, stripHidden } from "./text.js"
export type { ApprovalItem, ApprovalRequester, ApprovalSourceView } from "./types.js"
