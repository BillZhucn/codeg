import type { ComponentProps } from "react"
import type { CjkPlugin, Streamdown } from "streamdown"

type RemarkPlugins = NonNullable<
  ComponentProps<typeof Streamdown>["remarkPlugins"]
>
type RemarkPlugin = RemarkPlugins[number]

/**
 * Shared remark-gfm / CJK strikethrough option that disables single-tilde
 * (`~text~`) strikethrough while preserving standard double-tilde (`~~text~~`).
 *
 * Prose frequently pairs literal tildes in ranges (`10~20 ... 30~40`), paths
 * (`~/a` and `~/b`), and approximations (`~5ms ... ~10ms`), which micromark's
 * default `singleTilde: true` otherwise turns into `<del>`.
 */
export const GFM_NO_SINGLE_TILDE_OPTIONS = { singleTilde: false } as const

function withSingleTildeDisabled(plugin: RemarkPlugin): RemarkPlugin {
  if (Array.isArray(plugin)) {
    const [fn, options, ...rest] = plugin
    if (
      options === undefined ||
      (typeof options === "object" &&
        options !== null &&
        !Array.isArray(options))
    ) {
      return [
        fn,
        {
          ...(options as Record<string, unknown> | undefined),
          ...GFM_NO_SINGLE_TILDE_OPTIONS,
        },
        ...rest,
      ] as RemarkPlugin
    }
    return plugin
  }
  return [plugin, GFM_NO_SINGLE_TILDE_OPTIONS] as RemarkPlugin
}

/**
 * Return Streamdown's default remark plugins in original order with
 * `singleTilde: false` merged into the `gfm` entry.
 */
export function remarkPluginsWithoutSingleTilde(
  defaults: Record<string, RemarkPlugin>
): RemarkPlugins {
  return Object.entries(defaults).map(([key, plugin]) =>
    key === "gfm" ? withSingleTildeDisabled(plugin) : plugin
  )
}

/**
 * Wrap a Streamdown CJK plugin so `remark-cjk-friendly-gfm-strikethrough` in
 * `remarkPluginsAfter` also runs with `singleTilde: false`.
 *
 * Both remark-gfm and the CJK strikethrough plugin register `text[126]` (`~`)
 * tokenizers; micromark falls through from the first to the second, so both
 * must disable single-tilde matching. Passing the option to every entry in
 * `remarkPluginsAfter` is safe (the autolink splitter takes no arguments) and
 * survives production minification without inspecting function names.
 */
export function cjkPluginWithoutSingleTilde(plugin: CjkPlugin): CjkPlugin {
  if (!plugin || typeof plugin !== "object") return plugin
  const hasAfter = Array.isArray(plugin.remarkPluginsAfter)
  const hasLegacy = Array.isArray(plugin.remarkPlugins)
  if (!hasAfter && !hasLegacy) return plugin
  const before = Array.isArray(plugin.remarkPluginsBefore)
    ? plugin.remarkPluginsBefore
    : []
  const after = hasAfter
    ? plugin.remarkPluginsAfter.map(withSingleTildeDisabled)
    : []
  const remarkPlugins = hasAfter
    ? [...before, ...after]
    : plugin.remarkPlugins.map(withSingleTildeDisabled)
  return {
    ...plugin,
    remarkPluginsBefore: before,
    remarkPluginsAfter: after,
    remarkPlugins,
  }
}
