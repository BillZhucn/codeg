"use client"

import type { ComponentProps, CSSProperties, HTMLAttributes } from "react"
import type { BundledLanguage, ThemedToken, TokensResult } from "shiki"

import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { cn, copyTextToClipboard } from "@/lib/utils"
import {
  DEFAULT_CODE_THEMES,
  getCachedHighlightedCode,
  highlightCode as highlightSharedCode,
  rawCodeTokens,
  subscribeHighlightedCode,
} from "@/lib/code-highlighter"
import { CheckIcon, CopyIcon } from "lucide-react"
import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"

// Shiki uses bitflags for font styles: 1=italic, 2=bold, 4=underline
// biome-ignore lint/suspicious/noBitwiseOperators: shiki bitflag check
const isItalic = (fontStyle: number | undefined) => fontStyle && fontStyle & 1
// biome-ignore lint/suspicious/noBitwiseOperators: shiki bitflag check
// oxlint-disable-next-line eslint(no-bitwise)
const isBold = (fontStyle: number | undefined) => fontStyle && fontStyle & 2
const isUnderline = (fontStyle: number | undefined) =>
  // biome-ignore lint/suspicious/noBitwiseOperators: shiki bitflag check
  // oxlint-disable-next-line eslint(no-bitwise)
  fontStyle && fontStyle & 4

// Transform tokens to include pre-computed keys to avoid noArrayIndexKey lint
interface KeyedToken {
  token: ThemedToken
  key: string
}
interface KeyedLine {
  tokens: KeyedToken[]
  key: string
}

const LONG_BLOCK_LINE_THRESHOLD = 200
const CODE_BLOCK_CHUNK_SIZE = 50
const ESTIMATED_LINE_HEIGHT_PX = 21

function areHtmlStylesEqual(
  a: ThemedToken["htmlStyle"],
  b: ThemedToken["htmlStyle"]
): boolean {
  if (a === b) return true
  const keysA = a ? Object.keys(a).filter((key) => a[key] !== undefined) : []
  const keysB = b ? Object.keys(b).filter((key) => b[key] !== undefined) : []
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (
      !b ||
      !Object.prototype.hasOwnProperty.call(b, key) ||
      a![key] !== b[key]
    ) {
      return false
    }
  }
  return true
}

function haveSameTokenStyle(a: ThemedToken, b: ThemedToken): boolean {
  return (
    a.color === b.color &&
    a.bgColor === b.bgColor &&
    (a.fontStyle ?? 0) === (b.fontStyle ?? 0) &&
    areHtmlStylesEqual(a.htmlStyle, b.htmlStyle)
  )
}

export function mergeLineTokens(tokens: ThemedToken[]): ThemedToken[] {
  if (tokens.length <= 1) return tokens

  const merged: ThemedToken[] = []
  let clonedLast = false

  for (const token of tokens) {
    const prev = merged[merged.length - 1]
    if (prev && haveSameTokenStyle(prev, token)) {
      if (!clonedLast) {
        merged[merged.length - 1] = {
          ...prev,
          content: prev.content + token.content,
        }
        clonedLast = true
      } else {
        prev.content += token.content
      }
    } else {
      merged.push(token)
      clonedLast = false
    }
  }

  return merged
}

function isUnstyledToken(token: ThemedToken): boolean {
  if (token.bgColor) return false
  if (token.fontStyle) return false
  if (token.color !== undefined && token.color !== "inherit") return false
  if (token.htmlStyle) {
    for (const key in token.htmlStyle) {
      if (
        Object.prototype.hasOwnProperty.call(token.htmlStyle, key) &&
        token.htmlStyle[key] !== undefined
      ) {
        return false
      }
    }
  }
  return true
}

const addKeysToTokens = (lines: ThemedToken[][]): KeyedLine[] =>
  lines.map((line, lineIdx) => ({
    key: `line-${lineIdx}`,
    tokens: mergeLineTokens(line).map((token, tokenIdx) => ({
      key: `line-${lineIdx}-${tokenIdx}`,
      token,
    })),
  }))

