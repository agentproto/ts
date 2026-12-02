/**
 * Logical turn end: for vendors with no native turn-end event, the kit
 * decides a turn ended when the model has been quiet for a window. Any model
 * output (audio or transcript) re-arms the window; a re-armed window that
 * expires fires `onTurnEnd` once per opened turn.
 */
export interface LogicalTurnEndOptions {
  /** Quiet window that closes an open turn. */
  quietMs: number
  /** Called once per opened turn, after `quietMs` without model activity. */
  onTurnEnd(): void
}

export interface LogicalTurnEndHandle {
  /** Model output: re-arms the window, opens a turn if none is open. */
  activity(): void
  /** The turn in progress was cut (interruption): closes it without firing. */
  cancel(): void
  /** Dispose. Never fires; activity after it is ignored. */
  close(): void
}

export function createLogicalTurnEnd(opts: LogicalTurnEndOptions): LogicalTurnEndHandle {
  const { quietMs, onTurnEnd } = opts
  let timer: ReturnType<typeof setTimeout> | undefined
  let turnOpen = false
  let closed = false
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  return {
    activity() {
      if (closed) return
      turnOpen = true
      clear()
      timer = setTimeout(() => {
        timer = undefined
        if (closed || !turnOpen) return
        turnOpen = false
        onTurnEnd()
      }, quietMs)
      ;(timer as { unref?: () => void }).unref?.()
    },
    cancel() {
      if (closed) return
      turnOpen = false
      clear()
    },
    close() {
      if (closed) return
      closed = true
      turnOpen = false
      clear()
    },
  }
}
