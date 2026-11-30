import type { QueryResult, QueryResultRow } from "pg"

/** What a store needs from a connection: a pool, or the client of a running unit. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<R>>
}
