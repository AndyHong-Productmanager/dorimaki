// /model command - Set the preferred model for this channel or session.
import { ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ActionRowBuilder, ChannelType, MessageFlags, } from 'discord.js';
import crypto from 'node:crypto';
import { setChannelModel, setSessionModel, setSessionAgent, getChannelModel, getSessionModel, getSessionAgent, getChannelAgent, getThreadSession, getGlobalModel, setGlobalModel, getVariantCascade, } from '../database.js';
import { initializeOpencodeForDirectory } from '../opencode.js';
import { resolveTextChannel, getDorimakiMetadata } from '../discord-utils.js';
import { getDefaultModel, resolveDisplayedModelId, } from '../session-handler/model-utils.js';
import { getRuntime } from '../session-handler/thread-session-runtime.js';
import { resolveAgentPreference } from '../session-handler/agent-utils.js';
import { getThinkingValuesForModel } from '../thinking-utils.js';
import { buildHtmlActionCustomId, cancelHtmlActionsForOwner, registerHtmlAction, } from '../html-actions.js';
import { createLogger, LogPrefix } from '../logger.js';
import { OpenCodeSdkError } from '../errors.js';
import { buildPaginatedOptions, parsePaginationValue } from './paginated-select.js';
import { isOmoEngine } from '../omo/client.js';
import { FAVORITES_PROVIDER_VALUE, getAvailableOmoFavorites, parseFavorite, } from '../omo/favorites.js';
const modelLogger = createLogger(LogPrefix.MODEL);
function buildSafeSelectOption({ label, value, description, }) {
    const trimmedLabel = label?.trim();
    const trimmedValue = value?.trim();
    const safeLabel = (trimmedLabel || trimmedValue || 'Unknown').slice(0, 100);
    const safeValue = trimmedValue || trimmedLabel || '';
    if (!safeLabel || !safeValue) {
        return undefined;
    }
    return {
        label: safeLabel,
        value: safeValue,
        description: description?.slice(0, 100),
    };
}
// Store context by hash to avoid customId length limits (Discord max: 100 chars).
// Entries are TTL'd to prevent unbounded growth when users open /model and never
// interact with the select menu.
const MODEL_CONTEXT_TTL_MS = 10 * 60 * 1000;
const pendingModelContexts = new Map();
function setModelContext(contextHash, context) {
    pendingModelContexts.set(contextHash, context);
    setTimeout(() => {
        pendingModelContexts.delete(contextHash);
    }, MODEL_CONTEXT_TTL_MS).unref();
}
/** Prepend omo's favorite models as a pseudo-provider in the provider picker. */
function withOmoFavoritesOption({ options, providers, }) {
    if (!isOmoEngine())
        return options;
    const favorites = getAvailableOmoFavorites(providers);
    if (favorites.length === 0)
        return options;
    return [
        {
            label: '⭐ Favorites (omo)',
            value: FAVORITES_PROVIDER_VALUE,
            description: `${favorites.length} favorite model${favorites.length !== 1 ? 's' : ''} from omo settings`,
        },
        ...options,
    ];
}
export function formatModelSource({ type, agentName, }) {
    switch (type) {
        case 'session':
            return 'session override';
        case 'agent':
            return `agent "${agentName}"`;
        case 'channel':
            return 'channel override';
        case 'global':
            return 'global default';
        case 'opencode-config':
        case 'opencode-recent':
        case 'opencode-provider-default':
            return 'opencode default';
        default:
            return 'none';
    }
}
function parseModelId(modelString) {
    const [providerID, ...modelParts] = modelString.split('/');
    const modelID = modelParts.join('/');
    if (providerID && modelID) {
        return { providerID, modelID };
    }
    return undefined;
}
export async function ensureSessionPreferencesSnapshot({ sessionId, channelId, appId, getClient, directory, agentOverride, modelOverride, force, }) {
    const [sessionAgentPreference, sessionModelPreference] = await Promise.all([
        getSessionAgent(sessionId),
        getSessionModel(sessionId),
    ]);
    const shouldBootstrapSessionPreferences = force || (!sessionAgentPreference && !sessionModelPreference);
    if (!shouldBootstrapSessionPreferences) {
        return;
    }
    const bootstrappedAgent = agentOverride ||
        sessionAgentPreference ||
        (channelId ? await getChannelAgent(channelId) : undefined);
    if (!sessionAgentPreference && bootstrappedAgent) {
        await setSessionAgent(sessionId, bootstrappedAgent);
        modelLogger.log(`[MODEL] Snapshotted session agent ${bootstrappedAgent} for session ${sessionId}`);
    }
    if (sessionModelPreference) {
        return;
    }
    if (modelOverride) {
        const parsedModelOverride = parseModelId(modelOverride);
        if (parsedModelOverride) {
            const bootstrappedVariant = await getVariantCascade({
                sessionId,
                channelId,
                appId,
            });
            await setSessionModel({
                sessionId,
                modelId: modelOverride,
                variant: bootstrappedVariant ?? null,
            });
            modelLogger.log(`[MODEL] Snapshotted explicit session model ${modelOverride} for session ${sessionId}`);
            return;
        }
        modelLogger.warn(`[MODEL] Ignoring invalid explicit model override "${modelOverride}" for session ${sessionId}`);
    }
    const bootstrappedModel = await getCurrentModelInfo({
        sessionId,
        channelId,
        appId,
        agentPreference: bootstrappedAgent,
        getClient,
        directory,
    });
    if (bootstrappedModel.type === 'none') {
        return;
    }
    const bootstrappedVariant = await getVariantCascade({
        sessionId,
        channelId,
        appId,
    });
    await setSessionModel({
        sessionId,
        modelId: bootstrappedModel.model,
        variant: bootstrappedVariant ?? null,
    });
    modelLogger.log(`[MODEL] Snapshotted session model ${bootstrappedModel.model} for session ${sessionId}`);
}
const LAST_USER_AGENT_PAGE_SIZE = 50;
const LAST_USER_AGENT_MAX_PAGES = 10;
/**
 * Agent of the newest user message in a session, paging back from the end.
 * Long agentic turns hold many assistant messages after one user message.
 */
