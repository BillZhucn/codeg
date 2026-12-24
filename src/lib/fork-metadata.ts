export const FORK_REPO = "BillZhucn/codeg"
export const UPSTREAM_REPO = "spacering-net/codeg"

/** Synced upstream `spacering-net/codeg` release tag (without `v`). */
export const FORK_UPSTREAM_BASE_VERSION = "0.59.0"

export const FORK_GITHUB_URL = `https://github.com/${FORK_REPO}`
export const FORK_RELEASES_LATEST_URL = `${FORK_GITHUB_URL}/releases/latest`

export const UPSTREAM_GITHUB_URL = `https://github.com/${UPSTREAM_REPO}`
export const UPSTREAM_RELEASES_LATEST_URL = `${UPSTREAM_GITHUB_URL}/releases/latest`

/**
 * Official SpaceRing account sign-in and hosted relay are disabled in the
 * personal fork; direct access (e.g. Tailscale) and self-hosted relays stay on.
 */
export const FORK_ENABLE_SRN_HOSTED_RELAY = false
