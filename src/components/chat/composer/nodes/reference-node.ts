import { mergeAttributes, Node, type JSONContent } from "@tiptap/core"
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state"
import { ReactNodeViewRenderer } from "@tiptap/react"

import { deleteReferenceThroughGap } from "../reference-backspace"
import { referenceToMarkdown } from "../reference-text"
import {
  REFERENCE_KINDS,
  type ReferenceAttrs,
  type ReferenceKind,
  type ReferenceMeta,
} from "../types"
import { ReferenceView } from "./reference-view"

const NODE_NAME = "reference"

/** Coerce a parsed (possibly pasted) value to a known kind, defaulting to file. */
function parseRefType(raw: string | null): ReferenceKind {
  return REFERENCE_KINDS.includes(raw as ReferenceKind)
    ? (raw as ReferenceKind)
    : "file"
}

// Only schemes the composer itself emits. Reference URIs parsed from pasted
// HTML are an untrusted input, so anything else (javascript:, data:, http:, …)
// is dropped to null rather than carried into a ResourceLink on send.
const ALLOWED_URI_SCHEMES = ["file:", "codeg:"]

/** Keep a parsed reference URI only if it uses a scheme the composer emits. */
function parseUri(raw: string | null): string | null {
  if (!raw) return null
  const lower = raw.toLowerCase()
  return ALLOWED_URI_SCHEMES.some((scheme) => lower.startsWith(scheme))
    ? raw
    : null
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    reference: {
      /** Insert an inline reference badge (file/agent/session/commit/skill). */
      insertReference: (attrs: ReferenceAttrs) => ReturnType
    }
  }
}

function parseMeta(raw: string | null): ReferenceMeta | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as ReferenceMeta
  } catch {
    return null
  }
}

/**
 * Inline atom node that embeds a reference (file/agent/session/commit/skill) as
 * a single, non-editable badge. One generic node keyed on `refType` keeps the
 * schema and serialization centralized; the badge switches on `refType`.
 *
 * - `renderMarkdown` → human-readable token (see {@link referenceToMarkdown}).
 * - `parseHTML`/`renderHTML` carry `data-*` attrs so copy/paste and HTML-based
 *   round-trips reconstruct the node.
 */
export const Reference = Node.create({
  name: NODE_NAME,
  group: "inline",
  inline: true,
  atom: true,
  // Keep inline reference badges out of NodeSelection so ArrowLeft/click before
  // a badge leave a collapsed TextSelection instead of selecting the atom and
  // letting the next Space/character replace the badge.
  selectable: false,
  draggable: false,

  addAttributes() {
    return {
      refType: {
        default: "file" as ReferenceKind,
        parseHTML: (el) => parseRefType(el.getAttribute("data-ref-type")),
        renderHTML: (attrs) => ({ "data-ref-type": attrs.refType }),
      },
      id: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-ref-id") ?? "",
        renderHTML: (attrs) => ({ "data-ref-id": attrs.id }),
      },
      label: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-label") ?? "",
        renderHTML: (attrs) => ({ "data-label": attrs.label }),
      },
      uri: {
        default: null,
        parseHTML: (el) => parseUri(el.getAttribute("data-uri")),
        renderHTML: (attrs) => (attrs.uri ? { "data-uri": attrs.uri } : {}),
      },
      meta: {
        default: null,
        parseHTML: (el) => parseMeta(el.getAttribute("data-meta")),
        renderHTML: (attrs) =>
          attrs.meta ? { "data-meta": JSON.stringify(attrs.meta) } : {},
      },
    }
  },

  parseHTML() {
    return [{ tag: "span[data-reference]" }]
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-reference": "" }),
      referenceToMarkdown(node.attrs as ReferenceAttrs),
    ]
  },

  renderText({ node }) {
    return referenceToMarkdown(node.attrs as ReferenceAttrs)
  },

  renderMarkdown(node: JSONContent) {
    return referenceToMarkdown(node.attrs as ReferenceAttrs)
  },

  addNodeView() {
    // @tiptap/core swallows mousedown on non-selectable node views by default;
    // the badge has no interactive inner controls, so let ProseMirror see
    // pointer, drag-selection, and clipboard events.
    return ReactNodeViewRenderer(ReferenceView, { stopEvent: () => false })
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("referenceClickCaret"),
        props: {
          handleClickOn(view, pos, node, nodePos, event, direct) {
            if (!direct || !view.editable || node?.type.name !== NODE_NAME) {
              return false
            }
            if (
              event.button !== 0 ||
              event.shiftKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.altKey
            ) {
              return false
            }
            const dom = view.nodeDOM(nodePos)
            const rect =
              dom instanceof Element ? dom.getBoundingClientRect() : null
            let targetPos: number
            if (dom instanceof Element && rect && rect.width > 0) {
              const mid = (rect.left + rect.right) / 2
              const isRtl =
                typeof window !== "undefined" &&
                window.getComputedStyle(dom).direction === "rtl"
              const before = isRtl ? event.clientX >= mid : event.clientX < mid
              targetPos = before ? nodePos : nodePos + node.nodeSize
            } else {
              targetPos = pos <= nodePos ? nodePos : nodePos + node.nodeSize
            }
            if (!view.hasFocus()) view.focus()
            view.dispatch(
              view.state.tr
                .setSelection(TextSelection.create(view.state.doc, targetPos))
                .setMeta("pointer", true)
            )
            return true
          },
        },
      }),
    ]
  },

  addKeyboardShortcuts() {
    return {
      // Backspace right after a just-inserted badge hits the badge, not the
      // invisible space the insertion left behind (see the command's doc).
      // Returns false everywhere else, so the default Backspace still applies.
      Backspace: ({ editor }) =>
        deleteReferenceThroughGap(editor.state, editor.view.dispatch),
    }
  },

  addCommands() {
    return {
      insertReference:
        (attrs: ReferenceAttrs) =>
        ({ commands }) =>
          commands.insertContent({ type: NODE_NAME, attrs }),
    }
  },
})
