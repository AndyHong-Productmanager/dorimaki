import { beforeEach, describe, expect, test, vi } from 'vitest'
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js'
import {
  handleOmoLoginButton,
  handleOmoLoginCommand,
  handleOmoLoginModalSubmit,
  handleOmoLoginSelect,
} from './omo-login.js'
import type { OmoLoginEvent } from '../omo/login.js'

let loginMode: 'browser' | 'headless' | 'device' | 'account' = 'browser'

beforeEach(() => { loginMode = 'browser' })

vi.mock('../omo/login.js', () => ({
  listOmoOAuthProviders: async () => [
    { id: 'anthropic-subscription', name: 'Anthropic Subscription (Claude Pro/Max)', configured: false },
    { id: 'github-copilot', name: 'GitHub Copilot', configured: false },
  ],
  startOmoLogin: async ({ onEvent }: {
    onEvent: (event: OmoLoginEvent) => void
  }) => {
    if (loginMode === 'browser') {
      onEvent({
        type: 'input',
        requestId: 'paste-code',
        title: 'Paste the code Anthropic shows after you sign in:',
        placeholder: 'https://claude.ai/oauth/authorize?test=1',
      })
    } else if (loginMode === 'headless') {
      onEvent({
        type: 'select',
        requestId: 'method',
        title: 'Select Anthropic login method:',
        options: ['Browser login (default)', 'Copy code login (headless)'],
      })
    } else if (loginMode === 'account') {
      onEvent({
        type: 'input',
        requestId: 'account-name',
        title: 'Choose a name for your Claude account',
        placeholder: 'account-2',
      })
    } else {
      onEvent({
        type: 'device',
        url: 'https://example.com/device',
        code: 'TEST-CODE',
      })
    }
    return {
      answer: async (_requestId: string, value: string) => {
        if (value === 'Copy code login (headless)') {
          onEvent({ type: 'url', url: 'https://claude.ai/oauth/authorize?headless=1' })
        } else if (value === '') {
          onEvent({ type: 'url', url: 'https://claude.ai/oauth/authorize?account=2' })
          onEvent({
            type: 'input',
            requestId: 'paste-code',
            title: 'Paste the code Anthropic shows after you sign in:',
            placeholder: 'Paste code',
          })
        }
      },
      cancel: async () => {},
    }
  },
}))

vi.mock('../omo/api-login.js', () => ({
  getOmoApiKeyDirectory: () => '/home/bot/.dorimaki/api-keys',
  listOmoApiKeyProviders: async () => [{ id: 'anthropic', name: 'Anthropic API', configured: false }],
  loginOmoApiKeyFromFile: async () => {},
}))