async function getLastUserMessageAgent({ getClient, sessionId, directory, before, page = 0, }) {
    if (page >= LAST_USER_AGENT_MAX_PAGES)
        return undefined;
    const response = await (async () => {
        return getClient().session.messages({
            sessionID: sessionId,
            directory,
            limit: LAST_USER_AGENT_PAGE_SIZE,
            before,
        });
    })().catch((cause) => new OpenCodeSdkError({ operation: 'session.messages', cause }));
    if (response instanceof Error)
        return response;
    if (response.error || !response.data) {
        return new OpenCodeSdkError({ operation: 'session.messages', cause: response.error });
    }
    const newestUser = response.data
        .map((message) => message.info)
        .filter((info) => info.role === 'user')
        .sort((a, b) => b.time.created - a.time.created)[0];
    if (newestUser?.role === 'user')
        return newestUser.agent;
    const cursor = response.response.headers.get('X-Next-Cursor');
    if (!cursor)
        return undefined;
    return getLastUserMessageAgent({ getClient, sessionId, directory, before: cursor, page: page + 1 });
}
/**
 * Copy the agent, model and variant onto a forked session. The fork must run
 * the same agent and model as the source: a different agent changes tools and
 * prompts, which busts the prompt cache. The agent comes from the fork's own
 * history (the fork point, also right for /fork at an earlier message), with
 * the source DB preference as fallback.
 */
export async function copySessionPreferences({ sourceSessionId, targetSessionId, channelId, appId, getClient, directory, }) {
    const [historyAgent, preferredAgent, modelInfo, variant] = await Promise.all([
        getClient instanceof Error
            ? undefined
            : getLastUserMessageAgent({ getClient, sessionId: targetSessionId, directory }),
        resolveAgentPreference({ sessionId: sourceSessionId, channelId }),
        getCurrentModelInfo({
            sessionId: sourceSessionId,
            channelId,
            appId,
            getClient,
            directory,
        }),
        getVariantCascade({
            sessionId: sourceSessionId,
            channelId,
            appId,
        }),
    ]);
    if (historyAgent instanceof Error) {
        modelLogger.warn(`[MODEL] Could not read fork history agent for ${targetSessionId}, using DB preference: ${historyAgent.message}`);
    }
    const agent = (historyAgent instanceof Error ? undefined : historyAgent) || preferredAgent;
    if (agent) {
        await setSessionAgent(targetSessionId, agent);
    }
    if (modelInfo.type === 'none')
        return;
    await setSessionModel({
        sessionId: targetSessionId,
        modelId: modelInfo.model,
        variant: variant ?? null,
    });
    modelLogger.log(`[MODEL] Copied session agent ${agent ?? 'default'} and model ${modelInfo.model} from ${sourceSessionId} to ${targetSessionId}`);
}
/**
 * Get the current model info for a channel/session, including where it comes from.
 * Priority: session > agent > channel > global > opencode default
 */
