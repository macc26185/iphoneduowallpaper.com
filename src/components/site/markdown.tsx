/* eslint-disable @next/next/no-img-element -- article images come from R2 or trusted editors */
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { headingId } from "@/lib/utils";

function textOf(children: React.ReactNode): string {
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(textOf).join("");
  if (children && typeof children === "object" && "props" in children) {
    return textOf((children as { props: { children?: React.ReactNode } }).props.children);
  }
  return "";
}

/** Safe Markdown renderer (raw HTML is not allowed). */
export function Markdown({ content }: { content: string }) {
  return (
    <div className="prose-apple">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          // "noopener" alone closes the tabnabbing hole; "noreferrer" also stripped the Referer header,
          // which hid every outbound click from the site being linked to. Links stay followed.
          a: ({ href = "", children }) =>
            href.startsWith("/") || href.startsWith("#") ? (
              <Link href={href}>{children}</Link>
            ) : (
              <a href={href} target="_blank" rel="noopener">
                {children}
              </a>
            ),
          h2: ({ children }) => <h2 id={headingId(textOf(children))}>{children}</h2>,
          h3: ({ children }) => <h3 id={headingId(textOf(children))}>{children}</h3>,
          table: ({ children }) => (
            <div className="overflow-x-auto rounded-2xl border border-line">
              <table>{children}</table>
            </div>
          ),
          img: ({ src, alt }) => (
            <img src={typeof src === "string" ? src : ""} alt={alt ?? ""} loading="lazy" decoding="async" />
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