// Token rendering component
export const TokenSpan = ({ token }: { token: ThemedToken }) => (
  <span
    className="dark:!bg-[var(--shiki-dark-bg)] dark:!text-[var(--shiki-dark)]"
    style={
      {
        backgroundColor: token.bgColor,
        color: token.color,
        fontStyle: isItalic(token.fontStyle) ? "italic" : undefined,
        fontWeight: isBold(token.fontStyle) ? "bold" : undefined,
        textDecoration: isUnderline(token.fontStyle) ? "underline" : undefined,
        ...token.htmlStyle,
      } as CSSProperties
    }
  >
    {token.content}
  </span>
)

// Line rendering component
const LineSpan = ({
  keyedLine,
  showLineNumbers,
}: {
  keyedLine: KeyedLine
  showLineNumbers: boolean
}) => (
  <span className={showLineNumbers ? LINE_NUMBER_CLASSES : "block"}>
    {keyedLine.tokens.length === 0
      ? "\n"
      : keyedLine.tokens.map(({ token, key }) =>
          isUnstyledToken(token) ? (
            <Fragment key={key}>{token.content}</Fragment>
          ) : (
            <TokenSpan key={key} token={token} />
          )
        )}
  </span>
)

// Types
type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string
  language: BundledLanguage
  showLineNumbers?: boolean
  wrapLines?: boolean
  preClassName?: string
}

export interface TokenizedCode {
  tokens: ThemedToken[][]
  fg: string
  bg: string
}

interface CodeBlockContextType {
  code: string
}

// Context
const CodeBlockContext = createContext<CodeBlockContextType>({
  code: "",
})

const normalizeTokens = (result: TokensResult): TokenizedCode => ({
  tokens: result.tokens,
  fg: result.fg ?? "inherit",
  bg: result.bg ?? "transparent",
})

export const highlightCode = (
  code: string,
  language: BundledLanguage,
  callback?: (result: TokenizedCode) => void
): TokenizedCode | null => {
  const result = highlightSharedCode(
    { code, language, themes: DEFAULT_CODE_THEMES },
    callback ? (tokens) => callback(normalizeTokens(tokens)) : undefined
  )
  return result ? normalizeTokens(result) : null
}

// Line number styles using CSS counters
const LINE_NUMBER_CLASSES = cn(
  "block",
  "before:content-[counter(line)]",
  "before:inline-block",
  "before:[counter-increment:line]",
  "before:w-8",
  "before:mr-4",
  "before:text-right",
  "before:text-muted-foreground/50",
  "before:font-mono",
  "before:select-none"
)

const CodeBlockBody = memo(
  ({
    tokenized,
    showLineNumbers,
    wrapLines = false,
    className,
  }: {
    tokenized: TokenizedCode
    showLineNumbers: boolean
    wrapLines?: boolean
    className?: string
  }) => {
    const preStyle = useMemo(
      () => ({
        backgroundColor: tokenized.bg,
        color: tokenized.fg,
      }),
      [tokenized.bg, tokenized.fg]
    )

    const keyedLines = useMemo(
      () => addKeysToTokens(tokenized.tokens),
      [tokenized.tokens]
    )

    const lineChunks = useMemo(() => {
      if (keyedLines.length <= LONG_BLOCK_LINE_THRESHOLD) return null
      const chunks: {
        key: string
        startIdx: number
        lines: KeyedLine[]
      }[] = []
      for (let i = 0; i < keyedLines.length; i += CODE_BLOCK_CHUNK_SIZE) {
        chunks.push({
          key: `chunk-${i}`,
          startIdx: i,
          lines: keyedLines.slice(i, i + CODE_BLOCK_CHUNK_SIZE),
        })
      }
      return chunks
    }, [keyedLines])

    return (
      <pre
        className={cn(
          "dark:!bg-[var(--shiki-dark-bg)] dark:!text-[var(--shiki-dark)] m-0 p-4 text-sm",
          wrapLines && "whitespace-pre-wrap [overflow-wrap:anywhere]",
          className
        )}
        dir="ltr"
        style={preStyle}
      >
        <code
          className={cn(
            "font-mono",
            showLineNumbers && "[counter-increment:line_0] [counter-reset:line]"
          )}
        >
          {lineChunks
            ? lineChunks.map((chunk) => (
                <span
                  key={chunk.key}
                  className="block"
                  style={{
                    contentVisibility: "auto",
                    containIntrinsicSize: `auto ${chunk.lines.length * ESTIMATED_LINE_HEIGHT_PX}px`,
                    ...(showLineNumbers
                      ? { counterReset: `line ${chunk.startIdx}` }
                      : {}),
                  }}
                >
                  {chunk.lines.map((keyedLine) => (
                    <LineSpan
                      key={keyedLine.key}
                      keyedLine={keyedLine}
                      showLineNumbers={showLineNumbers}
                    />
                  ))}
                </span>
              ))
            : keyedLines.map((keyedLine) => (
                <LineSpan
                  key={keyedLine.key}
                  keyedLine={keyedLine}
                  showLineNumbers={showLineNumbers}
                />
              ))}
        </code>
      </pre>
    )
  },
  (prevProps, nextProps) =>
    prevProps.tokenized === nextProps.tokenized &&
    prevProps.showLineNumbers === nextProps.showLineNumbers &&
    prevProps.wrapLines === nextProps.wrapLines &&
    prevProps.className === nextProps.className
)

