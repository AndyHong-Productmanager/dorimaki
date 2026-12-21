// Tests Discord slash command payloads for quick agent commands.

import { describe, expect, test, vi } from 'vitest'
import { buildQuickAgentSlashCommand, registerCommands } from './discord-command-registration.js'

const { put } = vi.hoisted(() => ({ put: vi.fn() }))
vi.mock('./discord-urls.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./discord-urls.js')>(),
  createDiscordRest: () => ({ put }),
}))

test('six thread model shortcuts survive the guild command cap without extra arguments', async () => {
  vi.stubEnv('DORIMAKI_ENGINE', 'omo')
  try {
    await registerCommands({
      token: '', appId: '1', guildIds: ['2'],
      userCommands: Array.from({ length: 110 }, (_, i) => ({ name: `extra-${i}`, template: '' })),
    })
    const commands: { name: string; options?: unknown[] }[] = put.mock.calls[0][1].body
    const shortcuts = commands.filter(({ name }) => /^\d/.test(name))
    expect(shortcuts.map(({ name }) => name)).toEqual([
      '1-opus5-6-med', '2-opus5-6-high',
      '3-astra6-3-med', '4-astra6-3-high',
      '5-fable5-2-med', '6-fable5-2-high',
    ])
    expect(shortcuts.flatMap(({ options }) => options ?? [])).toEqual([])
  } finally {
    vi.unstubAllEnvs()
  }
})

describe('buildQuickAgentSlashCommand', () => {
  test('puts variant last after prompt', () => {
    const command = buildQuickAgentSlashCommand({
      commandName: 'plan-agent',
      description: 'Switch to plan agent',
    }).toJSON()

    expect(command.options?.map((option) => option.name)).toMatchInlineSnapshot(`
      [
        "prompt",
        "variant",
      ]
    `)
  })
})
