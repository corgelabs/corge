const isIdentChar = (ch: string | undefined): boolean => Boolean(ch && /[A-Za-z0-9_$]/.test(ch))

const REGEX_PRECEDERS = new Set([
  '', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>'
])

const scanQuotedString = (src: string, start: number): number => {
  const quote = src[start]
  let i = start + 1
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2
      continue
    }
    if (src[i] === quote) return i + 1
    i += 1
  }
  return src.length
}

const scanComment = (src: string, start: number): number => {
  if (src[start + 1] === '/') {
    const nl = src.indexOf('\n', start + 2)
    return nl === -1 ? src.length : nl
  }
  const end = src.indexOf('*/', start + 2)
  return end === -1 ? src.length : end + 2
}

const scanRegexLiteral = (src: string, start: number): number => {
  let i = start + 1
  let inClass = false
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\n' || ch === '\r') return -1
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) {
      i += 1
      while (i < src.length && /[a-z]/i.test(src[i]!)) i += 1
      return i
    }
    i += 1
  }
  return -1
}

const scanTemplateChunk = (
  src: string,
  start: number,
  out: string[],
  braceDepth: { v: number },
  tplStack: number[]
): number => {
  let i = start
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2
      continue
    }
    if (src[i] === '`') {
      out.push(src.slice(start, i + 1))
      return i + 1
    }
    if (src[i] === '$' && src[i + 1] === '{') {
      out.push(src.slice(start, i + 2))
      tplStack.push(braceDepth.v)
      braceDepth.v += 1
      return i + 2
    }
    i += 1
  }
  out.push(src.slice(start))
  return src.length
}

const skipWsAndComments = (src: string, pos: number): number => {
  let i = pos
  while (i < src.length) {
    const ch = src[i]!
    if (/\s/.test(ch)) i += 1
    else if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) i = scanComment(src, i)
    else break
  }
  return i
}

const stripCommentsInStmt = (stmt: string): string => {
  let out = ''
  let i = 0
  while (i < stmt.length) {
    const ch = stmt[i]!
    if (ch === "'" || ch === '"') {
      const end = scanQuotedString(stmt, i)
      out += stmt.slice(i, end)
      i = end
    } else if (ch === '/' && (stmt[i + 1] === '/' || stmt[i + 1] === '*')) {
      out += ' '
      i = scanComment(stmt, i)
    } else {
      out += ch
      i += 1
    }
  }
  return out
}

const findStaticImportEnd = (src: string, importStart: number): number => {
  let i = skipWsAndComments(src, importStart + 6)
  const consumeSemi = (pos: number): number => {
    let p = pos
    while (p < src.length && (src[p] === ' ' || src[p] === '\t')) p += 1
    return src[p] === ';' ? p + 1 : pos
  }
  if (src[i] === "'" || src[i] === '"') return consumeSemi(scanQuotedString(src, i))
  let braceDepth = 0
  while (i < src.length) {
    const ch = src[i]!
    if (ch === "'" || ch === '"') i = scanQuotedString(src, i)
    else if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) i = scanComment(src, i)
    else if (ch === '{') {
      braceDepth += 1
      i += 1
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      i += 1
    } else if (braceDepth === 0 && src.startsWith('from', i) && !isIdentChar(src[i - 1]) && !isIdentChar(src[i + 4])) {
      const specStart = skipWsAndComments(src, i + 4)
      if (src[specStart] === "'" || src[specStart] === '"') return consumeSemi(scanQuotedString(src, specStart))
      i += 4
    } else if (braceDepth === 0 && ch === ';') return i + 1
    else i += 1
  }
  return src.length
}

const rewriteCorgeImportClause = (clause: string, compact: string): string => {
  const parts: string[] = []
  let rest = clause.trim()
  const namedMatch = /\{([\s\S]*)\}$/.exec(rest)
  if (namedMatch) rest = rest.slice(0, namedMatch.index).replace(/,\s*$/, '').trim()
  if (rest) {
    const nsMatch = /^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(rest)
    const defMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(rest)
    if (nsMatch?.[1]) parts.push(`const ${nsMatch[1]} = globalThis.__corgeModule;`)
    else if (defMatch?.[1]) parts.push(`const ${defMatch[1]} = globalThis.corge;`)
    else throw new Error(`Unsupported import in Code Mode sandbox: "${compact}". Only '@corgelabs/corge' is available.`)
  }
  if (namedMatch?.[1] !== undefined) {
    const bindings = namedMatch[1]
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && !/^type\s+/.test(s))
      .map((s) => s.replace(/\s+as\s+/g, ': '))
    if (bindings.length > 0) parts.push(`const { ${bindings.join(', ')} } = globalThis.__corgeModule;`)
  }
  return parts.join(' ')
}