describe('omo login', () => {
  test('shows the account-name prompt before the OAuth link is available', async () => {
    loginMode = 'account'
    const commandReply = vi.fn(async () => {})
    await handleOmoLoginCommand({
      deferReply: async () => {},
      editReply: commandReply,
    } as unknown as ChatInputCommandInteraction)
    const providerId = commandReply.mock.calls.at(-1)?.[0].components[0].toJSON().components[0]?.custom_id
    const selectReply = vi.fn(async () => {})
    await handleOmoLoginSelect({
      customId: providerId,
      values: ['anthropic-subscription'],
      deferUpdate: async () => {},
      editReply: selectReply,
    } as unknown as StringSelectMenuInteraction)

    const reply = selectReply.mock.calls.at(-1)?.[0]
    expect(reply.content).toContain('Choose a name for your Claude account')
    expect(reply.components[0].toJSON().components[0].label).toBe('Enter response')

    const showModal = vi.fn(async () => {})
    await handleOmoLoginButton({
      customId: reply.components[0].toJSON().components[0].custom_id,
      showModal,
    } as unknown as ButtonInteraction)
    const input = showModal.mock.calls[0]?.[0].toJSON().components[0].components[0]
    expect(input.label).toBe('Response')
    expect(input.required).toBe(false)
    const modalId = showModal.mock.calls[0]?.[0].toJSON().custom_id
    await handleOmoLoginModalSubmit({
      customId: modalId,
      deferUpdate: async () => {},
      editReply: selectReply,
      fields: { getTextInputValue: () => '' },
    } as unknown as ModalSubmitInteraction)
    expect(selectReply.mock.calls.at(-1)?.[0].content)
      .toContain('[Open the sign-in page](https://claude.ai/oauth/authorize?account=2)')
  })

  test('shows the sign-in link when Anthropic sends it in the paste prompt', async () => {
    const commandReply = vi.fn(async () => {})
    await handleOmoLoginCommand({
      deferReply: async () => {},
      editReply: commandReply,
    } as unknown as ChatInputCommandInteraction)
    const menu = commandReply.mock.calls.at(-1)?.[0].components[0].toJSON()
    const customId = menu?.components[0]?.custom_id
    expect(customId).toBeDefined()

    const selectReply = vi.fn(async () => {})
    await handleOmoLoginSelect({
      customId,
      values: ['anthropic-subscription'],
      deferUpdate: async () => {},
      editReply: selectReply,
    } as unknown as StringSelectMenuInteraction)

    expect(selectReply.mock.calls.at(-1)?.[0].content)
      .toContain('[Open the sign-in page](https://claude.ai/oauth/authorize?test=1)')
  })

  test('shows the headless login URL after choosing the copy-code method', async () => {
    loginMode = 'headless'
    const commandReply = vi.fn(async () => {})
    await handleOmoLoginCommand({
      deferReply: async () => {},
      editReply: commandReply,
    } as unknown as ChatInputCommandInteraction)
    const providerId = commandReply.mock.calls.at(-1)?.[0].components[0].toJSON().components[0]?.custom_id
    const selectReply = vi.fn(async () => {})
    await handleOmoLoginSelect({
      customId: providerId,
      values: ['anthropic-subscription'],
      deferUpdate: async () => {},
      editReply: selectReply,
    } as unknown as StringSelectMenuInteraction)
    const methodId = selectReply.mock.calls.at(-1)?.[0].components[0].toJSON().components[0]?.custom_id
    await handleOmoLoginSelect({
      customId: methodId,
      values: ['Copy code login (headless)'],
      deferUpdate: async () => {},
      editReply: selectReply,
    } as unknown as StringSelectMenuInteraction)

    expect(selectReply.mock.calls.at(-1)?.[0].content)
      .toContain('[Open the sign-in page](https://claude.ai/oauth/authorize?headless=1)')
  })

  test('shows the verification URL and code for a device login provider', async () => {
    loginMode = 'device'
    const commandReply = vi.fn(async () => {})
    await handleOmoLoginCommand({
      deferReply: async () => {},
      editReply: commandReply,
    } as unknown as ChatInputCommandInteraction)
    const providerId = commandReply.mock.calls.at(-1)?.[0].components[0].toJSON().components[0]?.custom_id
    const selectReply = vi.fn(async () => {})
    await handleOmoLoginSelect({
      customId: providerId,
      values: ['github-copilot'],
      deferUpdate: async () => {},
      editReply: selectReply,
    } as unknown as StringSelectMenuInteraction)

    const content = selectReply.mock.calls.at(-1)?.[0].content
    expect(content).toContain('[Open the sign-in page](https://example.com/device)')
    expect(content).toContain('Enter device code: `TEST-CODE`')
  })

  test('imports an API key from a local file without sending the key through Discord', async () => {
    const commandReply = vi.fn(async () => {})
    await handleOmoLoginCommand({
      deferReply: async () => {},
      editReply: commandReply,
    } as unknown as ChatInputCommandInteraction)
    const menu = commandReply.mock.calls.at(-1)?.[0].components[1].toJSON()
    const customId = menu?.components[0]?.custom_id
    expect(customId).toBeDefined()

    const selectReply = vi.fn(async () => {})
    await handleOmoLoginSelect({
      customId,
      values: ['anthropic'],
      deferUpdate: async () => {},
      editReply: selectReply,
    } as unknown as StringSelectMenuInteraction)
    const button = selectReply.mock.calls.at(-1)?.[0].components[0].toJSON()
    const buttonId = button?.components[0]?.custom_id
    expect(buttonId).toBeDefined()

    const showModal = vi.fn(async () => {})
    await handleOmoLoginButton({
      customId: buttonId,
      showModal,
    } as unknown as ButtonInteraction)
    const modalId = showModal.mock.calls[0]?.[0].toJSON().custom_id

    const finalReply = vi.fn(async () => {})
    await handleOmoLoginModalSubmit({
      customId: modalId,
      deferUpdate: async () => {},
      editReply: finalReply,
      fields: { getTextInputValue: (id: string) => id === 'region' ? '' : 'anthropic-key' },
    } as unknown as ModalSubmitInteraction)

    expect(finalReply.mock.calls.at(-1)?.[0].content).toContain('API key connected')
  })
})
