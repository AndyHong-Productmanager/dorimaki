// /login for the omo engine: OAuth through `login_start` and API keys
// imported from owner-only local files, rendered as an ephemeral message.
//
// CustomId patterns (hash keys the login state):
//   omo_login_provider:<hash>  provider select
//   omo_login_api_provider:<hash>  API key provider select
//   omo_login_api_import:<hash>    local file modal button
//   omo_login_api_file:<hash>      local file modal submission
//   omo_login_select:<hash>    a select dialog omo raised mid-login
//   omo_login_input:<hash>     button that opens the code/URL modal
//   omo_login_cancel:<hash>    cancel button
//   omo_login_modal:<hash>     code/URL modal submission

import {
  ActionRowBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js'
import crypto from 'node:crypto'

import { createLogger, LogPrefix } from '../logger.js'
import { listOmoApiKeyProviders } from '../omo/api-login.js'
import { listOmoOAuthProviders, startOmoLogin, type OmoLogin } from '../omo/login.js'
import { clearModelListCache } from '../session-handler/model-utils.js'
import { buildOmoApiProviderMenu, importOmoApiKeyFile, showOmoApiKeyFileModal } from './omo-api-login-ui.js'
import { renderOmoLoginComponents, renderOmoLoginContent } from './omo-login-view.js'

const logger = createLogger(LogPrefix.LOGIN)

const LOGIN_TTL_MS = 15 * 60 * 1000
const PROGRESS_RENDER_INTERVAL_MS = 1500

type EditableInteraction =
  | ChatInputCommandInteraction
  | StringSelectMenuInteraction
  | ButtonInteraction
  | ModalSubmitInteraction

type LoginState = {
  hash: string
  interaction: EditableInteraction
  providers: Map<string, string>
  providerId?: string
  apiKeyProviderId?: string
  login?: OmoLogin
  url?: string
  deviceCode?: string
  progress: string[]
  pendingSelect?: { requestId: string; title: string; options: string[] }
  pendingInput?: { requestId: string; title: string; placeholder: string | undefined }
  result?: { success: boolean; error: string | undefined }
  lastRender: number
  renderTimer?: NodeJS.Timeout
}

const logins = new Map<string, LoginState>()

function createState(interaction: EditableInteraction): LoginState {
  const hash = crypto.randomBytes(8).toString('hex')
  const state: LoginState = { hash, interaction, providers: new Map(), progress: [], lastRender: 0 }
  logins.set(hash, state)
  setTimeout(() => {
    const current = logins.get(hash)
    if (current && !current.result) void current.login?.cancel().catch(() => undefined)
    logins.delete(hash)
  }, LOGIN_TTL_MS).unref()
  return state
}

function stateFromCustomId(customId: string): LoginState | undefined {
  return logins.get(customId.slice(customId.indexOf(':') + 1))
}

async function render(state: LoginState): Promise<void> {
  if (state.renderTimer) {
    clearTimeout(state.renderTimer)
    state.renderTimer = undefined
  }
  state.lastRender = Date.now()
  await state.interaction.editReply({ content: renderOmoLoginContent(state), components: renderOmoLoginComponents(state) })
    .catch((e) => logger.warn('[OMO LOGIN] failed to update login message:', e))
}

function scheduleProgressRender(state: LoginState): void {
  if (state.renderTimer) return
  const wait = Math.max(0, PROGRESS_RENDER_INTERVAL_MS - (Date.now() - state.lastRender))
  state.renderTimer = setTimeout(() => void render(state), wait)
}

export async function handleOmoLoginCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  const [providers, apiProviders] = await Promise.all([
    listOmoOAuthProviders().catch((e: Error) => e),
    listOmoApiKeyProviders().catch((e: Error) => e),
  ])
  if (providers instanceof Error) {
    await interaction.editReply({ content: `Failed to load omo providers: ${providers.message}` })
    return
  }
  if (apiProviders instanceof Error) {
    await interaction.editReply({ content: `Failed to load omo providers: ${apiProviders.message}` })
    return
  }
  if (providers.length === 0 && apiProviders.length === 0) {
    await interaction.editReply({ content: 'omo reports no providers available for sign-in.' })
    return
  }
  const state = createState(interaction)
  for (const provider of [...providers, ...apiProviders]) state.providers.set(provider.id, provider.name)

  const menu = providers.length ? new StringSelectMenuBuilder()
    .setCustomId(`omo_login_provider:${state.hash}`)
    .setPlaceholder('Select a provider to sign in')
    .addOptions(providers.slice(0, 25).map((provider) => ({
      label: `${provider.name}${provider.configured ? ' ✓' : ''}`.slice(0, 100),
      value: provider.id,
      description: provider.configured ? 'Signed in - select to add or refresh an account' : 'Not signed in',
    }))) : undefined
  const apiMenu = apiProviders.length ? buildOmoApiProviderMenu(state.hash, apiProviders) : undefined
  await interaction.editReply({
    content: [
      '**omo login**',
      'Choose a browser or headless OAuth provider, or import an API key from a private file on the bot machine.',
    ].join('\n'),
    components: [
      ...(menu ? [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)] : []),
      ...(apiMenu ? [apiMenu] : []),
    ],
  })
}

