/** Matches one trailing Shiki notation comment, such as `// [!code ++]` or `# [!code hl]`. */
const notationRegex = /\s*(?:\/\/|\/\*|<!--|#|--)\s*\[!code\s+([^\]]+?)\]\s*(?:\*\/|-->)?\s*$/

/** Twoslash directives that only shape the rendered block. `@filename` stays: it separates files. */
const twoslashDirectiveRegex =
  /^\s*\/\/\s*(?:---cut(?:-before|-after|-start|-end)?---|\^[?|^]+.*|@(?!filename\b)[\w-]+(?::.*)?)\s*$/i

/**
 * Rewrites a code block's Shiki notation for Markdown output, where nothing renders it.
 * Diff notation (`[!code ++]`, `[!code --]`) becomes a `diff` block, so a reader that copies
 * the code sees which lines to add and remove. Other notation (`hl`, `focus`, `word`,
 * `collapse`, …) and twoslash directives are presentation only and are dropped.
 *
 * @example
 * ```ts
 * CodeNotation.toMarkdown({ lang: 'ts', meta: null, value: "a() // [!code --]\nb() // [!code ++]" })
 * // { lang: 'diff', meta: null, value: '-a()\n+b()' }
 * ```
 */
export function toMarkdown(code: toMarkdown.Options): toMarkdown.ReturnType {
  const { lang, meta } = code
  const twoslash = /(?:^|\s)twoslash(?:\s|$)/.test(meta ?? '')
  const lines: { text: string; mark: ' ' | '+' | '-' }[] = []
  // Diff marks that a notation applies to the lines after it (`[!code ++:3]`).
  const pending: { mark: '+' | '-'; count: number }[] = []
  let diff = false

  for (const line of code.value.split('\n')) {
    if (twoslash && twoslashDirectiveRegex.test(line)) continue

    let text = line
    const notations: string[] = []
    for (let match = text.match(notationRegex); match; match = text.match(notationRegex)) {
      notations.unshift((match[1] ?? '').trim())
      text = text.slice(0, match.index)
    }
    const own = notations.length > 0 && !text.trim()

    let mark: ' ' | '+' | '-' = ' '
    const queued = pending[0]
    if (queued && !own) {
      mark = queued.mark
      queued.count--
      if (queued.count <= 0) pending.shift()
    }
    for (const notation of notations) {
      const match = notation.match(/^(\+\+|--)(?::(\d+))?$/)
      if (!match) continue
      diff = true
      const value = match[1] === '++' ? '+' : '-'
      const count = Number(match[2] ?? 1)
      // On a comment-only line the range starts at the next line, as in Shiki.
      if (own) pending.push({ mark: value, count })
      else {
        mark = value
        if (count > 1) pending.push({ mark: value, count: count - 1 })
      }
    }
    if (own) continue
    lines.push({ text: unescapeNotation(text), mark })
  }

  if (!diff) return { lang, meta, value: lines.map((line) => line.text).join('\n') }
  return {
    lang: 'diff',
    meta,
    value: lines.map((line) => `${line.mark}${line.text}`).join('\n'),
  }
}

export declare namespace toMarkdown {
  type Options = {
    lang?: string | null | undefined
    meta?: string | null | undefined
    value: string
  }
  type ReturnType = {
    lang?: string | null | undefined
    meta?: string | null | undefined
    value: string
  }
}

/** `[\!code …]` writes literal notation; Shiki removes the escape, so Markdown does too. */
function unescapeNotation(text: string) {
  return text.replaceAll('[\\!code', '[!code')
}