export async function getCurrentModelInfo({ sessionId, channelId, appId, agentPreference, getClient, directory, }) {
    if (getClient instanceof Error) {
        return { type: 'none' };
    }
    // 1. Check session model preference
    if (sessionId) {
        const sessionPref = await getSessionModel(sessionId);
        if (sessionPref) {
            const parsed = parseModelId(sessionPref.modelId);
            if (parsed) {
                return { type: 'session', model: sessionPref.modelId, ...parsed };
            }
        }
    }
    // 2. Check agent's configured model
    const effectiveAgent = agentPreference ??
        (sessionId
            ? (await getSessionAgent(sessionId)) ||
                (channelId ? await getChannelAgent(channelId) : undefined)
            : channelId
                ? await getChannelAgent(channelId)
                : undefined);
    if (effectiveAgent) {
        const agentsResponse = await getClient().app.agents({ directory });
        if (agentsResponse.data) {
            const agent = agentsResponse.data.find((a) => a.name === effectiveAgent);
            if (agent?.model) {
                const model = `${agent.model.providerID}/${agent.model.modelID}`;
                return {
                    type: 'agent',
                    model,
                    providerID: agent.model.providerID,
                    modelID: agent.model.modelID,
                    agentName: effectiveAgent,
                };
            }
        }
    }
    // 3. Check channel model preference
    if (channelId) {
        const channelPref = await getChannelModel(channelId);
        if (channelPref) {
            const parsed = parseModelId(channelPref.modelId);
            if (parsed) {
                return { type: 'channel', model: channelPref.modelId, ...parsed };
            }
        }
    }
    // 4. Check global model preference
    if (appId) {
        const globalPref = await getGlobalModel(appId);
        if (globalPref) {
            const parsed = parseModelId(globalPref.modelId);
            if (parsed) {
                return { type: 'global', model: globalPref.modelId, ...parsed };
            }
        }
    }
    // 5. Get opencode default (config > recent > provider default)
    const defaultModel = await getDefaultModel({ getClient, directory });
    if (defaultModel) {
        const model = `${defaultModel.providerID}/${defaultModel.modelID}`;
        return {
            type: defaultModel.source,
            model,
            providerID: defaultModel.providerID,
            modelID: defaultModel.modelID,
        };
    }
    return { type: 'none' };
}
/**
 * Handle the /model slash command.
 * Shows a select menu with available providers.
 */
