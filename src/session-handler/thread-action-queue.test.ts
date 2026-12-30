/** Tests that one hung thread action cannot block later events and user messages forever. */

import { afterEach, expect, test, vi } from 'vitest'
import { ThreadSessionRuntime } from './thread-session-runtime.js'

afterEach(() => {
  vi.useRealTimers()
})

test('continues with waiting actions and tells the thread after an action hangs', async () => {
  vi.useFakeTimers()
  const send = vi.fn(async (_message: { content: string }) => ({ id: 'notice' }))
  const runtime: ThreadSessionRuntime = Object.assign(
    Object.create(ThreadSessionRuntime.prototype),
    { threadId: 'thread-1', thread: { id: 'thread-1', send }, actionQueue: [], processingAction: false },
  )

  const hung = runtime.dispatchAction(() => new Promise<void>(() => {}), 'event session.idle')
  const hungResult = expect(hung).rejects.toThrow('stuck on "event session.idle"')
  const later = vi.fn(async () => {})
  const laterDone = runtime.dispatchAction(later)

  await vi.advanceTimersByTimeAsync(9 * 60 * 1000)
  expect(later).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(60 * 1000)
  await hungResult
  await laterDone
  expect(later).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})
