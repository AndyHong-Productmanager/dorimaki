import * as fs from 'node:fs/promises'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  homedir: vi.fn(),
  callControl: vi.fn(),
  clearOmoCatalog: vi.fn(),
}))

vi.mock('node:os', () => ({
  default: { homedir: mocks.homedir },
}))

vi.mock('./sessions.js', () => ({
  callControl: mocks.callControl,
}))

vi.mock('./catalog.js', () => ({
  clearOmoCatalog: mocks.clearOmoCatalog,
}))

import {
  getOmoApiKeyDirectory,
  listOmoApiKeyProviders,
  loginOmoApiKeyFromFile,
} from './api-login.js'

let home: string
let directory: string

beforeEach(async () => {
  home = await fs.mkdtemp('/tmp/dorimaki-api-login-')
  mocks.homedir.mockReturnValue(home)
  directory = getOmoApiKeyDirectory()
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  await fs.chmod(directory, 0o700)
  mocks.callControl.mockReset()
  mocks.callControl.mockResolvedValue({ data: {}, state: {} })
  mocks.clearOmoCatalog.mockReset()
})

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true })
})

describe('listOmoApiKeyProviders', () => {
  test('keeps only API-key providers and returns display-safe fields', async () => {
    mocks.callControl.mockResolvedValue({
      data: {
        providers: [
          { id: 'oauth-provider', name: 'OAuth Provider', authType: 'oauth', status: { configured: true } },
          { id: 'api-provider', name: 'API Provider', authType: 'api_key', status: { configured: true } },
          { id: 'unnamed-api-provider', authType: 'api_key', status: {} },
        ],
      },
      state: {},
    })

    await expect(listOmoApiKeyProviders()).resolves.toEqual([
      { id: 'api-provider', name: 'API Provider', configured: true },
      { id: 'unnamed-api-provider', name: 'unnamed-api-provider', configured: false },
    ])
    expect(mocks.callControl).toHaveBeenCalledWith(home, 'get_auth_providers')
  })
})

describe('loginOmoApiKeyFromFile', () => {
  test('imports a private regular file, clears the catalog, and does not return its contents', async () => {
    await fs.writeFile(path.join(directory, 'provider.key'), 'not-a-real-api-key\n', { mode: 0o600 })
    await fs.chmod(path.join(directory, 'provider.key'), 0o600)

    await expect(loginOmoApiKeyFromFile('api-provider', 'provider.key')).resolves.toBeUndefined()

    expect(mocks.callControl).toHaveBeenCalledWith(home, 'login_api_key', {
      provider: 'api-provider',
      key: 'not-a-real-api-key',
    })
    expect(mocks.clearOmoCatalog).toHaveBeenCalledOnce()
  })

  test('passes an optional provider region when importing a private key file', async () => {
    await fs.writeFile(path.join(directory, 'regional.key'), 'not-a-real-api-key', { mode: 0o600 })

    await loginOmoApiKeyFromFile('regional-provider', 'regional.key', 'global')

    expect(mocks.callControl).toHaveBeenCalledWith(home, 'login_api_key', {
      provider: 'regional-provider',
      key: 'not-a-real-api-key',
      region: 'global',
    })
  })

  test.each(['', '.hidden', '../key', 'key/name', 'key name'])(
    'rejects an unsafe API-key file name',
    async (fileName) => {
      await expect(loginOmoApiKeyFromFile('api-provider', fileName)).rejects.toThrow('file name')
      expect(mocks.callControl).not.toHaveBeenCalled()
    },
  )

  test('rejects a non-string API-key file name', async () => {
    await expect(loginOmoApiKeyFromFile('api-provider', undefined as unknown as string)).rejects.toThrow('file name')
    expect(mocks.callControl).not.toHaveBeenCalled()
  })

  test('rejects a file that is readable by group or other users', async () => {
    const filePath = path.join(directory, 'weak.key')
    await fs.writeFile(filePath, 'not-a-real-api-key', { mode: 0o600 })
    await fs.chmod(filePath, 0o640)

    await expect(loginOmoApiKeyFromFile('api-provider', 'weak.key')).rejects.toThrow('group or other users')
    expect(mocks.callControl).not.toHaveBeenCalled()
  })

  test('rejects symlinks instead of following them', async () => {
    const targetPath = path.join(directory, 'target.key')
    await fs.writeFile(targetPath, 'not-a-real-api-key', { mode: 0o600 })
    await fs.chmod(targetPath, 0o600)
    await fs.symlink('target.key', path.join(directory, 'linked.key'))

    await expect(loginOmoApiKeyFromFile('api-provider', 'linked.key')).rejects.toThrow('regular file')
    expect(mocks.callControl).not.toHaveBeenCalled()
  })

  test('rejects a secrets directory that is readable by group or other users', async () => {
    await fs.chmod(directory, 0o755)

    await expect(loginOmoApiKeyFromFile('api-provider', 'missing.key')).rejects.toThrow('group or other users')
    expect(mocks.callControl).not.toHaveBeenCalled()
  })
})