export async function handleModelCommand({ interaction, appId, shortcut, }) {
    modelLogger.log('[MODEL] handleModelCommand called');
    // Defer reply immediately to avoid 3-second timeout
    await interaction.deferReply();
    modelLogger.log('[MODEL] Deferred reply');
    const channel = interaction.channel;
    if (!channel) {
        await interaction.editReply({
            content: 'This command can only be used in a channel',
        });
        return;
    }
    // Determine if we're in a thread or text channel
    const thread = channel.isThread() ? channel : undefined;
    let projectDirectory;
    let targetChannelId;
    let sessionId;
    if (thread) {
        // Parallelize: resolve metadata and session ID at the same time
        const [textChannel, threadSessionId] = await Promise.all([
            resolveTextChannel(thread),
            getThreadSession(thread.id),
        ]);
        const metadata = await getDorimakiMetadata(textChannel);
        projectDirectory = metadata.projectDirectory;
        targetChannelId = textChannel?.id || channel.id;
        sessionId = threadSessionId;
    }
    else if (channel.type === ChannelType.GuildText) {
        const metadata = await getDorimakiMetadata(channel);
        projectDirectory = metadata.projectDirectory;
        targetChannelId = channel.id;
    }
    else {
        await interaction.editReply({
            content: 'This command can only be used in text channels or threads',
        });
        return;
    }
    if (!projectDirectory) {
        await interaction.editReply({
            content: 'This channel is not configured with a project directory',
        });
        return;
    }
    try {
        const getClient = await initializeOpencodeForDirectory(projectDirectory);
        if (getClient instanceof Error) {
            await interaction.editReply({ content: getClient.message });
            return;
        }
        const effectiveAppId = appId;
        if (shortcut) {
            if (!thread || !sessionId) {
                await interaction.editReply({ content: '세션이 연결된 스레드에서만 모델을 변경할 수 있습니다.' });
                return;
            }
            const { providerId, modelId, variant, label } = shortcut;
            const { data } = await getClient().provider.list({ directory: projectDirectory });
            if (!isOmoEngine() ||
                !data?.connected.includes(providerId) ||
                !getThinkingValuesForModel({ providers: data.all, providerId, modelId }).includes(variant)) {
                await interaction.editReply({ content: `${label}을 사용할 수 없습니다. /model 목록과 로그인 상태를 확인하세요.` });
                return;
            }
            await setSessionModel({ sessionId, modelId: `${providerId}/${modelId}`, variant });
            await interaction.editReply({ content: `현재 스레드: **${label}** · 다음 요청부터 적용됩니다.` });
            return;
        }
        if (thread && sessionId) {
            await ensureSessionPreferencesSnapshot({
                sessionId,
                channelId: targetChannelId,
                appId: effectiveAppId,
                getClient,
                directory: projectDirectory,
            });
        }
        // Parallelize: fetch providers, current model info, variant cascade, and overrides.
        // getCurrentModelInfo does DB lookups first (fast) and only hits provider.list as fallback.
        const [providersResponse, currentModelInfo, cascadeVariant, sessionPref, channelPref,] = await Promise.all([
            getClient().provider.list({ directory: projectDirectory }),
            getCurrentModelInfo({
                sessionId,
                channelId: targetChannelId,
                appId: effectiveAppId,
                getClient,
                directory: projectDirectory,
            }),
            getVariantCascade({
                sessionId,
                channelId: targetChannelId,
                appId: effectiveAppId,
            }),
            sessionId ? getSessionModel(sessionId) : Promise.resolve(undefined),
            getChannelModel(targetChannelId),
        ]);
        if (!providersResponse.data) {
            await interaction.editReply({
                content: 'Failed to fetch providers',
            });
            return;
        }
        const { all: allProviders, connected } = providersResponse.data;
        // Filter to only connected providers (have credentials)
        const availableProviders = allProviders.filter((p) => {
            return connected.includes(p.id);
        });
        if (availableProviders.length === 0) {
            await interaction.editReply({
                content: 'No providers with credentials found. Use `/login` to connect a provider and add credentials.',
            });
            return;
        }
        const currentModelText = await (async () => {
            if (currentModelInfo.type === 'none') {
                return '**Current:** none';
            }
            const displayed = (await resolveDisplayedModelId({
                providers: allProviders,
                providerID: currentModelInfo.providerID,
                modelID: currentModelInfo.modelID,
                sessionID: sessionId,
            })) ?? currentModelInfo.model;
            switch (currentModelInfo.type) {
                case 'session':
                    return `**Current (this thread):** \`${displayed}\``;
                case 'agent':
                    return `**Current (agent "${currentModelInfo.agentName}"):** \`${displayed}\``;
                case 'channel':
                    return `**Current (channel override):** \`${displayed}\``;
                case 'global':
                    return `**Current (global default):** \`${displayed}\``;
                case 'opencode-config':
                case 'opencode-recent':
                case 'opencode-provider-default':
                    return `**Current (opencode default):** \`${displayed}\``;
            }
        })();
        const variantText = (() => {
            if (currentModelInfo.type === 'none' || !cascadeVariant) {
                return '';
            }
            return `\n**Variant:** \`${cascadeVariant}\``;
        })();
        // Store context with a short hash key to avoid customId length limits.
        const providerSelectHeader = `**Set Model Preference**\n${currentModelText}${variantText}\nSelect a provider:`;
        const context = {
            dir: projectDirectory,
            channelId: targetChannelId,
            sessionId: sessionId,
            isThread: Boolean(thread),
            thread,
            appId,
            providerSelectHeader,
        };
        const contextHash = crypto.randomBytes(8).toString('hex');
        setModelContext(contextHash, context);
        const allProviderOptions = [...availableProviders]
            .sort((a, b) => (a.name || a.id || '').localeCompare(b.name || b.id || ''))
            .map((provider) => {
            const modelCount = Object.keys(provider.models || {}).length;
            return buildSafeSelectOption({
                label: provider.name,
                value: provider.id,
                description: `${modelCount} model${modelCount !== 1 ? 's' : ''} available`,
            });
        })
            .filter((option) => !!option);
        const { options } = buildPaginatedOptions({
            allOptions: withOmoFavoritesOption({ options: allProviderOptions, providers: availableProviders }),
            page: 0,
        });
        const selectMenu = new StringSelectMenuBuilder()
            .setCustomId(`model_provider:${contextHash}`)
            .setPlaceholder('Select a provider')
            .addOptions(options);
        const actionRow = new ActionRowBuilder().addComponents(selectMenu);
        const shortcutButtons = [];
        const ownerKey = `model-actions:${interaction.user.id}:${interaction.channelId}`;
        cancelHtmlActionsForOwner(ownerKey);
        const hasThinkingVariants = currentModelInfo.type !== 'none'
            && getThinkingValuesForModel({
                providers: allProviders,
                providerId: currentModelInfo.providerID,
                modelId: currentModelInfo.modelID,
            }).length > 0;
        if (hasThinkingVariants) {
            const variantActionId = registerHtmlAction({
                ownerKey,
                threadId: sessionId ?? targetChannelId,
                run: async ({ interaction: buttonInteraction }) => {
                    const buttonChannel = buttonInteraction.channel;
                    if (!buttonChannel) {
                        await buttonInteraction.editReply({
                            content: 'This action can only be used in a channel',
                            components: [],
                        });
                        return;
                    }
                    // Lazy import avoids a circular dependency with model-variant.ts.
                    const { showModelVariantPicker } = await import('./model-variant.js');
                    await showModelVariantPicker({
                        channel: buttonChannel,
                        appId,
                        editReply: (options) => buttonInteraction.editReply(options),
                    });
                },
            });
            shortcutButtons.push(new ButtonBuilder()
                .setCustomId(buildHtmlActionCustomId(variantActionId))
                .setLabel('Change thinking level')
                .setStyle(ButtonStyle.Secondary));
        }
        const hasClearableOverride = Boolean(sessionPref || channelPref);
        if (hasClearableOverride) {
            const clearLabel = sessionPref
                ? 'Clear session override'
                : 'Clear channel override';
            const clearActionId = registerHtmlAction({
                ownerKey,
                threadId: sessionId ?? targetChannelId,
                run: async ({ interaction: buttonInteraction }) => {
                    const buttonChannel = buttonInteraction.channel;
                    if (!buttonChannel) {
                        await buttonInteraction.editReply({
                            content: 'This action can only be used in a channel',
                            components: [],
                        });
                        return;
                    }
                    // Lazy import avoids a circular dependency with unset-model.ts.
                    const { clearModelOverride } = await import('./unset-model.js');
                    if (!buttonChannel.isTextBased() || buttonChannel.isDMBased()) {
                        await buttonInteraction.editReply({
                            content: 'This action can only be used in a server channel',
                            components: [],
                        });
                        return;
                    }
                    if (buttonChannel.type !== ChannelType.GuildText
                        && !buttonChannel.isThread()) {
                        await buttonInteraction.editReply({
                            content: 'This action can only be used in text channels or threads',
                            components: [],
                        });
                        return;
                    }
                    await clearModelOverride({
                        channel: buttonChannel,
                        appId,
                        editReply: (options) => buttonInteraction.editReply(options),
                    });
                },
            });
            shortcutButtons.push(new ButtonBuilder()
                .setCustomId(buildHtmlActionCustomId(clearActionId))
                .setLabel(clearLabel)
                .setStyle(ButtonStyle.Danger));
        }
        const components = [actionRow];
        if (shortcutButtons.length > 0) {
            components.push(new ActionRowBuilder().addComponents(...shortcutButtons));
        }
        await interaction.editReply({
            content: providerSelectHeader,
            components,
        });
    }
    catch (error) {
        modelLogger.error('Error loading providers:', error);
        await interaction.editReply({
            content: `Failed to load providers: ${error instanceof Error ? error.message : 'Unknown error'}`,
        });
    }
}
/**
 * Handle the provider select menu interaction.
 * Shows a second select menu with models for the chosen provider.
 */
