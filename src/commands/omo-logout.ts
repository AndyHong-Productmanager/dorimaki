import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, StringSelectMenuBuilder,
  type ButtonInteraction, type ChatInputCommandInteraction, type StringSelectMenuInteraction,
} from 'discord.js'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import { clearOmoCatalog } from '../omo/catalog.js'
import { listOmoOAuthProviders } from '../omo/login.js'
import { callControl } from '../omo/sessions.js'
import { clearModelListCache } from '../session-handler/model-utils.js'

type Account = { provider: string; slotId: string; expectedLoginId?: string }
type Step = { user: string } & ({ choices: Account[] } | { selected: Account })
const pending = new Map<string, Step>()

function remember(step: Step): string {
  const id = randomUUID()
  pending.set(id, step)
  setTimeout(() => pending.delete(id), 120_000).unref()
  return id
}

async function savedAccounts(): Promise<Account[]> {
  const providers = await listOmoOAuthProviders()
  const groups = await Promise.all(providers.filter(p => p.configured).map(async p => {
    const { data } = await callControl(os.homedir(), 'get_provider_accounts', { provider: p.id })
    const rows: Record<string, unknown>[] = data.accounts
    return rows.flatMap(row => {
      if (row.source !== 'login' || row.signedOut || typeof row.name !== 'string' || !row.name) return []
      return [{ provider: p.id, slotId: row.name, ...(p.loginId ? { expectedLoginId: p.loginId } : {}) }]
    })
  }))
  return groups.flat()
}

export async function handleOmoLogoutCommand(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  const choices = await savedAccounts().catch(() => null)
  if (!choices?.length) {
    await interaction.editReply({ content: choices ? 'No saved OmO OAuth accounts.' : 'Could not load OmO accounts.' })
    return
  }
  const id = remember({ user: interaction.user.id, choices })
  const menu = new StringSelectMenuBuilder().setCustomId(`omo_logout:${id}:select`)
    .setPlaceholder('Select an account to sign out')
    .addOptions(choices.slice(0, 25).map(({ provider, slotId }, index) => ({
      label: `${provider} / ${slotId}`.slice(0, 100), value: String(index),
    })))
  await interaction.editReply({
    content: 'Select one shared OmO account. You will be asked to confirm.',
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
  })
}

export async function handleOmoLogoutComponent(interaction: ButtonInteraction | StringSelectMenuInteraction) {
  const [, id, action] = interaction.customId.split(':')
  const step = pending.get(id)
  if (!step || step.user !== interaction.user.id) {
    await interaction.reply({ content: 'Run /logout again.', flags: MessageFlags.Ephemeral })
    return
  }
  pending.delete(id)
  await interaction.deferUpdate()
  if ('choices' in step && interaction.isStringSelectMenu() && action === 'select') {
    const selected = step.choices[Number(interaction.values[0])]
    if (!selected) return
    const key = remember({ user: step.user, selected })
    await interaction.editReply({
      content: `Sign out \`${selected.provider} / ${selected.slotId}\` for everyone using this OmO account?`,
      allowedMentions: { parse: [] },
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`omo_logout:${key}:confirm`).setLabel('Sign out').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`omo_logout:${key}:cancel`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      )],
    })
    return
  }
  let content = 'Sign-out cancelled.'
  if ('selected' in step && interaction.isButton() && action === 'confirm') {
    try {
      const { provider, slotId } = step.selected
      // Claude CLI slots have no OAuth token for OmO's generic logout validator.
      // account_remove signs out the CLI and drops only the named slot.
      const { data } = provider === 'anthropic-subscription'
        ? await callControl(os.homedir(), 'account_remove', { provider, name: slotId })
        : await callControl(os.homedir(), 'logout', { ...step.selected })
      clearOmoCatalog()
      clearModelListCache()
      content = data?.notice || data?.notices?.length || data?.status === 'failed'
        ? 'OmO reported a sign-out warning. Check the account in OmO before using /login.'
        : 'Signed out. Use /login to sign in again.'
    } catch {
      content = 'Could not confirm sign-out. Check the account with /logout.'
    }
  }
  await interaction.editReply({ content, components: [] })
}
