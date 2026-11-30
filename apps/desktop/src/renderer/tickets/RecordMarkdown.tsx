import '../chat/markdown/markdown.css'
import { createContext, memo, useContext, type ReactNode } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { isLocalRecordMedia, recordWebLink } from '@relay/protocol/record-media'
import { MarkdownMedia } from '../chat/markdown/MarkdownMedia'
import { MENTION_SCHEME } from '../chat/markdown/Markdown'
import { openLink } from '../navigation/open-link'
import { openTargetOf } from '../navigation/open-target'
import type { Place } from '@evaos/shell-core'
import { openPlaceAt } from '../navigation/open-in-app'

export const RecordLinkContext = createContext<((url: string) => Place | null) | null>(null)

const PLUGINS = [remarkGfm]

function WebLink({ url, children }: { url: string; children: ReactNode }) {
  const resolve = useContext(RecordLinkContext)
  return (
    <a
      href={url}
      title={url}
      referrerPolicy="no-referrer"
      onClick={(event) => {
        event.preventDefault()
        const target = openTargetOf(event)
        const place = target === 'external' ? null : resolve?.(url)
        if (place) openPlaceAt(place, target)
        else openLink(url, { target })
      }}
    >
      {children}
    </a>
  )
}

function AttachmentUnavailable({ title }: { title: string }) {
  return (
    <span className="eva-md-video-error" data-testid="record-media-unavailable">
      {title ? `${title}: attachment unavailable` : 'Attachment unavailable'}
    </span>
  )
}

/** An attachment returned by the parent record, never an arbitrary file or embedded remote URL. */
export function RecordAttachment({ title, url }: { title: string; url: string }) {
  if (isLocalRecordMedia(url)) {
    return <MarkdownMedia key={url} src={url} alt={title} />
  }
  const link = recordWebLink(url)
  return link === null ? (
    <AttachmentUnavailable title={title} />
  ) : (
    <WebLink url={link}>{title}</WebLink>
  )
}

const components: Components = {
  a: ({ href, children, node }) => {
    if (href?.startsWith(MENTION_SCHEME)) {
      return (
        <span className="eva-md-mention" data-color={href.slice(MENTION_SCHEME.length)}>
          {children}
        </span>
      )
    }
    // A linked screenshot opens the viewer. Never put a media button inside an anchor.
    if (node?.children.some((child) => child.type === 'element' && child.tagName === 'img'))
      return <>{children}</>
    const url = href ? recordWebLink(href) : null
    return url === null ? <span>{children}</span> : <WebLink url={url}>{children}</WebLink>
  },
  img: ({ src, alt, title }) =>
    typeof src === 'string' && isLocalRecordMedia(src) ? (
      <MarkdownMedia key={src} src={src} alt={alt ?? ''} title={title} />
    ) : (
      <AttachmentUnavailable title={alt ?? ''} />
    ),
  table: ({ children }) => (
    <div className="eva-md-table">
      <table>{children}</table>
    </div>
  ),
}

/** Provider-authored Markdown is read-only: no HTML, code widgets, local file links or remote embeds. */
export const RecordMarkdown = memo(function RecordMarkdown({ text }: { text: string }) {
  return (
    <div className="eva-md">
      <ReactMarkdown
        remarkPlugins={PLUGINS}
        components={components}
        urlTransform={(url) => (url.startsWith(MENTION_SCHEME) ? url : defaultUrlTransform(url))}
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})
