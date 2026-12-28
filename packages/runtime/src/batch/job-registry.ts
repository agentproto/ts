/**
 * Durable job records for the daemon batch service.
 *
 * `BatchStore` already owns the item layout (`<stateDir>/batches/<id>/`), and
 * its `registry()` helper persists job-shaped JSON records next to the item
 * directories (`<stateDir>/batches/<id>.json`). This wrapper keeps that one
 * store in one place: job records, item manifests/results, and the results
 * path the service hands back.
 */

import { rm } from "node:fs/promises"
import { join } from "node:path"
import { BatchStore, type BatchRegistry } from "@agentproto/batch"
import { agentprotoHome } from "../agentproto-home.js"
import { batchJobRecordSchema, type BatchJobRecord } from "./types.js"

export interface BatchJobRegistryOptions {
  /** Directory that holds `batches/` (default `<agentprotoHome>`). */
  readonly stateDir?: string
}

export class BatchJobRegistry {
  readonly stateDir: string
  readonly store: BatchStore
  readonly records: BatchRegistry<BatchJobRecord>

  constructor(opts: BatchJobRegistryOptions = {}) {
    this.stateDir = opts.stateDir ?? agentprotoHome()
    this.store = new BatchStore({ stateDir: this.stateDir })
    this.records = this.store.registry(batchJobRecordSchema)
  }

  save(job: BatchJobRecord): Promise<void> {
    return this.records.save(job)
  }

  load(id: string): Promise<BatchJobRecord | undefined> {
    return this.records.load(id)
  }

  list(): Promise<BatchJobRecord[]> {
    return this.records.list()
  }

  async open(): Promise<BatchJobRecord[]> {
    return (await this.list()).filter(job => job.state === "in_progress")
  }

  async findByIdempotencyKey(key: string, profileRef?: string): Promise<BatchJobRecord | undefined> {
    return (await this.list()).find(
      job => job.idempotencyKey === key && (profileRef === undefined || job.profileRef === profileRef),
    )
  }

  async remove(id: string): Promise<void> {
    await this.records.remove(id)
    await rm(join(this.stateDir, "batches", id), { recursive: true, force: true })
  }

  /** `<stateDir>/batches/<id>/results.jsonl`, where `BatchStore` writes the
   *  results of the batch whose handle id is `id`. */
  resultsPath(id: string): string {
    return join(this.stateDir, "batches", id, "results.jsonl")
  }
}