export async function handleProviderSelectMenu(interaction) {
    const customId = interaction.customId;
    if (!customId.startsWith('model_provider:')) {
        return;
    }
    // Defer update immediately to avoid timeout
    await interaction.deferUpdate();
    const contextHash = customId.replace('model_provider:', '');
    const context = pendingModelContexts.get(contextHash);
    if (!context) {
        await interaction.editReply({
            content: 'Selection expired. Please run /model again.',
            components: [],
        });
        return;
    }
    const selectedProviderId = interaction.values[0];
    if (!selectedProviderId) {
        await interaction.editReply({
            content: 'No provider selected',
            components: [],
        });
        return;
    }
    // Handle pagination nav — re-render the same provider select with new page
    const providerNavPage = parsePaginationValue(selectedProviderId);
    if (providerNavPage !== undefined) {
        context.providerPage = providerNavPage;
        setModelContext(contextHash, context);
        const getClient = await initializeOpencodeForDirectory(context.dir);
        if (getClient instanceof Error) {
            await interaction.editReply({ content: getClient.message, components: [] });
            return;
        }
        const providersResponse = await getClient().provider.list({ directory: context.dir });
        if (!providersResponse.data) {
            await interaction.editReply({ content: 'Failed to fetch providers', components: [] });
            return;
        }
        const { all: allProviders, connected } = providersResponse.data;
        const availableProviders = allProviders.filter((p) => connected.includes(p.id));
        const allProviderOptions = [...availableProviders]
            .sort((a, b) => (a.name || a.id || '').localeCompare(b.name || b.id || ''))
            .map((p) => {
            const modelCount = Object.keys(p.models || {}).length;
            return buildSafeSelectOption({
                label: p.name,
                value: p.id,
                description: `${modelCount} model${modelCount !== 1 ? 's' : ''} available`,
            });
        })
            .filter((option) => !!option);
        const { options } = buildPaginatedOptions({
            allOptions: withOmoFavoritesOption({ options: allProviderOptions, providers: availableProviders }),
            page: providerNavPage,
        });
        const selectMenu = new StringSelectMenuBuilder()
            .setCustomId(`model_provider:${contextHash}`)
            .setPlaceholder('Select a provider')
            .addOptions(options);
        const actionRow = new ActionRowBuilder().addComponents(selectMenu);
        await interaction.editReply({
            content: context.providerSelectHeader || `**Set Model Preference**\nSelect a provider:`,
            components: [actionRow],
        });
        return;
    }
    try {
        const getClient = await initializeOpencodeForDirectory(context.dir);
        if (getClient instanceof Error) {
            await interaction.editReply({
                content: getClient.message,
                components: [],
            });
            return;
        }
        const providersResponse = await getClient().provider.list({
            directory: context.dir,
        });
        if (!providersResponse.data) {
            await interaction.editReply({
                content: 'Failed to fetch providers',
                components: [],
            });
            return;
        }
        if (selectedProviderId === FAVORITES_PROVIDER_VALUE) {
            const favorites = getAvailableOmoFavorites(providersResponse.data.all);
            const favoriteOptions = favorites
                .map((favorite) => {
                const model = providersResponse.data.all
                    .find((p) => p.id === favorite.providerID)?.models?.[favorite.modelID];
                return buildSafeSelectOption({
                    label: model?.name || favorite.modelID,
                    value: `${favorite.providerID}/${favorite.modelID}${favorite.variant ? `:${favorite.variant}` : ''}`,
                    description: [favorite.providerID, favorite.variant].filter(Boolean).join(' · '),
                });
            })
                .filter((option) => !!option);
            if (favoriteOptions.length === 0) {
                await interaction.editReply({ content: 'No favorite models are available.', components: [] });
                return;
            }
            context.providerId = FAVORITES_PROVIDER_VALUE;
            context.providerName = 'Favorites';
            context.modelPage = 0;
            setModelContext(contextHash, context);
            const { options } = buildPaginatedOptions({ allOptions: favoriteOptions, page: 0 });
            const selectMenu = new StringSelectMenuBuilder()
                .setCustomId(`model_select:${contextHash}`)
                .setPlaceholder('Select a favorite model')
                .addOptions(options);
            await interaction.editReply({
                content: '**Set Model Preference**\nomo favorites:\nSelect a model:',
                components: [new ActionRowBuilder().addComponents(selectMenu)],
            });
            return;
        }
        const provider = providersResponse.data.all.find((p) => p.id === selectedProviderId);
        if (!provider) {
            await interaction.editReply({
                content: 'Provider not found',
                components: [],
            });
            return;
        }
        const models = Object.entries(provider.models || {})
            .map(([modelId, model]) => ({
            id: modelId,
            name: model.name || modelId,
            releaseDate: model.release_date,
        }))
            .filter((model) => model.id && model.name)
            .sort((a, b) => (a.name || a.id || '').localeCompare(b.name || b.id || ''));
        if (models.length === 0) {
            await interaction.editReply({
                content: `No models available for ${provider.name}`,
                components: [],
            });
            return;
        }
        // Update context with provider info and reuse the same hash
        context.providerId = selectedProviderId;
        context.providerName = provider.name?.trim() || provider.id;
        context.modelPage = 0;
        setModelContext(contextHash, context);
        const allModelOptions = models
            .map((model) => {
            const dateStr = model.releaseDate
                ? new Date(model.releaseDate).toLocaleDateString()
                : 'Unknown date';
            return buildSafeSelectOption({
                label: model.name,
                value: model.id,
                description: dateStr,
            });
        })
            .filter((option) => !!option);
        const { options } = buildPaginatedOptions({
            allOptions: allModelOptions,
            page: 0,
        });
        const selectMenu = new StringSelectMenuBuilder()
            .setCustomId(`model_select:${contextHash}`)
            .setPlaceholder('Select a model')
            .addOptions(options);
        const actionRow = new ActionRowBuilder().addComponents(selectMenu);
        await interaction.editReply({
            content: `**Set Model Preference**\nProvider: **${provider.name}**\nSelect a model:`,
            components: [actionRow],
        });
    }
    catch (error) {
        modelLogger.error('Error loading models:', error);
        await interaction.editReply({
            content: `Failed to load models: ${error instanceof Error ? error.message : 'Unknown error'}`,
            components: [],
        });
    }
}
/**
 * Handle the model select menu interaction.
 * Stores the model preference in the database.
 */
