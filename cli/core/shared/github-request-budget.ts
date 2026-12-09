// LOCKED: false

/** A clock boundary keeps bounded GitHub retries deterministic without real sleeps in tests. */
export interface GithubRequestClock {
  now(): number
  wallTime(): number
  timeout(milliseconds: number): AbortSignal
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>
}

function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = (): void => { signal.removeEventListener('abort', abort); resolve() }
    const timer = setTimeout(finish, milliseconds)
    const abort = (): void => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
  })
}

const realClock: GithubRequestClock = {
  now: () => performance.now(),
  wallTime: () => Date.now(),
  timeout: milliseconds => AbortSignal.timeout(milliseconds),
  sleep: abortableSleep,
}

export class GithubHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'GithubHttpError' }
}

export class GithubRequestBudgetError extends Error {
  constructor(readonly url: string, readonly budgetMs: number, readonly elapsedMs: number,
    readonly attempts: number, readonly status?: number, readonly requiredWaitMs?: number) {
    super(`GitHub request retry budget exhausted: ${url}; budget=${budgetMs}ms; elapsed=${Math.round(elapsedMs)}ms; attempts=${attempts}`
      + (status === undefined ? '' : `; HTTP ${status}`)
      + (requiredWaitMs === undefined ? '' : `; server requires wait=${Math.round(requiredWaitMs)}ms`))
    this.name = 'GithubRequestBudgetError'
  }
}

export interface GithubRequestBudgetOptions {
  budgetMs?: number
  maximumAttempts?: number
  retryDelaysMs?: readonly number[]
  clock?: GithubRequestClock
  retryableError?: (error: unknown) => boolean
  describeError?: (error: unknown) => string
}

function retryAfterMilliseconds(headers: Headers, wallTime: number): number | undefined {
  const retryAfter = headers.get('retry-after')
  const waits: number[] = []
  if (retryAfter !== null) {
    if (/^\d+(?:\.\d+)?$/.test(retryAfter.trim())) waits.push(Number(retryAfter) * 1_000)
    else if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retryAfter)) {
      const date = Date.parse(retryAfter)
      if (Number.isFinite(date)) waits.push(Math.max(0, date - wallTime))
    }
  }
  const resetHeader = headers.get('x-ratelimit-reset')
  const reset = Number(resetHeader)
  if (headers.get('x-ratelimit-remaining') === '0' && resetHeader !== null
    && Number.isSafeInteger(reset) && reset > 0) waits.push(Math.max(0, reset * 1_000 - wallTime))
  const finite = waits.filter(wait => Number.isFinite(wait) && wait >= 0)
  return finite.length === 0 ? undefined : Math.max(...finite) + 1_000
}

async function awaitWithSignal(pending: Promise<Response>, signal: AbortSignal): Promise<Response> {
  return await new Promise<Response>((resolve, reject) => {
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason) }
    pending.then(response => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) void response.body?.cancel().catch(() => undefined)
      else resolve(response)
    }, error => { signal.removeEventListener('abort', abort); reject(error) })
    // Always observe pending before rejecting an already-aborted request, avoiding orphaned rejections.
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

/** One total deadline covers fetch attempts and rate-limit/backoff waits; 4xx remain distinguishable. */
export async function fetchGithubWithinBudget(fetcher: typeof fetch, url: URL, init: RequestInit,
  timeoutMs: number, options: GithubRequestBudgetOptions = {}): Promise<Response> {
  const budgetMs = options.budgetMs ?? 60_000
  const maximumAttempts = options.maximumAttempts ?? 6
  const retryDelays = options.retryDelaysMs ?? [400, 1_000, 2_000, 4_000, 8_000]
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0
    || !Number.isSafeInteger(maximumAttempts) || maximumAttempts < 1
    || retryDelays.length === 0 || retryDelays.some(delay => !Number.isSafeInteger(delay) || delay < 0)) {
    throw new Error('invalid GitHub request retry budget')
  }
  const clock = options.clock ?? realClock
  const started = clock.now()
  const budgetSignal = clock.timeout(budgetMs)
  const signal = init.signal === undefined || init.signal === null ? budgetSignal : AbortSignal.any([budgetSignal, init.signal])
  const remaining = (): number => Math.max(0, budgetMs - (clock.now() - started))
  const exhausted = (attempts: number, status?: number, wait?: number): GithubRequestBudgetError =>
    new GithubRequestBudgetError(url.href, budgetMs, clock.now() - started, attempts, status, wait)
  const retryable = options.retryableError ?? (error => error instanceof TypeError
    || error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
  const describe = options.describeError ?? (error => error instanceof Error ? error.message : String(error))
  for (let attempt = 0; attempt < maximumAttempts; attempt++) {
    if (init.signal?.aborted === true) init.signal.throwIfAborted()
    if (signal.aborted || remaining() <= 0) throw exhausted(attempt)
    const requestSignal = AbortSignal.any([signal, clock.timeout(Math.max(1, Math.ceil(Math.min(timeoutMs, remaining()))))])
    let response: Response
    try {
      response = await awaitWithSignal(fetcher(url, { ...init, signal: requestSignal }), requestSignal)
    } catch (error) {
      if (init.signal?.aborted === true) init.signal.throwIfAborted()
      if (budgetSignal.aborted || remaining() <= 0) throw exhausted(attempt + 1)
      if (!retryable(error) || attempt === maximumAttempts - 1) {
        throw new Error(`GitHub request failed after ${attempt + 1} attempt(s): ${url.href}; ${describe(error)}`, { cause: error })
      }
      const delay = retryDelays[attempt] ?? retryDelays.at(-1)!
      if (delay >= remaining()) throw exhausted(attempt + 1, undefined, delay)
      try { await clock.sleep(delay, signal) } catch (error) {
        if (init.signal?.aborted === true) init.signal.throwIfAborted()
        if (budgetSignal.aborted || remaining() <= 0) throw exhausted(attempt + 1)
        throw error
      }
      continue
    }
    const explicitWait = retryAfterMilliseconds(response.headers, clock.wallTime())
    // Ordinary permission failures and missing sources are terminal. Do not translate either into the other.
    if (response.status !== 429 && !(response.status === 403 && explicitWait !== undefined)
      || attempt === maximumAttempts - 1) return response
    const delay = explicitWait ?? (retryDelays[attempt] ?? retryDelays.at(-1)!)
    if (delay >= remaining()) {
      void response.body?.cancel().catch(() => undefined)
      throw exhausted(attempt + 1, response.status, delay)
    }
    void response.body?.cancel().catch(() => undefined)
    try { await clock.sleep(delay, signal) } catch (error) {
      if (init.signal?.aborted === true) init.signal.throwIfAborted()
      if (budgetSignal.aborted || remaining() <= 0) throw exhausted(attempt + 1, response.status, delay)
      throw error
    }
  }
  throw exhausted(maximumAttempts)
}