const rewriteStaticImport = (rawStmt: string): string => {
  const cleaned = stripCommentsInStmt(rawStmt).trim().replace(/;$/, '').trim()
  const compact = cleaned.replace(/\s+/g, ' ')
  if (/^import\s+type\b/.test(cleaned)) return ''
  const match = /^import\s+([\s\S]+?)\s+from\s+(['"])([^'"]+)\2$/.exec(cleaned)
  if (!match?.[1] || !match[3] || (match[3] !== '@corgelabs/corge' && match[3] !== 'corge')) {
    throw new Error(`Unsupported import in Code Mode sandbox: "${compact}". Only '@corgelabs/corge' is available.`)
  }
  return rewriteCorgeImportClause(match[1], compact)
}

const tryRewriteTopLevelKeyword = (
  src: string,
  pos: number
): { replacement: string; nextPos: number; prevSig: string } | undefined => {
  if (src.startsWith('import', pos) && !isIdentChar(src[pos - 1]) && !isIdentChar(src[pos + 6])) {
    const nextCh = src[skipWsAndComments(src, pos + 6)]
    if (nextCh === '(' || nextCh === '.') return undefined
    const end = findStaticImportEnd(src, pos)
    return { replacement: rewriteStaticImport(src.slice(pos, end)), nextPos: end, prevSig: ';' }
  }
  if (src.startsWith('export', pos) && !isIdentChar(src[pos - 1]) && !isIdentChar(src[pos + 6])) {
    const defStart = skipWsAndComments(src, pos + 6)
    if (src.startsWith('default', defStart) && !isIdentChar(src[defStart + 7])) {
      return { replacement: 'return ', nextPos: skipWsAndComments(src, defStart + 7), prevSig: 'r' }
    }
  }
  return undefined
}

interface ScanState {
  out: string[]
  braceDepth: { v: number }
  tplStack: number[]
  parenDepth: number
  bracketDepth: number
  prevSig: string
  sawNewline: boolean
  i: number
}

const advanceLexicalToken = (src: string, st: ScanState): boolean => {
  const ch = src[st.i]!
  if (ch === "'" || ch === '"') {
    const end = scanQuotedString(src, st.i)
    st.out.push(src.slice(st.i, end))
    st.prevSig = ch
    st.sawNewline = false
    st.i = end
    return true
  }
  if (ch === '`') {
    st.out.push('`')
    st.i = scanTemplateChunk(src, st.i + 1, st.out, st.braceDepth, st.tplStack)
    st.prevSig = '`'
    st.sawNewline = false
    return true
  }
  if (ch === '/' && (src[st.i + 1] === '/' || src[st.i + 1] === '*')) {
    const end = scanComment(src, st.i)
    st.out.push(src.slice(st.i, end))
    st.i = end
    return true
  }
  if (ch === '/' && REGEX_PRECEDERS.has(st.prevSig)) {
    const end = scanRegexLiteral(src, st.i)
    if (end !== -1) {
      st.out.push(src.slice(st.i, end))
      st.prevSig = '/'
      st.sawNewline = false
      st.i = end
      return true
    }
  }
  if (ch === '\n' || ch === '\r') {
    st.out.push(ch)
    st.sawNewline = true
    st.i += 1
    return true
  }
  if (/\s/.test(ch)) {
    st.out.push(ch)
    st.i += 1
    return true
  }
  return false
}

/**
 * Normalizes virtual `@corgelabs/corge` imports and top-level `export default` into an async function body.
 * Tracks strings, template literals, comments, and regex literals; rejects any other static `import` fail-closed.
 */
export const prepareSandboxSource = (rawCode: string): string => {
  const st: ScanState = {
    out: [],
    braceDepth: { v: 0 },
    tplStack: [],
    parenDepth: 0,
    bracketDepth: 0,
    prevSig: '',
    sawNewline: false,
    i: 0
  }

  while (st.i < rawCode.length) {
    if (advanceLexicalToken(rawCode, st)) continue
    const ch = rawCode[st.i]!
    if (ch === '}') {
      st.out.push(ch)
      st.braceDepth.v = Math.max(0, st.braceDepth.v - 1)
      st.i += 1
      if (st.tplStack.length > 0 && st.tplStack[st.tplStack.length - 1] === st.braceDepth.v) {
        st.tplStack.pop()
        st.i = scanTemplateChunk(rawCode, st.i, st.out, st.braceDepth, st.tplStack)
        st.prevSig = '`'
      } else {
        st.prevSig = '}'
      }
      st.sawNewline = false
      continue
    }
    if (ch === '{') st.braceDepth.v += 1
    else if (ch === '(') st.parenDepth += 1
    else if (ch === ')') st.parenDepth = Math.max(0, st.parenDepth - 1)
    else if (ch === '[') st.bracketDepth += 1
    else if (ch === ']') st.bracketDepth = Math.max(0, st.bracketDepth - 1)

    const atTop =
      st.braceDepth.v === 0 &&
      st.parenDepth === 0 &&
      st.bracketDepth === 0 &&
      st.prevSig !== '.' &&
      (st.prevSig === '' || st.prevSig === ';' || st.prevSig === '}' || st.sawNewline)
    const rewritten = atTop ? tryRewriteTopLevelKeyword(rawCode, st.i) : undefined
    if (rewritten) {
      st.out.push(rewritten.replacement)
      st.prevSig = rewritten.prevSig
      st.sawNewline = false
      st.i = rewritten.nextPos
      continue
    }
    st.out.push(ch)
    st.prevSig = ch
    st.sawNewline = false
    st.i += 1
  }
  return st.out.join('')
}
