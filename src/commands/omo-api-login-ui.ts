import {
  ActionRowBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ModalSubmitInteraction,
} from 'discord.js'

import { loginOmoApiKeyFromFile } from '../omo/api-login.js'
import type { OmoAuthProvider } from '../omo/login.js'
import { clearModelListCache } from '../session-handler/model-utils.js'

export function buildOmoApiProviderMenu(hash: string, providers: readonly OmoAuthProvider[]) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`omo_login_api_provider:${hash}`)
    .setPlaceholder('Select an API key provider')
    .addOptions(providers.slice(0, 25).map((provider) => ({
      label: `${provider.name}${provider.configured ? ' ✓' : ''}`.slice(0, 100),
      value: provider.id,
      description: 'Import a local key file on the bot machine',
    })))
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)
}

export async function showOmoApiKeyFileModal(interaction: ButtonInteraction, hash: string): Promise<void> {
  const input = new TextInputBuilder()
    .setCustomId('value')
    .setLabel('Local API key filename (not the key)')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
  const region = new TextInputBuilder()
    .setCustomId('region')
    .setLabel('Region (optional, if provider requires it)')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
  await interaction.showModal(new ModalBuilder()
    .setCustomId(`omo_login_api_file:${hash}`)
    .setTitle('Import local API key')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(input),
      new ActionRowBuilder<TextInputBuilder>().addComponents(region),
    ))
}

export async function importOmoApiKeyFile(
  interaction: ModalSubmitInteraction,
  provider: string,
): Promise<{ success: boolean; error: string | undefined }> {
  try {
    await loginOmoApiKeyFromFile(
      provider,
      interaction.fields.getTextInputValue('value').trim(),
      interaction.fields.getTextInputValue('region').trim() || undefined,
    )
    clearModelListCache()
    return { success: true, error: undefined }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}
