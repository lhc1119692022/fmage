import { readFileSync } from "node:fs";

export const SEEDREAM_SPEC = JSON.parse(readFileSync(new URL("../config/seedream-model-capabilities.json", import.meta.url), "utf8"));
export const SEEDREAM_TRANSPORTS = ["seedream-ark", "seedream-apimart", "seedream-seedrouter"];
export const isSeedreamProvider = (provider) => SEEDREAM_TRANSPORTS.includes(provider?.transport);

/** Classify capabilities only. The configured wire ID is never rewritten. */
export function seedreamModelFamily(model, explicitFamily = null) {
  if (typeof model !== "string" || !model.trim()) throw new Error("A non-empty Seedream model ID is required.");
  if (explicitFamily != null && !Object.hasOwn(SEEDREAM_SPEC.models, explicitFamily)) {
    throw new Error("model_family must be seedream-5.0-pro or seedream-5.5.");
  }
  const patterns = SEEDREAM_SPEC.patterns;
  if (new RegExp(patterns.version_extension, "i").test(model)) throw new Error("Unconfirmed Seedream patch version; model_family cannot override it.");
  const versions = new Set([...model.matchAll(new RegExp(patterns.version, "gi"))].map(match => `${match[1]}.${match[2]}`));
  const tiers = new Set([...model.matchAll(new RegExp(patterns.tier, "gi"))].map(match => match[1].toLowerCase()));
  if (versions.size > 1 || tiers.size > 1 || [...tiers].some(tier => tier !== "pro")) {
    throw new Error("Conflicting or unsupported Seedream version/tier (Lite, Flash and Preview are not supported).");
  }
  if (SEEDREAM_SPEC.classification.known_lite_ids.some(id => model.toLowerCase().includes(id))) {
    throw new Error("This official model ID denotes Seedream Lite, not Pro.");
  }
  const version = [...versions][0];
  const detected = Object.entries(SEEDREAM_SPEC.classification.canonical_versions)
    .find(([, value]) => value.join(".") === version)?.[0];
  if (versions.size && !detected) throw new Error("Only exact Seedream 5.0 Pro and 5.5 versions are supported.");
  if (detected === "seedream-5.5" && tiers.size) throw new Error("Seedream 5.5 has no confirmed Pro/Flash/Lite tier.");
  if (explicitFamily) {
    if (detected && detected !== explicitFamily) throw new Error("model_family contradicts the model ID version.");
    if (tiers.size && explicitFamily !== "seedream-5.0-pro") throw new Error("model_family contradicts the model ID tier.");
    return explicitFamily;
  }
  if (!new RegExp(patterns.identity, "i").test(model) || !detected) {
    throw new Error("Unknown Seedream alias/Endpoint ID requires an explicit model_family.");
  }
  if (detected === "seedream-5.0-pro" && !tiers.has("pro")) throw new Error("Seedream 5.0 without an explicit Pro tier is not Seedream 5.0 Pro.");
  return detected;
}

export function seedreamModelCapability(provider) {
  if (!isSeedreamProvider(provider)) return null;
  const canonicalModel = seedreamModelFamily(provider.model, provider.raw?.model_family ?? provider.model_family ?? null);
  const capability = SEEDREAM_SPEC.models[canonicalModel];
  if (!capability.transports.includes(provider.transport)) {
    throw new Error(`${canonicalModel} is not confirmed on transport ${provider.transport}.`);
  }
  return { canonicalModel, ...capability };
}
