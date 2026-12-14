const isIdentChar = (ch: string | undefined): boolean => Boolean(ch && /[A-Za-z0-9_$]/.test(ch))

const REGEX_PRECEDERS = new Set([
  '', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>'
])

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with'])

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

const REGEX_PRECEDER_KEYWORDS = new Set([
  'return', 'throw', 'case', 'default', 'in', 'of', 'typeof', 'void', 'delete', 'yield', 'await', 'else', 'do', 'new'
])

const rewriteStaticImport = (rawStmt: string): string => {
  const cleaned = stripCommentsInStmt(rawStmt).trim().replace(/;$/, '').trim()
  const compact = cleaned.replace(/\s+/g, ' ')
  if (/^import\s+type\b/.test(cleaned)) return ''
  const match = /^import\s+([\s\S]+?)\s+from\s*([\x27\x22])([^\x27\x22]+)\2$/.exec(cleaned)
  if (!match?.[1] || !match[3] || (match[3] !== '@corgelabs/corge' && match[3] !== 'corge')) {
    throw new Error(`Unsupported import in Code Mode sandbox: "${compact}". Only '@corgelabs/corge' is available.`)
  }
  return rewriteCorgeImportClause(match[1], compact)
}

const tryRewriteTopLevelKeyword = (
  src: string,
  pos: number
): { replacement: string; nextPos: number; prevSig: string; prevWord?: string } | undefined => {
  if (src.startsWith('import', pos) && !isIdentChar(src[pos - 1]) && !isIdentChar(src[pos + 6])) {
    const nextCh = src[skipWsAndComments(src, pos + 6)]
    if (nextCh === '(' || nextCh === '.') return undefined
    const end = findStaticImportEnd(src, pos)
    return { replacement: rewriteStaticImport(src.slice(pos, end)), nextPos: end, prevSig: ';' }
  }
  if (src.startsWith('export', pos) && !isIdentChar(src[pos - 1]) && !isIdentChar(src[pos + 6])) {
    const defStart = skipWsAndComments(src, pos + 6)
    if (src.startsWith('default', defStart) && !isIdentChar(src[defStart + 7])) {
      return { replacement: 'return ', nextPos: skipWsAndComments(src, defStart + 7), prevSig: 'r', prevWord: 'return' }
    }
  }
  return undefined
}

interface ScanState {
  out: string[]
  braceDepth: { v: number }
  tplStack: number[]
  parenStack: boolean[]
  bracketDepth: number
  prevSig: string
  prevWord: string
  afterControlParen: boolean
  sawNewline: boolean
  i: number
}