export async function handleModelSelectMenu(interaction) {
    const customId = interaction.customId;
    if (!customId.startsWith('model_select:')) {
        return;
    }
    // Defer update immediately
    await interaction.deferUpdate();
    const contextHash = customId.replace('model_select:', '');
    const context = pendingModelContexts.get(contextHash);
    if (!context || !context.providerId || !context.providerName) {
        await interaction.editReply({
            content: 'Selection expired. Please run /model again.',
            components: [],
        });
        return;
    }
    const selectedModelId = interaction.values[0];
    if (!selectedModelId) {
        await interaction.editReply({
            content: 'No model selected',
            components: [],
        });
        return;
    }
    // Handle pagination nav — re-render the same model select with new page
    const modelNavPage = parsePaginationValue(selectedModelId);
    if (modelNavPage !== undefined) {
        context.modelPage = modelNavPage;
        setModelContext(contextHash, context);
        const getClient = await initializeOpencodeForDirectory(context.dir);
        if (getClient instanceof Error) {
            await interaction.editReply({ content: getClient.message, components: [] });
            return;
        }
        const providersResponse = await getClient().provider.list({ directory: context.dir });
        const provider = providersResponse.data?.all.find((p) => p.id === context.providerId);
        if (!provider) {
            await interaction.editReply({ content: 'Provider not found', components: [] });
            return;
        }
        const allModelOptions = Object.entries(provider.models || {})
            .map(([modelId, model]) => buildSafeSelectOption({
            label: model.name || modelId,
            value: modelId,
            description: model.release_date
                ? new Date(model.release_date).toLocaleDateString()
                : 'Unknown date',
        }))
            .filter((option) => !!option)
            .sort((a, b) => a.label.localeCompare(b.label));
        const { options } = buildPaginatedOptions({ allOptions: allModelOptions, page: modelNavPage });
        const selectMenu = new StringSelectMenuBuilder()
            .setCustomId(`model_select:${contextHash}`)
            .setPlaceholder('Select a model')
            .addOptions(options);
        const actionRow = new ActionRowBuilder().addComponents(selectMenu);
        await interaction.editReply({
            content: `**Set Model Preference**\nProvider: **${context.providerName}**\nSelect a model:`,
            components: [actionRow],
        });
        return;
    }
    // omo favorites carry their own provider and optional thinking level.
    if (context.providerId === FAVORITES_PROVIDER_VALUE) {
        const favorite = parseFavorite(selectedModelId);
        if (!favorite) {
            await interaction.editReply({ content: 'Invalid favorite model', components: [] });
            return;
        }
        context.providerId = favorite.providerID;
        context.providerName = favorite.providerID;
        if (favorite.variant) {
            context.selectedModelId = `${favorite.providerID}/${favorite.modelID}`;
            context.selectedVariant = favorite.variant;
            setModelContext(contextHash, context);
            await showScopeMenu({ interaction, contextHash, context });
            return;
        }
        return selectModelForProvider({ interaction, contextHash, context, selectedModelId: favorite.modelID });
    }
    return selectModelForProvider({ interaction, contextHash, context, selectedModelId });
}
async function selectModelForProvider({ interaction, contextHash, context, selectedModelId, }) {
    // Build full model ID: provider_id/model_id
    const fullModelId = `${context.providerId}/${selectedModelId}`;
    try {
        context.selectedModelId = fullModelId;
        setModelContext(contextHash, context);
        // Check if model has variants (thinking levels) - if so, show variant picker first
        const getClient = await initializeOpencodeForDirectory(context.dir);
        if (!(getClient instanceof Error)) {
            const providersResponse = await getClient().provider.list({
                directory: context.dir,
            });
            if (providersResponse.data) {
                const variants = getThinkingValuesForModel({
                    providers: providersResponse.data.all,
                    providerId: context.providerId,
                    modelId: selectedModelId,
                });
                if (variants.length > 0) {
                    context.availableVariants = variants;
                    setModelContext(contextHash, context);
                    const variantOptions = [
                        {
                            label: 'None (default)',
                            value: '__none__',
                            description: 'Use the model without a specific thinking level',
                        },
                        ...variants.slice(0, 24).map((v) => ({
                            label: v.slice(0, 100),
                            value: v,
                            description: `Use ${v} thinking`.slice(0, 100),
                        })),
                    ];
                    const selectMenu = new StringSelectMenuBuilder()
                        .setCustomId(`model_variant:${contextHash}`)
                        .setPlaceholder('Select a thinking level')
                        .addOptions(variantOptions);
                    const actionRow = new ActionRowBuilder().addComponents(selectMenu);
                    await interaction.editReply({
                        content: `**Set Model Preference**\nModel: **${context.providerName}** / **${selectedModelId}**\n\`${fullModelId}\`\nSelect a thinking level:`,
                        components: [actionRow],
                    });
                    return;
                }
            }
        }
        // No variants available - skip to scope
        context.selectedVariant = null;
        setModelContext(contextHash, context);
        await showScopeMenu({ interaction, contextHash, context });
    }
    catch (error) {
        modelLogger.error('Error saving model preference:', error);
        await interaction.editReply({
            content: `Failed to save model preference: ${error instanceof Error ? error.message : 'Unknown error'}`,
            components: [],
        });
    }
}
/**
 * Handle the variant select menu interaction.
 * Stores the selected variant and shows the scope menu.
 */
