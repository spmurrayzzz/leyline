import { bundledServiceTiers } from './service-tier-catalog.js'

export const ULTRAFAST_COMMAND = 'leyline-ultrafast'
export const ULTRAFAST_STATUS_KEY = 'leyline-ultrafast'
export const SERVICE_TIER_COMMAND = 'leyline-service-tier'
export const SERVICE_TIER_STATUS_KEY = 'leyline-service-tier'
export const SERVICE_TIERS = ['standard', 'fast', 'ultrafast']

export function supportsServiceTierApi(model, subscription = false) {
  return (model?.provider === 'openai' && model.api === 'openai-responses' && !subscription)
    || (model?.provider === 'openai-codex' && model.api === 'openai-codex-responses')
}

export function supportedServiceTiers(model, subscription, advertisedTiers) {
  const tiers = ['standard']
  if (!supportsServiceTierApi(model, subscription)) return tiers
  const available = advertisedTiers ?? bundledServiceTiers[model.provider]?.[model.id] ?? []
  if (available.includes('priority') || available.includes('fast')) tiers.push('fast')
  if (available.includes('ultrafast')) tiers.push('ultrafast')
  return tiers
}

export function serviceTierFromStatuses(statuses) {
  const tier = statuses?.[SERVICE_TIER_STATUS_KEY]
  if (SERVICE_TIERS.includes(tier)) return tier
  return statuses?.[ULTRAFAST_STATUS_KEY] === 'on' ? 'ultrafast' : 'standard'
}
