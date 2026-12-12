import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
} from 'discord.js'
import { getOmoApiKeyDirectory } from '../omo/api-login.js'

export type OmoLoginViewState = {
  hash: string
  providers: Map<string, string>
  providerId?: string
  apiKeyProviderId?: string
  url?: string
  deviceCode?: string
  progress: string[]
  pendingSelect?: { requestId: string; title: string; options: string[] }
  pendingInput?: { requestId: string; title: string; placeholder: string | undefined }
  result?: { success: boolean; error: string | undefined }
}

export function renderOmoLoginContent(state: OmoLoginViewState): string {
  const name = state.providerId ? state.providers.get(state.providerId) ?? state.providerId : ''
  const lines = [`**omo login: ${name}**`]
  if (state.result) {
    lines.push(state.result.success
      ? state.apiKeyProviderId
        ? `API key connected to ${name}. Its models now show up in /model.`
        : `✅ Signed in to ${name}. Its models now show up in /model.`
      : `✗ Login failed: ${state.result.error ?? 'unknown error'}`)
    return lines.join('\n')
  }
  if (state.apiKeyProviderId) {
    lines.push(`Put your key in a file on the bot machine under \`${getOmoApiKeyDirectory()}\` (directory mode 0700, file mode 0600). Press **Import local key file** and enter only its filename. Never paste the key in Discord.`)
    return lines.join('\n')
  }
  const url = state.url ?? (state.pendingInput?.placeholder?.startsWith('https://')
    ? state.pendingInput.placeholder : undefined)
  if (url) lines.push(`1. [Open the sign-in page](${url}) and finish signing in.`)
  if (state.deviceCode) lines.push(`Enter device code: \`${state.deviceCode}\``)
  if (state.pendingInput) {
    lines.push(state.pendingInput.title)
    if (url) {
      lines.push('If the browser ends on a localhost page that does not load, copy the whole address from the address bar and press **Paste code / URL**.')
    }
  }
  if (state.pendingSelect) lines.push(state.pendingSelect.title)
  for (const text of state.progress.slice(-3)) lines.push(`> ${text.slice(0, 300)}`)
  if (!url && !state.pendingInput && !state.pendingSelect && state.progress.length === 0) lines.push('Starting login...')
  return lines.join('\n').slice(0, 2000)
}

export function renderOmoLoginComponents(state: OmoLoginViewState) {
  if (state.result) return []
  const rows: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> = []
  if (state.pendingSelect) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(`omo_login_select:${state.hash}`)
      .setPlaceholder('Choose an option')
      .addOptions(state.pendingSelect.options.slice(0, 25).map((option) => ({
        label: option.slice(0, 100),
        value: option.slice(0, 100),
      })))
    rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu))
  }
  const buttons: ButtonBuilder[] = []
  if (state.apiKeyProviderId) {
    buttons.push(new ButtonBuilder()
      .setCustomId(`omo_login_api_import:${state.hash}`)
      .setLabel('Import local key file')
      .setStyle(ButtonStyle.Primary))
  }
  if (state.pendingInput) {
    buttons.push(new ButtonBuilder()
      .setCustomId(`omo_login_input:${state.hash}`)
      .setLabel(state.url || state.pendingInput.placeholder?.startsWith('https://') ? 'Paste code / URL' : 'Enter response')
      .setStyle(ButtonStyle.Primary))
  }
  buttons.push(new ButtonBuilder()
    .setCustomId(`omo_login_cancel:${state.hash}`)
    .setLabel('Cancel')
    .setStyle(ButtonStyle.Secondary))
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons))
  return rows
}