export async function handleModelVariantSelectMenu(interaction) {
    const customId = interaction.customId;
    if (!customId.startsWith('model_variant:')) {
        return;
    }
    await interaction.deferUpdate();
    const contextHash = customId.replace('model_variant:', '');
    const context = pendingModelContexts.get(contextHash);
    if (!context || !context.selectedModelId) {
        await interaction.editReply({
            content: 'Selection expired. Please run /model again.',
            components: [],
        });
        return;
    }
    const selectedValue = interaction.values[0];
    if (!selectedValue) {
        await interaction.editReply({
            content: 'No variant selected',
            components: [],
        });
        return;
    }
    context.selectedVariant = selectedValue === '__none__' ? null : selectedValue;
    setModelContext(contextHash, context);
    await showScopeMenu({ interaction, contextHash, context });
}
async function showScopeMenu({ interaction, contextHash, context, }) {
    const modelId = context.selectedModelId;
    const modelDisplay = modelId.split('/')[1] || modelId;
    const variantSuffix = context.selectedVariant
        ? ` (${context.selectedVariant})`
        : '';
    const scopeOptions = [
        ...(context.isThread && context.sessionId
            ? [
                {
                    label: 'This session only',
                    value: 'session',
                    description: 'Override for this session only',
                },
            ]
            : []),
        {
            label: 'This channel only',
            value: 'channel',
            description: 'Override for this channel only',
        },
        {
            label: 'Global default',
            value: 'global',
            description: 'Set for this channel and as default for all others',
        },
    ];
    const selectMenu = new StringSelectMenuBuilder()
        .setCustomId(`model_scope:${contextHash}`)
        .setPlaceholder('Apply to...')
        .addOptions(scopeOptions);
    const actionRow = new ActionRowBuilder().addComponents(selectMenu);
    await interaction.editReply({
        content: `**Set Model Preference**\nModel: **${context.providerName}** / **${modelDisplay}**${variantSuffix}\n\`${modelId}\`\nApply to:`,
        components: [actionRow],
    });
}
/**
 * If a session is active, also update its model preference and retry.
 * Returns true if the current request was restarted.
 */
