import { expect, test, vi } from 'vitest'
import type { OmoRecord } from './rpc.js'
import { startOmoLogin, type OmoLoginEvent } from './login.js'

let publishRecord: ((record: OmoRecord) => void) | undefined
const rpcCall = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({}))

vi.mock('./sessions.js', () => ({
  openControl: async () => ({
    handle: 'rpc-test',
    conn: {
      onRecord: (handler: (record: OmoRecord) => void) => {
        publishRecord = handler
        return () => {}
      },
      onClose: () => {},
      call: rpcCall,
    },
  }),
}))
vi.mock('./catalog.js', () => ({ clearOmoCatalog: () => {} }))

test('Claude uses the suggested free name for blank or duplicate input only', async () => {
  const login = await startOmoLogin({ provider: 'anthropic-subscription', onEvent: () => {} })
  for (const [value, expected] of [['', 'account-3'], ['default', 'account-3'], ['work', 'work']]) {
    publishRecord?.({
      type: 'extension_ui_request', method: 'input', sessionId: 'rpc-test', id: 'name',
      title: 'Name for this account (existing: default, account-2; press Enter to add account-3, or type a name)',
    })
    await login.answer('name', value)
    expect(rpcCall.mock.calls.at(-1)?.[1].value).toBe(expected)
  }
  publishRecord?.({
    type: 'extension_ui_request', method: 'input', sessionId: 'rpc-test', id: 'code',
    title: 'Paste the code Anthropic shows after you sign in:',
  })
  await login.answer('code', 'default')
  expect(rpcCall.mock.calls.at(-1)?.[1].value).toBe('default')
})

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
