/** Tests the omo session list honors the filters external sync relies on. */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { getDataDir, setDataDir } from '../config.js'
import { createOmoClient } from './client.js'
import { newSessionId } from './ids.js'
import { writeSessionMeta } from './sessions.js'

let previousDataDir: string
let dataDir: string

beforeEach(() => {
  previousDataDir = getDataDir()
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dorimaki-omo-list-'))
  setDataDir(dataDir)
})

afterEach(() => {
  setDataDir(previousDataDir)
  fs.rmSync(dataDir, { recursive: true, force: true })
})

function addSession(cwd: string, updated: number): string {
  const id = newSessionId()
  writeSessionMeta({ id, cwd, created: updated, updated, title: '' })
  return id
}

test('session.list filters by directory and start, then limits to the newest', async () => {
  const old = addSession('/a', 100)
  const recent = addSession('/a', 200)
  const newest = addSession('/a', 300)
  const other = addSession('/b', 400)
  const { session } = createOmoClient({ directory: '/a' })
  const ids = async (params?: Parameters<typeof session.list>[0]) => {
    return (await session.list(params)).data.map((item) => item.id)
  }

  expect(await ids({ directory: '/a', start: 200, limit: 50 })).toEqual([newest, recent])
  expect(await ids({ directory: '/a', limit: 1 })).toEqual([newest])
  expect(await ids()).toEqual([other, newest, recent, old])
})