CodeBlockBody.displayName = "CodeBlockBody"

export const CodeBlockContainer = ({
  className,
  language,
  style,
  ...props
}: HTMLAttributes<HTMLDivElement> & { language: string }) => (
  <div
    className={cn(
      "group relative w-full overflow-hidden rounded-md border bg-background text-foreground ws-msg-card",
      className
    )}
    data-language={language}
    style={{
      containIntrinsicSize: "auto 200px",
      contentVisibility: "auto",
      ...style,
    }}
    {...props}
  />
)

export const CodeBlockHeader = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex items-center justify-between border-b bg-muted/80 px-3 py-2 text-muted-foreground text-xs",
      className
    )}
    {...props}
  >
    {children}
  </div>
)

export const CodeBlockTitle = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex items-center gap-2", className)} {...props}>
    {children}
  </div>
)

export const CodeBlockFilename = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLSpanElement>) => (
  <span className={cn("font-mono", className)} {...props}>
    {children}
  </span>
)

export const CodeBlockActions = ({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("-my-1 -mr-1 flex items-center gap-2", className)}
    {...props}
  >
    {children}
  </div>
)

/**
 * `code` as lines of coloured tokens: plain text at once, then the highlighted
 * tokens once shiki has them (cached by code and language). For code set
 * outside a `CodeBlock`, with `TokenSpan` per token.
 */
export function useHighlightedTokens(
  code: string,
  language: BundledLanguage
): TokenizedCode {
  // Memoized raw tokens for immediate display
  const rawTokens = useMemo(() => normalizeTokens(rawCodeTokens(code)), [code])

  // Synchronous cached-or-raw value, recomputed when code/language changes
  const syncTokenized = useMemo(() => {
    const cached = getCachedHighlightedCode({
      code,
      language,
      themes: DEFAULT_CODE_THEMES,
    })
    return cached ? normalizeTokens(cached) : rawTokens
  }, [code, language, rawTokens])

  // Async highlighted result, tagged with its source code/language
  const [asyncState, setAsyncState] = useState<{
    code: string
    language: string
    tokenized: TokenizedCode
  } | null>(null)

  useEffect(
    () =>
      subscribeHighlightedCode(
        { code, language, themes: DEFAULT_CODE_THEMES },
        (result) => {
          setAsyncState({ code, language, tokenized: normalizeTokens(result) })
        }
      ),
    [code, language]
  )

  // Use async result only if it matches current code/language
  return asyncState?.code === code && asyncState?.language === language
    ? asyncState.tokenized
    : syncTokenized
}

