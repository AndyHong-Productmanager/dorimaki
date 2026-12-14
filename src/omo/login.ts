// omo provider login over RPC (`login_start`), surfaced to Discord by
// commands/omo-login.ts.
//
// Logins are fire-command-then-subscribe: the command answers once the flow
// starts, then the URL, progress lines, mid-flow dialogs and the final
// result arrive as event records on the control session.

import os from 'node:os'

import { createLogger, LogPrefix } from '../logger.js'
import { clearOmoCatalog } from './catalog.js'
import type { OmoRecord } from './rpc.js'
import { callControl, openControl } from './sessions.js'

const logger = createLogger(LogPrefix.LOGIN)

export type OmoAuthProvider = {
  id: string
  name: string
  configured: boolean
  loginId?: string
}

export type OmoLoginEvent =
  | { type: 'url'; url: string }
  | { type: 'device'; url: string; code: string }
  | { type: 'progress'; text: string }
  | { type: 'select'; requestId: string; title: string; options: string[] }
  | { type: 'input'; requestId: string; title: string; placeholder: string | undefined }
  | { type: 'end'; success: boolean; error: string | undefined }

export type OmoLogin = {
  answer: (requestId: string, value: string) => Promise<void>
  cancel: () => Promise<void>
}

/** OAuth providers omo can sign in to. API keys stay on the omo CLI. */
export async function listOmoOAuthProviders(): Promise<OmoAuthProvider[]> {
  const { data } = await callControl(os.homedir(), 'get_auth_providers')
  const rows: Array<Record<string, any>> = Array.isArray(data?.providers) ? data.providers : []
  return rows
    .filter((row) => row.authType === 'oauth' && typeof row.id === 'string')
    .map((row) => ({
      id: row.id,
      name: typeof row.name === 'string' ? row.name : row.id,
      configured: row.status?.configured === true,
      ...(typeof row.loginId === 'string' ? { loginId: row.loginId } : {}),
    }))
}

export async function startOmoLogin({
  provider,
  onEvent,
}: {
  provider: string
  onEvent: (event: OmoLoginEvent) => void
}): Promise<OmoLogin> {
  const control = await openControl(os.homedir())
  let finished = false
  let accountPrompt: { id: string; existing: string[]; suggested: string } | undefined

  const unsubscribe = control.conn.onRecord((record: OmoRecord) => {
    if (finished || record.sessionId !== control.handle) return
    switch (record.type) {
      case 'auth_login_url':
        if (record.provider === provider) onEvent({ type: 'url', url: String(record.url) })
        return
      case 'device_code':
        if (record.provider === provider && typeof record.verificationUri === 'string' && typeof record.userCode === 'string') {
          onEvent({ type: 'device', url: record.verificationUri, code: record.userCode })
        }
        return
      case 'auth_login_progress':
        if (record.provider === provider) onEvent({ type: 'progress', text: String(record.text ?? '') })
        return
      case 'auth_login_end':
        if (record.provider !== provider) return
        finished = true
        unsubscribe()
        clearOmoCatalog()
        onEvent({
          type: 'end',
          success: record.success === true,
          error: typeof record.error === 'string' ? record.error : undefined,
        })
        return
      case 'extension_ui_request':
        if (record.method === 'select' && Array.isArray(record.options)) {
          onEvent({
            type: 'select',
            requestId: String(record.id),
            title: String(record.title ?? 'Choose an option'),
            options: record.options.map(String),
          })
        } else if (record.method === 'input') {
          const title = String(record.title ?? 'Enter a value')
          const match = /^Name for this account \(existing: ([^;]+); press Enter to add ([\w-]+)/.exec(title)
          accountPrompt = provider === 'anthropic-subscription' && match
            ? { id: String(record.id), existing: match[1].split(',').map(name => name.trim()), suggested: match[2] }
            : undefined
          onEvent({
            type: 'input',
            requestId: String(record.id),
            title,
            placeholder: typeof record.placeholder === 'string' ? record.placeholder : undefined,
          })
        }
        return
      default:
        return
    }
  })
  control.conn.onClose(() => {
    if (finished) return
    finished = true
    unsubscribe()
    onEvent({ type: 'end', success: false, error: 'omo engine stopped' })
  })

  try {
    await control.conn.call('login_start', { sessionId: control.handle, provider })
  } catch (e) {
    finished = true
    unsubscribe()
    throw e
  }
  logger.log(`[OMO LOGIN] started ${provider}`)

  return {
    async answer(requestId, value) {
      if (accountPrompt?.id === requestId) {
        if (!value || accountPrompt.existing.includes(value)) {
          value = accountPrompt.suggested
          onEvent({ type: 'progress', text: `Adding Claude account: ${value}` })
        }
        accountPrompt = undefined
      }
      await control.conn.call('extension_ui_response', {
        sessionId: control.handle,
        uiRequestId: requestId,
        value,
      })
    },
    async cancel() {
      if (finished) return
      await control.conn.call('login_cancel', { sessionId: control.handle, provider })
    },
  }
}