export async function applyToCurrentSession({ sessionId, thread, modelId, variant, }) {
    if (!sessionId) {
        return false;
    }
    await setSessionModel({ sessionId, modelId, variant });
    if (!thread) {
        return false;
    }
    const runtime = getRuntime(thread.id);
    if (!runtime) {
        return false;
    }
    return runtime.retryLastUserPrompt();
}
/**
 * Handle the scope select menu interaction.
 * Applies the model to either the channel or globally.
 */
export async function handleModelScopeSelectMenu(interaction) {
    const customId = interaction.customId;
    if (!customId.startsWith('model_scope:')) {
        return;
    }
    // Defer update immediately
    await interaction.deferUpdate();
    const contextHash = customId.replace('model_scope:', '');
    const context = pendingModelContexts.get(contextHash);
    if (!context ||
        !context.providerId ||
        !context.providerName ||
        !context.selectedModelId) {
        await interaction.editReply({
            content: 'Selection expired. Please run /model again.',
            components: [],
        });
        return;
    }
    const selectedScope = interaction.values[0];
    if (!selectedScope) {
        await interaction.editReply({
            content: 'No scope selected',
            components: [],
        });
        return;
    }
    const modelId = context.selectedModelId;
    const modelDisplay = modelId.split('/')[1] || modelId;
    const variant = context.selectedVariant ?? null;
    const variantSuffix = variant ? ` (${variant})` : '';
    const agentTip = '\n_Tip: create [agent .md files](https://kimaki.dev/docs/getting-started/model-switching) in .opencode/agent/ for one-command model switching_';
    try {
        if (selectedScope === 'session') {
            if (!context.sessionId) {
                pendingModelContexts.delete(contextHash);
                await interaction.editReply({
                    content: 'No active session in this thread. Please run /model in a thread with a session.',
                    components: [],
                });
                return;
            }
            const retried = await applyToCurrentSession({
                sessionId: context.sessionId,
                thread: context.thread,
                modelId,
                variant,
            });
            const retryNote = retried ? '\n_Restarting current request with new model..._' : '';
            modelLogger.log(`Set model ${modelId}${variantSuffix} for session ${context.sessionId}`);
            await interaction.editReply({
                content: `Model set for this session:\n**${context.providerName}** / **${modelDisplay}**${variantSuffix}\n\`${modelId}\`${retryNote}${agentTip}`,
                flags: MessageFlags.SuppressEmbeds,
                components: [],
            });
        }
        else if (selectedScope === 'global') {
            if (!context.appId) {
                pendingModelContexts.delete(contextHash);
                await interaction.editReply({
                    content: 'Cannot set global model: channel is not linked to a bot',
                    components: [],
                });
                return;
            }
            await setGlobalModel({ appId: context.appId, modelId, variant });
            await setChannelModel({ channelId: context.channelId, modelId, variant });
            const retried = await applyToCurrentSession({
                sessionId: context.sessionId,
                thread: context.thread,
                modelId,
                variant,
            });
            const retryNote = retried ? '\n_Restarting current request with new model..._' : '';
            modelLogger.log(`Set global model ${modelId}${variantSuffix} for app ${context.appId} and channel ${context.channelId}`);
            await interaction.editReply({
                content: `Model set for this channel and as global default:\n**${context.providerName}** / **${modelDisplay}**${variantSuffix}\n\`${modelId}\`\nAll channels will use this model (unless they have their own override).${retryNote}${agentTip}`,
                flags: MessageFlags.SuppressEmbeds,
                components: [],
            });
        }
        else {
            // channel scope
            await setChannelModel({ channelId: context.channelId, modelId, variant });
            const retried = await applyToCurrentSession({
                sessionId: context.sessionId,
                thread: context.thread,
                modelId,
                variant,
            });
            const retryNote = retried ? '\n_Restarting current request with new model..._' : '';
            modelLogger.log(`Set model ${modelId}${variantSuffix} for channel ${context.channelId}`);
            await interaction.editReply({
                content: `Model preference set for this channel:\n**${context.providerName}** / **${modelDisplay}**${variantSuffix}\n\`${modelId}\`\nAll new sessions in this channel will use this model.${retryNote}${agentTip}`,
                flags: MessageFlags.SuppressEmbeds,
                components: [],
            });
        }
        // Clean up the context from memory
        pendingModelContexts.delete(contextHash);
    }
    catch (error) {
        modelLogger.error('Error saving model preference:', error);
        await interaction.editReply({
            content: `Failed to save model preference: ${error instanceof Error ? error.message : 'Unknown error'}`,
            components: [],
        });
    }
}
