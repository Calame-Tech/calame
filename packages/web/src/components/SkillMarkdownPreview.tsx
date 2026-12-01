// Safe Markdown preview of a skill's instructions (MCP Skills V1).
//
// - Raw HTML in the Markdown is never interpreted: react-markdown is used
//   without `rehype-raw`, and `skipHtml` drops HTML nodes entirely.
// - Links keep only http(s) / mailto / relative / anchor targets; any other
//   scheme (javascript:, data:, vbscript:, file:…) is removed. Links open in a
//   new tab with `noopener noreferrer nofollow`.
// - Images are never loaded (no remote fetch from a draft): their alt text is
//   shown instead.

import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const SAFE_URL = /^(https?:|mailto:)/i;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Keep safe link targets only; everything else becomes an empty (inert) URL. */
export function safeSkillUrl(url: string): string {
  // Strip control characters and whitespace browsers ignore inside schemes.
  // eslint-disable-next-line no-control-regex
  const value = url.replace(/[\u0000- \u007f]+/g, '');
  if (SAFE_URL.test(value)) return url;
  if (!HAS_SCHEME.test(value) && !value.startsWith('//')) return url;
  return '';
}

export default function SkillMarkdownPreview({ content }: { content: string }) {
  return (
    <div
      className="rounded-lg border border-gray-700 bg-gray-900/40 px-3 py-2 text-xs text-gray-300 space-y-2 break-words"
      data-testid="skill-preview"
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={safeSkillUrl}
        components={{
          a: ({ href, children }: { href?: string; children?: ReactNode }) =>
            href ? (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="text-os-400 underline"
              >
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          img: ({ alt }: { alt?: string }) => <span>{alt ? `[${alt}]` : ''}</span>,
          h1: ({ children }: { children?: ReactNode }) => (
            <h4 className="text-sm font-semibold text-gray-100">{children}</h4>
          ),
          h2: ({ children }: { children?: ReactNode }) => (
            <h5 className="text-xs font-semibold text-gray-100">{children}</h5>
          ),
          ul: ({ children }: { children?: ReactNode }) => (
            <ul className="list-disc list-inside space-y-0.5">{children}</ul>
          ),
          ol: ({ children }: { children?: ReactNode }) => (
            <ol className="list-decimal list-inside space-y-0.5">{children}</ol>
          ),
          code: ({ children }: { children?: ReactNode }) => (
            <code className="bg-gray-800 px-1 rounded font-mono">{children}</code>
          ),
          pre: ({ children }: { children?: ReactNode }) => (
            <pre className="bg-gray-900 rounded p-2 overflow-x-auto font-mono">{children}</pre>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
