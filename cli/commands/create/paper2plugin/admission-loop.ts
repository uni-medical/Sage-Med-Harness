// LOCKED: false
import assert from 'node:assert/strict'
import {entryQaOutcome} from '../../../core/catalog/entry-qa-policy.js'
import {setTimeout as delay} from 'node:timers/promises'

export const maxRechecks = 10
export const maxProposals = 6

// A resumed checks invocation starts with another blind execution. It
// consumes a recheck if an earlier invocation already ran the original.
export function taskRecoveryBudget(limit:number, used:number, started:boolean) {
  assert(Number.isSafeInteger(limit) && limit>=1 && limit<=maxRechecks &&
    Number.isSafeInteger(used) && used>=0 && used<=limit && typeof started==='boolean' && (started || !used),
    'invalid interrupted task budget')
  const remainingRechecks=limit-used
  return {remainingRechecks,resumeRepairRounds:Math.max(0,remainingRechecks-Number(started))}
}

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
  const {stage1_install: installation, stage2_probe: startup} = stages
  return entryQaOutcome({status:'installed', verificationMode:'startup', installation, startup}) === 'verified'
    && [installation, startup].includes('passed')
}

export function temporaryFailure(reason: string) {
  return /\b(?:EAI_AGAIN|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|RATE_LIMIT)\b|socket hang up|(?:HTTP|status(?: code)?)\s*:?\s*(?:429|502|503|504)\b/i.test(reason)
}

/** Installation retries keep the approved bytes, source revision and check policy fixed. */
export async function verifyWithRecovery<T>(limit: number, verify: (round: number) => Promise<T>,
  failure: (value: T) => string | undefined, pause: (ms: number) => Promise<void> = delay,
  repair?: (value:T)=>Promise<boolean>) {
  const failures: string[] = []
  let backoff=false
  return admissionLoop(limit, async (round, exhausted) => {
    if (round && backoff) await pause(Math.min(30000, 1000 * 2 ** (round - 1)))
    let value: T
    try {value = await verify(round)}
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (exhausted || !temporaryFailure(reason)) throw error
      backoff=true
      failures.push('temporary installation error')
      return
    }
    const reason = failure(value)
    if (reason) failures.push(reason.slice(0, 500))
    backoff=Boolean(reason && temporaryFailure(reason))
    if (!reason || exhausted || !backoff && !await repair?.(value)) return {value, actualRechecks:round, failures}
  })
}