export const CodeBlockContent = ({
  code,
  language,
  showLineNumbers = false,
  wrapLines = false,
  preClassName,
}: {
  code: string
  language: BundledLanguage
  showLineNumbers?: boolean
  wrapLines?: boolean
  preClassName?: string
}) => {
  const tokenized = useHighlightedTokens(code, language)

  if (wrapLines) {
    return (
      <div className="relative min-w-0">
        <CodeBlockBody
          className={preClassName}
          showLineNumbers={showLineNumbers}
          tokenized={tokenized}
          wrapLines
        />
      </div>
    )
  }

  // Sideways on the app's overlay scrollbars, like every other scroll area.
  return (
    <ScrollArea x="scroll" y="hidden">
      <div className="relative">
        <CodeBlockBody
          className={preClassName}
          showLineNumbers={showLineNumbers}
          tokenized={tokenized}
        />
      </div>
    </ScrollArea>
  )
}

export const CodeBlock = ({
  code,
  language,
  showLineNumbers = false,
  wrapLines = false,
  preClassName,
  className,
  children,
  ...props
}: CodeBlockProps) => {
  const contextValue = useMemo(() => ({ code }), [code])

  return (
    <CodeBlockContext.Provider value={contextValue}>
      <CodeBlockContainer className={className} language={language} {...props}>
        {children}
        <CodeBlockContent
          code={code}
          language={language}
          preClassName={preClassName}
          showLineNumbers={showLineNumbers}
          wrapLines={wrapLines}
        />
      </CodeBlockContainer>
    </CodeBlockContext.Provider>
  )
}

export type CodeBlockCopyButtonProps = ComponentProps<typeof Button> & {
  onCopy?: () => void
  onError?: (error: Error) => void
  timeout?: number
}

export const CodeBlockCopyButton = ({
  onCopy,
  onError,
  timeout = 2000,
  children,
  className,
  ...props
}: CodeBlockCopyButtonProps) => {
  const [isCopied, setIsCopied] = useState(false)
  const timeoutRef = useRef<number>(0)
  const { code } = useContext(CodeBlockContext)

  const copyToClipboard = useCallback(async () => {
    if (isCopied) return
    const ok = await copyTextToClipboard(code)
    if (!ok) {
      onError?.(new Error("Clipboard API not available"))
      return
    }
    setIsCopied(true)
    onCopy?.()
    timeoutRef.current = window.setTimeout(() => setIsCopied(false), timeout)
  }, [code, onCopy, onError, timeout, isCopied])

  useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current)
    },
    []
  )

  const Icon = isCopied ? CheckIcon : CopyIcon

  return (
    <Button
      className={cn("shrink-0", className)}
      onClick={copyToClipboard}
      size="icon"
      variant="ghost"
      {...props}
    >
      {children ?? <Icon size={14} />}
    </Button>
  )
}

export type CodeBlockLanguageSelectorProps = ComponentProps<typeof Select>

export const CodeBlockLanguageSelector = (
  props: CodeBlockLanguageSelectorProps
) => <Select {...props} />

export type CodeBlockLanguageSelectorTriggerProps = ComponentProps<
  typeof SelectTrigger
>

export const CodeBlockLanguageSelectorTrigger = ({
  className,
  ...props
}: CodeBlockLanguageSelectorTriggerProps) => (
  <SelectTrigger
    className={cn(
      "h-7 border-none bg-transparent px-2 text-xs shadow-none",
      className
    )}
    size="sm"
    {...props}
  />
)

export type CodeBlockLanguageSelectorValueProps = ComponentProps<
  typeof SelectValue
>

export const CodeBlockLanguageSelectorValue = (
  props: CodeBlockLanguageSelectorValueProps
) => <SelectValue {...props} />

export type CodeBlockLanguageSelectorContentProps = ComponentProps<
  typeof SelectContent
>

export const CodeBlockLanguageSelectorContent = ({
  align = "end",
  ...props
}: CodeBlockLanguageSelectorContentProps) => (
  <SelectContent align={align} {...props} />
)

export type CodeBlockLanguageSelectorItemProps = ComponentProps<
  typeof SelectItem
>

export const CodeBlockLanguageSelectorItem = (
  props: CodeBlockLanguageSelectorItemProps
) => <SelectItem {...props} />
