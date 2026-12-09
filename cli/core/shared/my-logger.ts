// LOCKED: false

import assert from 'node:assert/strict'

export type MyLogLevel = 'debug' | 'info' | 'warning' | 'error'

export interface MyLogRecord {
  level: MyLogLevel
  scope: string
  event: string
  data?: Record<string, unknown>
}

export type MyLogSink = (record: MyLogRecord) => void

/** Small structured logger used by maintainer-side generation scripts. */
export class my_logger {
  readonly #scope: string
  readonly #sink: MyLogSink

  /**
   * Data:
   * - scope: stable module or pipeline name.
   * - sink: output boundary selected by the caller.
   * Algorithm:
   * 1. Assert the internal scope invariant.
   * 2. Retain the injected sink without introducing global logger state.
   */
  constructor(scope: string, sink: MyLogSink = record => process.stderr.write(`${JSON.stringify(record)}\n`)) {
    assert.equal(scope.trim(), scope)
    assert.notEqual(scope, '')
    this.#scope = scope
    this.#sink = sink
  }

  /** Data: level, event, and optional fields. Algorithm: validate and emit one structured record. */
  #emit(level: MyLogLevel, event: string, data?: Record<string, unknown>): void {
    assert.equal(event.trim(), event)
    assert.notEqual(event, '')
    this.#sink({ level, scope: this.#scope, event, ...(data === undefined ? {} : { data }) })
  }

  debug(event: string, data?: Record<string, unknown>): void { this.#emit('debug', event, data) }
  info(event: string, data?: Record<string, unknown>): void { this.#emit('info', event, data) }
  warning(event: string, data?: Record<string, unknown>): void { this.#emit('warning', event, data) }
  error(event: string, data?: Record<string, unknown>): void { this.#emit('error', event, data) }
}
