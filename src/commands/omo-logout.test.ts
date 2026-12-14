import { expect, test, vi } from 'vitest'
import type { ButtonInteraction, ChatInputCommandInteraction, StringSelectMenuInteraction } from 'discord.js'
import { handleOmoLogoutCommand, handleOmoLogoutComponent } from './omo-logout.js'

const logout = vi.hoisted(() => vi.fn())
vi.mock('../omo/sessions.js', () => ({
  callControl: async (_cwd: string, type: string, params: unknown) => {
    if (type === 'get_auth_providers') return { data: { providers: [
      { id: 'anthropic-subscription', authType: 'oauth', status: { configured: true } },
    ] } }
    if (type === 'get_provider_accounts') return { data: { accounts: [
      { name: 'external', source: 'env' }, { name: 'default', source: 'login' },
      { name: 'second', source: 'login' },
    ] } }
    if (type !== 'account_remove') throw new Error(type)
    logout(params)
    return {}
  },
}))
vi.mock('../omo/catalog.js', () => ({ clearOmoCatalog: vi.fn() }))
vi.mock('../session-handler/model-utils.js', () => ({ clearModelListCache: vi.fn() }))

async function confirmDialog() {
  logout.mockClear()
  const editReply = vi.fn()
  const shared = { user: { id: 'owner' }, editReply, deferUpdate: vi.fn(), reply: vi.fn() }
  await handleOmoLogoutCommand({ ...shared, deferReply: vi.fn() } as unknown as ChatInputCommandInteraction)
  const [menu] = editReply.mock.calls[0][0].components[0].toJSON().components
  expect(menu.options.map(option => option.label)).toEqual([
    'anthropic-subscription / default', 'anthropic-subscription / second',
  ])
  await handleOmoLogoutComponent({
    ...shared, customId: menu.custom_id, values: [menu.options[0].value], isStringSelectMenu: () => true,
  } as unknown as StringSelectMenuInteraction)
  expect(logout).not.toHaveBeenCalled()
  const buttons = editReply.mock.calls[1][0].components[0].toJSON().components
  return (index: number, id = 'owner') => handleOmoLogoutComponent({
    ...shared, user: { id }, customId: buttons[index].custom_id, isButton: () => true,
  } as unknown as ButtonInteraction)
}

test('only the owner can confirm once, targeting the selected slot', async () => {
  const click = await confirmDialog()
  await click(0, 'other')
  expect(logout).not.toHaveBeenCalled()
  await click(0)
  await click(0)
  expect(logout.mock.calls).toEqual([[{ provider: 'anthropic-subscription', name: 'default' }]])
})

test('cancelling invalidates the confirmation', async () => {
  const click = await confirmDialog()
  await click(1)
  await click(0)
  expect(logout).not.toHaveBeenCalled()
})
