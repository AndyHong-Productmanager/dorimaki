import { expect, test, vi } from 'vitest'
import type { OmoRecord } from './rpc.js'
import { startOmoLogin, type OmoLoginEvent } from './login.js'

let publishRecord: ((record: OmoRecord) => void) | undefined

vi.mock('./sessions.js', () => ({
  openControl: async () => ({
    handle: 'rpc-test',
    conn: {
      onRecord: (handler: (record: OmoRecord) => void) => {
        publishRecord = handler
        return () => {}
      },
      onClose: () => {},
      call: async () => ({}),
    },
  }),
}))
vi.mock('./catalog.js', () => ({ clearOmoCatalog: () => {} }))

test('delivers both verification URL and user code from an RPC device login', async () => {
  const events: OmoLoginEvent[] = []
  await startOmoLogin({ provider: 'github-copilot', onEvent: (event) => events.push(event) })

  publishRecord?.({
    type: 'device_code',
    sessionId: 'rpc-test',
    provider: 'github-copilot',
    verificationUri: 'https://example.com/device',
    userCode: 'TEST-CODE',
  })

  expect(events).toEqual([{ type: 'device', url: 'https://example.com/device', code: 'TEST-CODE' }])
})
