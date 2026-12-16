import { Fragment } from "react";

/** Past this length the text is shown as is: marking it would stall typing. */
const MAX_MARKED = 50_000;

/** The words of a search, longest first so a longer match wins over its prefix. */
export function searchTerms(query: string): string[] {
  return [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
}

/** Text with each search word marked, ignoring case. */
export function Highlight({ text, terms }: { text: string; terms: string[] }) {
  if (terms.length === 0 || text.length > MAX_MARKED) return <>{text}</>;
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  const parts = text.split(re);
  return (
    <>
      {parts.map((part, i) => (i % 2 === 1 ? <mark key={i}>{part}</mark> : <Fragment key={i}>{part}</Fragment>))}
    </>
  );
}
