/**
 * Providers admitted by the opt-in multiuser hosting profile. Deliberately a closed list:
 * adding a provider is a review decision, not a side effect of implementing one. Kubernetes is
 * the only checked isolated provider; none, fake, desktop, local-vm, Docker and remote providers
 * are refused until they are reviewed for this profile.
 */
export const MULTIUSER_HOSTING_SANDBOX_PROVIDERS = ["kubernetes"] as const;
