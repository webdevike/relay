import '../chat/markdown/markdown.css'
import '../files/files.css'
import '../files/markdown/reading.css'
import {
  memo,
  useContext,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { CodeBlock } from '../chat/markdown/CodeBlock'
import { InLink, MarkdownMedia } from '../chat/markdown/MarkdownMedia'
import { Properties } from '../files/markdown/RenderedBlocks'
import { readingStyle } from '../files/markdown/reading-type'
import { openLink } from '../navigation/open-link'
import { openTargetOf } from '../navigation/open-target'
import { useSettings } from '../settings/settings-store'
import { useAppliedConfig } from '../theme/theme-config'

const PLUGINS = [remarkGfm]
const SCHEME = /^[a-z][a-z0-9+.-]*:/i
/** An inline code span that is an Eva path (`work/ecard/ENG-1/proof/a.png`): a Files link. */
const EVA_PATH = /^(?:\/Users\/[^/\s]+\/Eva\/)?(work\/\S+)$/

/** Relative `href` from the file at `from` (Eva-relative) as an Eva-relative path; null above Eva. */
export function resolvePath(from: string, href: string): string | null {
  let clean: string
  try {
    clean = decodeURI(href.split(/[?#]/)[0] ?? '')
  } catch {
    return null
  }
  if (clean === '') return null
  const parts = from.split('/').slice(0, -1)
  for (const p of clean.split('/')) {
    if (p === '' || p === '.') continue
    if (p !== '..') parts.push(p)
    else if (parts.pop() === undefined) return null
  }
  return parts.join('/')
}

/** Splits a leading `---` frontmatter block off the body. */
function splitFrontmatter(text: string): { front: string | null; body: string } {
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  return m ? { front: m[0].trimEnd(), body: text.slice(m[0].length) } : { front: null, body: text }
}

export interface VaultLinks {
  /** Eva's root (absolute), for images by path. */
  root: string
  /** The file shown, Eva-relative: relative links and images resolve from it. */
  file: string
  /** A link to `path` (Eva-relative): the vault opens it when it holds it; false sends it to Files. */
  open(path: string, e: MouseEvent): boolean
  /** A path outside the vault (Eva-relative, or absolute): shown in Files. */
  reveal(path: string): void
}

/** Inline code; one naming an Eva path (outside a link) opens it in Files. */
function CodeSpan({
  className,
  links,
  children,
}: {
  className: string | undefined
  links: RefObject<VaultLinks>
  children?: ReactNode
}) {
  const linked = useContext(InLink)
  const path = className || linked ? null : (EVA_PATH.exec(String(children))?.[1] ?? null)
  if (path === null) return <code className={className}>{children}</code>
  return (
    <a
      href={path}
      title={`Open ${path} in Files`}
      onClick={(e: MouseEvent) => {
        e.preventDefault()
        if (!links.current.open(path, e)) links.current.reveal(path)
      }}
    >
      <code>{children}</code>
    </a>
  )
}

/** Built once per document (stable component types keep images from reloading); links read live. */
function components(ref: RefObject<VaultLinks>): Components {
  const heading =
    (level: 1 | 2 | 3 | 4 | 5 | 6) =>
    ({ children }: { children?: ReactNode }) => {
      const H = `h${level}` as const
      return <H className={`eva-md-heading eva-md-h${level}`}>{children}</H>
    }
  return {
    h1: heading(1),
    h2: heading(2),
    h3: heading(3),
    h4: heading(4),
    h5: heading(5),
    h6: heading(6),
    pre: ({ node }: ExtraProps) => {
      const code = node?.children.find((c) => c.type === 'element' && c.tagName === 'code')
      const cls = code?.type === 'element' ? code.properties['className'] : undefined
      const lang = Array.isArray(cls)
        ? String(cls.find((c) => String(c).startsWith('language-')) ?? '').slice('language-'.length)
        : ''
      const text =
        code?.type === 'element'
          ? code.children.map((c) => (c.type === 'text' ? c.value : '')).join('')
          : ''
      return <CodeBlock lang={lang} code={text.replace(/\n$/, '')} />
    },
    a: ({ href, children }) => (
      <a
        href={href}
        title={href}
        onClick={(e: MouseEvent) => {
          e.preventDefault()
          if (!href || href.startsWith('#')) return
          if (SCHEME.test(href)) {
            openLink(href, { target: openTargetOf(e) })
            return
          }
          const links = ref.current
          if (href.startsWith('/')) {
            links.reveal(href)
            return
          }
          const path = resolvePath(links.file, href)
          if (path !== null && !links.open(path, e)) links.reveal(path)
        }}
      >
        <InLink.Provider value={true}>{children}</InLink.Provider>
      </a>
    ),
    code: ({ children, className }) => (
      <CodeSpan className={className} links={ref}>
        {children}
      </CodeSpan>
    ),
    table: ({ children }) => (
      <div className="eva-md-table">
        <table>{children}</table>
      </div>
    ),
    img: ({ src, alt, title }) => {
      if (typeof src !== 'string' || src === '') return null
      if (/^(https?:|data:|\/)/i.test(src))
        return <MarkdownMedia src={src} alt={alt ?? ''} title={title} />
      const path = resolvePath(ref.current.file, src)
      if (path === null) return null
      return <MarkdownMedia src={`${ref.current.root}/${path}`} alt={alt ?? ''} title={title} />
    },
  }
}

/**
 * A vault file's Markdown, rendered and never editable: the Files reading style's type (Settings >
 * Markdown style; Classic reads as Clean here), frontmatter as Files' property list, images inline
 * and relative links resolved from the file.
 */
export const VaultMarkdown = memo(function VaultMarkdown({
  text,
  links,
}: {
  text: string
  links: VaultLinks
}) {
  const { scale, fontFamily } = useAppliedConfig()
  const setting = useSettings((s) => s.markdown_style)
  const ref = useRef(links)
  ref.current = links
  const [parts] = useState(() => components(ref))
  const style = readingStyle(setting === 'classic' ? 'clean' : setting, scale, fontFamily)
  const { front, body } = splitFrontmatter(text)
  const vars: Record<string, string> = {}
  if (style) {
    vars['--md-body'] = `${style.fontSize}px`
    vars['--md-font'] = style.body
    vars['--md-headings'] = style.headings
    vars['--md-code'] = `${style.codeSize}px`
    vars['--md-leading'] = `${style.lineHeight}px`
    for (const [level, h] of style.levels) {
      vars[`--md-${level}`] = `${h.size}px`
      vars[`--md-${level}-weight`] = h.weight
    }
  }
  return (
    <div
      className="eva-vault-doc eva-md-prose"
      data-markdown-style={style?.name}
      style={vars as CSSProperties}
      data-testid="vault-doc"
    >
      {front !== null ? <Properties source={front} /> : null}
      <div className="eva-md">
        <ReactMarkdown remarkPlugins={PLUGINS} components={parts} skipHtml>
          {body}
        </ReactMarkdown>
      </div>
    </div>
  )
})
