/**
 * The HTTP routes that name an app, classified (the routes outside `/apps/` the tools' table does not see). The server has no route table to
 * enumerate: `__tests__/app-routes-classification.test.ts` scans the sources for route patterns that name an app and fails on one that is not
 * here, so a new route is classified before it ships.
 *  - `edge`: judged by `http/edge.ts` before the route runs (a path under an isolated app that the edge does not list is refused);
 *  - `reach`: judged where the app is named (`reach.ts`);
 *  - `public`: names no app's data, with the reason.
 * Keys are the patterns the scan finds, with every id or parameter written `*`.
 */

export type RouteClass = { readonly how: "edge" | "reach" | "public"; readonly note: string }

export const APP_ROUTES: Readonly<Record<string, RouteClass>> = {
  "/apps": { how: "edge", note: "the prefix itself" },
  "/apps/": { how: "edge", note: "the prefix: every route under it passes the edge" },
  "/apps/*/ui": { how: "edge", note: "the page: redirected to the app's own host" },
  "/apps/*/*/ui*": { how: "edge", note: "the page of a sub-path, read with the server's own grammar" },
  "/apps/*/ui/assets/([^/]*": { how: "edge", note: "the app's assets" },
  "/apps/*/icons/(\\d{1": { how: "edge", note: "the app's icon" },
  "/apps/*/manifest\\.webmanifest": { how: "edge", note: "the app's manifest" },
  "/apps/*/tool-call": { how: "edge", note: "the app's own origin, or an operator's proof with no Origin; a call to another app through it is refused" },
  "/apps/*/link-auth": { how: "edge", note: "the same rule; a signed link is never taken on the usual host" },
  "/apps/*/external-blob": { how: "edge", note: "the same rule, and a GET needs same-origin" },
  "/apps/*/(tool-call|link-auth|external-blob": { how: "edge", note: "the three acting routes named together where a device token is refused on them; each one is classified on its own above" },
  "/apps/*/device-grant/(request|exchange|revoke": { how: "edge", note: "the three device-grant POSTs: on the app's own host only, from its own origin; refused on the usual host, and for an app not served on its own origin" },
  "/apps/*/open/telegram(?:/*": { how: "edge", note: "the entry page of the owner opening (GET): not a route the edge lists, so refused under an isolated app on both hosts; on the usual host it names no app's data and does not say whether the app exists" },
  "/apps/*/open/telegram/(exchange|key|session-link|handover|capabilities": { how: "edge", note: "the POSTs of the owner opening (proof to code, code to key, key to the link of one session, key to code for another page of the same app, key to its capability list): not routes the edge lists, so refused under an isolated app on both hosts; each judges the app itself (the session link only for the session app, with its own key)" },
  "/apps/*/apply": { how: "edge", note: "not a route the edge lists: refused under an isolated app on both hosts" },
  "/apps/[^/]+/apply": { how: "edge", note: "the same route, as the server matches it" },
  "/apps/*/setup/steps/*": { how: "edge", note: "the host-served field of a secret setup step: not a route the edge lists, so refused under an isolated app on both hosts; the value goes only to the slot the step declares" },
  "/apps/*/operator-session": { how: "edge", note: "not a route the edge lists: refused under an isolated app on both hosts" },
  "/apps/x*": { how: "edge", note: "the edge's own reading of a page path" },
  "/apps/call-proof": { how: "public", note: "names no app: a call token's proof for app_call, judged by the tool" },
  "/a2a/apps/": { how: "reach", note: "the prefix of the A2A routes" },
  "/a2a/apps/*": { how: "reach", note: "a task: refused from a page and with no proof" },
  "/a2a/apps/*/\\.well-known/agent-card\\.json": { how: "public", note: "the card: the existence of an app is not a secret and nothing of its data is shown; any action is judged" },
  "/workflows": { how: "reach", note: "GET lists runs with those of an isolated app left out (hideIsolatedRuns); POST judges the app that owns the workflow id, like workflow_start" },
  "/workflows/": { how: "reach", note: "the prefix of the run routes" },
  "/workflows/*": { how: "reach", note: "a run: judged by the app it belongs to, like workflow_status" },
  "/workflows/*/cancel": { how: "reach", note: "judged by the app the run belongs to, like workflow_cancel, after the body is read and before anything changes" },
  "/workflows/*/escalation/resolve": { how: "reach", note: "judged by the app the run belongs to, like workflow_escalation_resolve" },
  "/cron": { how: "public", note: "lists, creates and reads jobs; a job runs later with no request and what it names is judged then; only the registrar's own unedited routine job acts for its app; a job made for an isolated app's routine has its returned text left out (cron-redact.ts)" },
  "/cron/runs": { how: "reach", note: "the history of job runs carries the text a tool returned: for a job made for an isolated app's routine it is left out for a caller that may not reach the app (cron-redact.ts)" },
  "/cron/*": { how: "reach", note: "one job: read, change or delete it; a change or a deletion is judged on the app the job was made for; a change gives it no app identity (the registrar re-checks the action at each fire), and its returned text is left out as for /cron/runs" },
  "/cron/*/run": { how: "public", note: "fires a job now, inside this request: the tool it names is judged by the tool wrapper with this request's reach" },
  "/routines": { how: "public", note: "lists routines with their owner; the existence of an app's routine is not a secret and no data of the app is shown" },
  "/routine-defs/": { how: "public", note: "the prefix of the routine routes" },
  "/routine-defs/reconcile": { how: "public", note: "re-reads the routine files; starts nothing for an app" },
  "/routine-defs/*/enabled": { how: "reach", note: "turns a routine's job on or off: judged on the app that owns the routine; a routine of unknown owner is judged on every isolated app" },
  "/routine-defs/*/trigger": { how: "public", note: "fires a routine now, inside this request: the tool it names is judged by the tool wrapper with this request's reach (a page cannot run an isolated app's routine)" },
  "/activities": { how: "public", note: "read-only projection (state, waitingOn) of what is active, behind the browser-origin guard; it holds no step output or app data" },
  "/activities/*/wait": { how: "public", note: "the same projection for one record, behind the same guard" },
  "/approvals": { how: "reach", note: "GET lists requests, and the content of a request of an isolated app is left out for a caller that may not reach it; POST that names an app is judged like approval_request, after the body is read" },
  "/approvals/": { how: "public", note: "the prefix of the approval routes; the classification test does not see the routes for one request (/:id, /wait, /attachments, /consume), /inbox, /rules and /rules/preview, so they have no row of their own: each leaves out the content of an isolated app's request for a caller that may not reach it, and /consume is refused before any effect like /cancel" },
  "/approvals/[^/]+/decision": { how: "public", note: "an operator's decision on a pending request: it starts nothing by itself, the call that waits goes on under its own checks" },
  "/approvals/[^/]+/decision/[^/]+": { how: "public", note: "the same decision, through a channel adapter with its own proof" },
  "/approvals/[^/]+/cancel": { how: "reach", note: "withdraws a pending request: for a request of an isolated app it is refused before any effect, unless the caller may reach the app" },
  "/policies": { how: "public", note: "completion policies of sessions: no app is named and no app is started" },
  "/policies/": { how: "public", note: "the prefix of the policy routes" },
  "/policies/*/cancel": { how: "public", note: "cancels a completion policy of a session" },
  "/policies/*/ack": { how: "public", note: "acknowledges a completion policy of a session" },
  "/policies/*/wait": { how: "public", note: "waits on a completion policy of a session" },
  "/scopes/": { how: "public", note: "the prefix of the scope routes" },
  "/scopes/*/apps": { how: "public", note: "lists the apps applied to a scope, as app_list_applied does: no data of an app" },
}
