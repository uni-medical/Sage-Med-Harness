// LOCKED: false
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'

export const maxRechecks = 10
export const maxProposals = 6

/** The initial observation is free. Only a completed recheck advances the counter. */
export async function admissionLoop<T>(limit: number, step: (round: number, exhausted: boolean) => Promise<T | undefined>): Promise<T> {
  assert(Number.isSafeInteger(limit) && limit >= 0 && limit <= maxRechecks, 'invalid admission repair limit')
  for (let round = 0; round <= limit; round++) {
    const result = await step(round, round === limit)
    if (result !== undefined) return result
  }
  throw Error('admission did not stop at the recheck limit')
}

// Install QA also records deferred credential checks. They cannot prove a live invocation.
export function completedReuse(stages: {stage1_install:string; stage2_probe:string}) {
  return [stages.stage1_install, stages.stage2_probe].every(value => value === 'passed' || value === 'not-applicable')
    && [stages.stage1_install, stages.stage2_probe].includes('passed')
}

export function temporaryFailure(reason: string) {
  return /\b(?:EAI_AGAIN|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|RATE_LIMIT)\b|socket hang up|(?:HTTP|status(?: code)?)\s*:?\s*(?:429|502|503|504)\b/i.test(reason)
}

/** Installation retries keep the approved bytes, source revision and check policy fixed. */
export async function verifyWithRecovery<T>(limit: number, verify: (round: number) => Promise<T>,
  failure: (value: T) => string | undefined, pause: (ms: number) => Promise<void> = delay) {
  const failures: string[] = []
  return admissionLoop(limit, async (round, exhausted) => {
    if (round) await pause(Math.min(30000, 1000 * 2 ** (round - 1)))
    let value: T
    try {value = await verify(round)}
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (exhausted || !temporaryFailure(reason)) throw error
      failures.push('temporary installation error')
      return
    }
    const reason = failure(value)
    if (reason) failures.push(reason.slice(0, 500))
    if (!reason || exhausted || !temporaryFailure(reason)) return {value, actualRechecks:round, failures}
  })
}
