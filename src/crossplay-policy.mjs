import {
  CrossplayCompatibility,
  CrossplayInputClass,
  ErrorCode,
} from './constants.mjs';

/**
 * Normalize input into an orthogonal CrossplayPolicyDescriptor (spec §5.10).
 * Uses zero hardcoded platform exclusion lists.
 */
export function createCrossplayDescriptor(input = {}) {
  return {
    policy_version: input.policy_version ?? 1,
    platform_family: input.platform_family ?? input.platform_id ?? 'generic',
    capabilities: Array.isArray(input.capabilities) ? [...new Set(input.capabilities)] : [],
    input_class: input.input_class ?? CrossplayInputClass.CONTROLLER,
    region_allowlist: Array.isArray(input.region_allowlist) ? [...new Set(input.region_allowlist)] : [],
    account_opt_in: input.account_opt_in !== undefined
      ? Boolean(input.account_opt_in)
      : input.crossplay_opt_in !== 'disabled',
    platform_parental_opt_in: input.platform_parental_opt_in !== undefined
      ? Boolean(input.platform_parental_opt_in)
      : true,
    mode_allowed: input.mode_allowed !== undefined ? Boolean(input.mode_allowed) : true,
    compatibility_result: input.compatibility_result ?? CrossplayCompatibility.ALLOWED,
  };
}

function areCapabilitiesCompatible(localCaps, targetCaps) {
  if (!localCaps.length || !targetCaps.length) return true;
  const targetSet = new Set(targetCaps);
  return localCaps.some((cap) => targetSet.has(cap));
}

function areRegionsCompatible(localRegions, targetRegions) {
  if (!localRegions.length || !targetRegions.length) return true;
  const targetSet = new Set(targetRegions);
  return localRegions.some((r) => targetSet.has(r));
}

function areInputClassesCompatible(local, target) {
  if (local.input_class === target.input_class) return true;
  if (local.input_class === CrossplayInputClass.HYBRID || target.input_class === CrossplayInputClass.HYBRID) {
    return true;
  }
  const localCrossInput = local.capabilities.includes('cross_input');
  const targetCrossInput = target.capabilities.includes('cross_input');
  return localCrossInput && targetCrossInput;
}

/**
 * Evaluate compatibility between two CrossplayPolicyDescriptor records (FR-63).
 * Returns the most specific typed incompatibility reason rather than a generic error.
 */
export function evaluateCrossplayCompatibility(localInput, targetInput, { globalEnabled = true } = {}) {
  const local = createCrossplayDescriptor(localInput);
  const target = createCrossplayDescriptor(targetInput);

  let result = CrossplayCompatibility.ALLOWED;
  let reason = 'Compatible';

  if (!globalEnabled || !local.mode_allowed || !target.mode_allowed) {
    result = CrossplayCompatibility.DISABLED_GLOBAL;
    reason = 'Cross-play is disabled globally or for this mode';
  } else if (!local.platform_parental_opt_in || !target.platform_parental_opt_in) {
    result = CrossplayCompatibility.PARENTAL_RESTRICTED;
    reason = 'Cross-play is blocked by platform or parental control restrictions';
  } else if (local.platform_family !== target.platform_family && !local.account_opt_in) {
    result = CrossplayCompatibility.DISABLED_SELF;
    reason = 'Local player has opted out of cross-play';
  } else if (local.platform_family !== target.platform_family && !target.account_opt_in) {
    result = CrossplayCompatibility.DISABLED_PEER;
    reason = 'Target player has opted out of cross-play';
  } else if (!areCapabilitiesCompatible(local.capabilities, target.capabilities)) {
    result = CrossplayCompatibility.PLATFORM_INCOMPATIBLE;
    reason = 'Platform descriptors share no compatible network capabilities';
  } else if (!areInputClassesCompatible(local, target)) {
    result = CrossplayCompatibility.INPUT_CLASS_MISMATCH;
    reason = `Input class mismatch (${local.input_class} vs ${target.input_class})`;
  } else if (!areRegionsCompatible(local.region_allowlist, target.region_allowlist)) {
    result = CrossplayCompatibility.REGION_MISMATCH;
    reason = 'Players have no overlapping allowed regions';
  }

  const allowed = result === CrossplayCompatibility.ALLOWED;
  return {
    allowed,
    compatibility_result: result,
    error_code: allowed ? null : ErrorCode.CROSSPLAY_MISMATCH,
    reason,
    local_descriptor: { ...local, compatibility_result: result },
    target_descriptor: { ...target, compatibility_result: result },
  };
}

/**
 * Pre-invite / pre-join / pre-matchmaking typed compatibility check (FR-64).
 */
export function checkPreInviteCompatibility(localDescriptor, targetDescriptor, options = {}) {
  return evaluateCrossplayCompatibility(localDescriptor, targetDescriptor, options);
}
