const models = [
  ['opus5-6', 'Claude Opus 5.6', 'anthropic-subscription', 'claude-opus-5-6'],
  ['astra6-3', 'GPT 6.3 Astra', 'chatgpt-subscription', 'gpt-6.3-astra'],
  ['fable5-2', 'Claude Fable 5.2', 'anthropic-subscription', 'claude-fable-5-2'],
] as const

export const modelShortcuts = models.flatMap(([slug, label, providerId, modelId], index) =>
  (['medium', 'high'] as const).map((variant, offset) => ({
    name: `${index * 2 + offset + 1}-${slug}-${variant === 'medium' ? 'med' : 'high'}`,
    label: `${label} · ${variant}`,
    providerId,
    modelId,
    variant,
  })),
)