const advanceLexicalToken = (src: string, st: ScanState): boolean => {
  const ch = src[st.i]!
  if (ch === "'" || ch === '"') {
    const end = scanQuotedString(src, st.i)
    st.out.push(src.slice(st.i, end))
    st.prevSig = ch
    st.prevWord = ''
    st.sawNewline = false
    st.i = end
    return true
  }
  if (ch === '`') {
    st.out.push('`')
    const prevTplLen = st.tplStack.length
    st.i = scanTemplateChunk(src, st.i + 1, st.out, st.braceDepth, st.tplStack)
    st.prevSig = st.tplStack.length > prevTplLen ? '{' : '`'
    st.prevWord = ''
    st.sawNewline = false
    return true
  }
  if (ch === '/' && (src[st.i + 1] === '/' || src[st.i + 1] === '*')) {
    const end = scanComment(src, st.i)
    const commentText = src.slice(st.i, end)
    st.out.push(commentText)
    if (commentText.includes('\n') || commentText.includes('\r')) st.sawNewline = true
    st.i = end
    return true
  }
  if (ch === '/' && (REGEX_PRECEDERS.has(st.prevSig) || REGEX_PRECEDER_KEYWORDS.has(st.prevWord) || st.afterControlParen)) {
    const end = scanRegexLiteral(src, st.i)
    if (end !== -1) {
      st.out.push(src.slice(st.i, end))
      st.prevSig = '/'
      st.prevWord = ''
      st.afterControlParen = false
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

const makeSyntaxError = (msg: string): Error =>
  Object.assign(new Error(`Code Mode syntax error: ${msg}`), { code: 'CODE_EXECUTION_ERROR', status: 400 })

const consumeClosingBrace = (rawCode: string, st: ScanState): void => {
  if (st.braceDepth.v === 0) throw makeSyntaxError('Unexpected "}"')
  st.out.push('}')
  st.braceDepth.v -= 1
  st.i += 1
  if (st.tplStack.length > 0 && st.tplStack[st.tplStack.length - 1] === st.braceDepth.v) {
    st.tplStack.pop()
    const prevTplLen = st.tplStack.length
    st.i = scanTemplateChunk(rawCode, st.i, st.out, st.braceDepth, st.tplStack)
    st.prevSig = st.tplStack.length > prevTplLen ? '{' : '`'
  } else {
    st.prevSig = '}'
  }
  st.prevWord = ''
  st.afterControlParen = false
  st.sawNewline = false
}

const trackDelimiter = (ch: string, st: ScanState): void => {
  if (ch === '{') st.braceDepth.v += 1
  else if (ch === '(') st.parenStack.push(CONTROL_PAREN_KEYWORDS.has(st.prevWord))
  else if (ch === ')') {
    if (st.parenStack.length === 0) throw makeSyntaxError('Unexpected ")"')
    st.afterControlParen = st.parenStack.pop() ?? false
  } else if (ch === '[') st.bracketDepth += 1
  else if (ch === ']') {
    if (st.bracketDepth === 0) throw makeSyntaxError('Unexpected "]"')
    st.bracketDepth -= 1
  }
  if (ch !== ')') st.afterControlParen = false
}

/**
 * Normalizes virtual `@corgelabs/corge` imports and top-level `export default` into an async function body.
 * Tracks strings, template literals, comments, regexes, and balanced delimiters; rejects any other static `import` fail-closed.
 */
export const prepareSandboxSource = (rawCode: string): string => {
  const st: ScanState = {
    out: [],
    braceDepth: { v: 0 },
    tplStack: [],
    parenStack: [],
    bracketDepth: 0,
    prevSig: '',
    prevWord: '',
    afterControlParen: false,
    sawNewline: false,
    i: 0
  }

  while (st.i < rawCode.length) {
    if (advanceLexicalToken(rawCode, st)) continue
    const ch = rawCode[st.i]!
    if (ch === '}') {
      consumeClosingBrace(rawCode, st)
      continue
    }
    trackDelimiter(ch, st)

    const atTop =
      st.braceDepth.v === 0 &&
      st.parenStack.length === 0 &&
      st.bracketDepth === 0 &&
      st.prevSig !== '.' &&
      (st.prevSig === '' || st.prevSig === ';' || st.prevSig === '}' || st.sawNewline)
    const rewritten = atTop ? tryRewriteTopLevelKeyword(rawCode, st.i) : undefined
    if (rewritten) {
      st.out.push(rewritten.replacement)
      st.prevSig = rewritten.prevSig
      st.prevWord = rewritten.prevWord ?? ''
      st.sawNewline = false
      st.i = rewritten.nextPos
      continue
    }
    if (isIdentChar(ch)) {
      let end = st.i + 1
      while (end < rawCode.length && isIdentChar(rawCode[end])) end += 1
      const word = rawCode.slice(st.i, end)
      st.out.push(word)
      st.prevSig = word[word.length - 1]!
      st.prevWord = word
      st.sawNewline = false
      st.i = end
      continue
    }
    st.out.push(ch)
    st.prevSig = ch
    st.prevWord = ''
    st.sawNewline = false
    st.i += 1
  }
  if (st.braceDepth.v !== 0 || st.parenStack.length !== 0 || st.bracketDepth !== 0 || st.tplStack.length !== 0) {
    throw makeSyntaxError('Unclosed delimiter in Code Mode source')
  }
  return st.out.join('')
}