export async function handleOmoLoginSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  const state = stateFromCustomId(interaction.customId)
  await interaction.deferUpdate()
  if (!state) {
    await interaction.editReply({ content: 'This login expired. Run /login again.', components: [] })
    return
  }
  state.interaction = interaction
  const value = interaction.values[0]
  if (!value) return

  if (interaction.customId.startsWith('omo_login_api_provider:')) {
    state.providerId = value
    state.apiKeyProviderId = value
    await render(state)
    return
  }

  if (interaction.customId.startsWith('omo_login_provider:')) {
    if (state.login) return
    state.providerId = value
    await render(state)
    try {
      state.login = await startOmoLogin({
        provider: value,
        onEvent: (event) => {
          switch (event.type) {
            case 'url':
              state.url = event.url
              void render(state)
              return
            case 'device':
              state.url = event.url
              state.deviceCode = event.code
              void render(state)
              return
            case 'progress':
              if (event.text.trim()) state.progress.push(event.text.trim())
              scheduleProgressRender(state)
              return
            case 'select':
              state.pendingSelect = event
              void render(state)
              return
            case 'input':
              state.pendingInput = event
              void render(state)
              return
            case 'end':
              state.result = { success: event.success, error: event.error }
              state.pendingSelect = undefined
              state.pendingInput = undefined
              clearModelListCache()
              void render(state)
              return
          }
        },
      })
    } catch (e) {
      state.result = { success: false, error: e instanceof Error ? e.message : String(e) }
      await render(state)
    }
    return
  }

  const pending = state.pendingSelect
  if (!pending || !state.login) return
  state.pendingSelect = undefined
  await render(state)
  await state.login.answer(pending.requestId, value)
    .catch((e) => logger.warn('[OMO LOGIN] failed to answer select:', e))
}

export async function handleOmoLoginButton(interaction: ButtonInteraction): Promise<void> {
  const state = stateFromCustomId(interaction.customId)
  if (!state) {
    await interaction.reply({ content: 'This login expired. Run /login again.', flags: MessageFlags.Ephemeral })
    return
  }

  if (interaction.customId.startsWith('omo_login_api_import:')) {
    if (!state.apiKeyProviderId) {
      await interaction.deferUpdate()
      return
    }
    await showOmoApiKeyFileModal(interaction, state.hash)
    return
  }

  if (interaction.customId.startsWith('omo_login_input:')) {
    const pending = state.pendingInput
    if (!pending) {
      await interaction.deferUpdate()
      return
    }
    const input = new TextInputBuilder()
      .setCustomId('value')
      .setLabel(state.url || pending.placeholder?.startsWith('https://') ? 'Code or redirect URL' : 'Response')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true)
    if (pending.placeholder) input.setPlaceholder(pending.placeholder.slice(0, 100))
    const modal = new ModalBuilder()
      .setCustomId(`omo_login_modal:${state.hash}`)
      .setTitle('omo login')
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input))
    await interaction.showModal(modal)
    return
  }

  await interaction.deferUpdate()
  state.interaction = interaction
  if (!state.login) {
    state.result = { success: false, error: 'Login cancelled' }
    await render(state)
    return
  }
  await state.login.cancel().catch((e) => logger.warn('[OMO LOGIN] cancel failed:', e))
}

export async function handleOmoLoginModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
  const state = stateFromCustomId(interaction.customId)
  if (!state) {
    await interaction.reply({ content: 'This login expired. Run /login again.', flags: MessageFlags.Ephemeral })
    return
  }
  await interaction.deferUpdate()
  state.interaction = interaction
  if (interaction.customId.startsWith('omo_login_api_file:')) {
    if (!state.apiKeyProviderId) return
    state.result = await importOmoApiKeyFile(interaction, state.apiKeyProviderId)
    await render(state)
    return
  }
  const pending = state.pendingInput
  const value = interaction.fields.getTextInputValue('value').trim()
  if (!pending || !state.login || !value) return
  state.pendingInput = undefined
  state.progress.push('Response sent, continuing sign-in...')
  await render(state)
  await state.login.answer(pending.requestId, value)
    .catch((e) => logger.warn('[OMO LOGIN] failed to submit code:', e))
}
