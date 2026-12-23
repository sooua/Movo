import { Fragment, useEffect, useRef, type DragEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { CalendarDays, Check, Files, Image as ImageIcon, Link2, Lock, Pin, Plus, Search, Star, Type, X } from "lucide-react";
import { Button } from "../components/arc/button/button";
import SegmentedControl from "../components/arc/segmented-control/segmented-control";
import { Input } from "../components/arc/input/input";
import { Select } from "../components/arc/select/select";
import { motionTokens } from "../components/arc/motion-tokens";
import type { Key, Tr } from "../i18n";
import { clockTime, daysAgo, relTime } from "../lib/format";
import { colorOf, imageCaption, maskSecret } from "../lib/smart";
import type { Filter, Item, Since } from "../lib/types";
import { IconButton } from "../ui/IconButton";
import { Detail, type ItemActions } from "./Detail";
import { Highlight, searchTerms } from "./Highlight";
import { RowThumb } from "./images";
import { MultiPanel } from "./MultiPanel";

const FILTERS: Filter[] = ["all", "text", "url", "image", "files", "sensitive"];
const FILTER_LABEL: Record<Filter, Key> = {
  all: "filter_all",
  text: "filter_text",
  url: "filter_url",
  image: "filter_image",
  files: "filter_files",
  sensitive: "filter_sensitive",
};

const SINCE_LABEL: Record<Since, Key> = {
  any: "since_any",
  today: "section_today",
  week: "since_week",
  month: "since_month",
};

type Section = "section_pinned" | "section_favorites" | "section_today" | "rel_yesterday" | "section_earlier";

/** Where a row sits in the unsearched list, which is ordered pins, favorites, then newest first. */
function sectionOf(it: Item): Section {
  if (it.is_pinned) return "section_pinned";
  if (it.is_favorite) return "section_favorites";
  const days = daysAgo(it.updated_at);
  return days <= 0 ? "section_today" : days === 1 ? "rel_yesterday" : "section_earlier";
}

/** The row text: secrets stay masked on screen, images say what they show. */
function rowText(it: Item): string {
  if (it.is_sensitive) return maskSecret(it.preview_text, it.secret_kind);
  return it.preview_text;
}

function KindIcon({ item }: { item: Item }) {
  const p = { size: 15, strokeWidth: 1.75, className: "kicon", "aria-hidden": true } as const;
  if (item.is_sensitive) return <Lock {...p} />;
  if (item.kind === "url") return <Link2 {...p} />;
  if (item.kind === "image") return <ImageIcon {...p} />;
  if (item.kind === "files") return <Files {...p} />;
  const color = colorOf(item.preview_text);
  if (color) return <span className="swatch" style={{ background: color }} aria-hidden="true" />;
  return <Type {...p} />;
}

/** Where the list is: still loading, showing results, or the search failed. */
export type Phase = "loading" | "ready" | "error";

export interface MultiActions {
  queue: () => void;
  mergePaste: () => void;
  mergeCopy: () => void;
  del: () => void;
  clear: () => void;
}

export function HistoryView({
  tr,
  items,
  selected,
  marked,
  leaving,
  phase,
  resultsReady,
  pasteBusy,
  query,
  filter,
  favOnly,
  source,
  sources,
  since,
  platform,
  searchRef,
  hasMore,
  moreFailed,
  summon,
  onQuery,
  onClearSearch,
  onRetry,
  onFilter,
  onFavOnly,
  onSource,
  onSince,
  onClearFilters,
  onLoadMore,
  onRowClick,
  onDragItem,
  onNewSnippet,
  actions,
  multi,
}: {
  tr: Tr;
  items: Item[];
  selected: number;
  marked: Set<string>;
  /** Rows being deleted, folding away. */
  leaving: Set<string>;
  phase: Phase;
  resultsReady: boolean;
  pasteBusy: boolean;
  query: string;
  filter: Filter;
  favOnly: boolean;
  source: string;
  sources: { value: string; label: string; icon?: ReactNode }[];
  since: Since;
  platform: "mac" | "pc";
  searchRef: RefObject<HTMLInputElement | null>;
  /** The list was cut at the fetch limit; scrolling to the end fetches more. */
  hasMore: boolean;
  /** The next page failed to load; offer a retry after the last row. */
  moreFailed: boolean;
  /** Changes each time the window is shown or hidden. */
  summon: number;
  onQuery: (q: string) => void;
  onClearSearch: () => void;
  onRetry: () => void;
  onFilter: (f: Filter) => void;
  onFavOnly: (on: boolean) => void;
  onSource: (s: string) => void;
  onSince: (s: Since) => void;
  onClearFilters: () => void;
  onLoadMore: () => void;
  onRowClick: (i: number, e: MouseEvent) => void;
  onDragItem: (it: Item, e: DragEvent) => void;
  onNewSnippet: () => void;
  actions: ItemActions;
  multi: MultiActions;
}) {
  const reduce = useReducedMotion();
  const listRef = useRef<HTMLUListElement>(null);
  const moreRef = useRef<HTMLLIElement>(null);

  // Reaching the end of a cut list fetches the next page.
  useEffect(() => {
    const el = moreRef.current;
    if (!hasMore || !el) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && onLoadMore(), {
      root: listRef.current,
      rootMargin: "200px",
    });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, items.length, onLoadMore]);

  // Keyboard moves keep the cursor row in view.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[data-cursor="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  // Under a "Yesterday" heading, the time of day says more than the word again.
  const when = (it: Item, headed: boolean) => {
    const ago = relTime(it.updated_at, tr);
    return headed && ago === tr("rel_yesterday") ? clockTime(it.updated_at, tr) : ago;
  };

  const terms = searchTerms(query);
  // Search results are ranked, not dated, so only the plain list gets headings,
  // and only when there is more than one section to tell apart.
  const sections = terms.length ? null : items.map(sectionOf);
  const showSections = !!sections && new Set(sections).size > 1;

  const markedItems = items.filter((it) => marked.has(it.id));
  const cursor = items[selected];
  // Why the list is empty decides what to tell the user to do next.
  const filtered = filter !== "all" || favOnly || source !== "all" || since !== "any";
  const emptyKey: Key = query.trim() ? "empty_search" : filtered ? "empty_filter" : "empty";

  return (
    <div className="history">
      <section className="historyList" aria-label={tr("nav_history")}>
        <div className="searchRow">
          <div className="searchField">
            <Search size={15} strokeWidth={1.75} className="searchIcon" aria-hidden="true" />
            <Input
              ref={searchRef}
              label={tr("search")}
              className="searchInput"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={resultsReady}
              aria-controls="history-list"
              aria-activedescendant={cursor ? `clip-${cursor.id}` : undefined}
              autoFocus
              placeholder={tr("search")}
              value={query}
              onChange={(e) => onQuery(e.target.value)}
              data-testid="search"
            />
            {query.length > 0 && (
              <IconButton
                label={tr("clear_search")}
                className="searchClear"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onClearSearch}
              >
                <X size={14} strokeWidth={1.75} aria-hidden="true" />
              </IconButton>
            )}
          </div>
          {/* Only the icon until a range is picked. */}
          <div className="rowSelect dateSelect" data-any={since === "any" || undefined} data-testid="date-filter">
            <Select
              label={tr("since_label")}
              value={since}
              options={(Object.keys(SINCE_LABEL) as Since[]).map((s) => ({
                value: s,
                label: tr(SINCE_LABEL[s]),
                icon: s === "any" ? <CalendarDays size={16} strokeWidth={1.75} /> : undefined,
              }))}
              onValueChange={(v) => onSince(v as Since)}
            />
          </div>
          {sources.length > 1 && (
            <div className="rowSelect sourceSelect" data-testid="source-filter">
              <Select label={tr("source_label")} value={source} options={sources} onValueChange={onSource} />
            </div>
          )}
        </div>
        <div className="filterBar" role="toolbar" aria-label={tr("nav_history")}>
          <SegmentedControl
            className="filterControl"
            fullWidth
            label={tr("filter_label")}
            options={FILTERS.map((f) => ({ value: f, label: tr(FILTER_LABEL[f]) }))}
            value={filter}
            onValueChange={(v) => onFilter(v as Filter)}
          />
          <IconButton
            label={tr("favorites_only")}
            variant={favOnly ? "secondary" : "ghost"}
            aria-pressed={favOnly}
            onClick={() => onFavOnly(!favOnly)}
            data-testid="favorites-only"
          >
            <Star size={16} strokeWidth={1.75} fill={favOnly ? "currentColor" : "none"} aria-hidden="true" />
          </IconButton>
          <IconButton label={tr("new_snippet")} variant="secondary" onClick={onNewSnippet} data-testid="new-snippet">
            <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
        </div>
        <LayoutGroup id="history">
          <motion.ul
            ref={listRef}
            id="history-list"
            layoutScroll
            className="list"
            role="listbox"
            aria-multiselectable="true"
            aria-label={tr("nav_history")}
            aria-busy={!resultsReady && phase !== "error"}
            data-stale={!resultsReady || undefined}
          >
            {phase === "error" && (
              <li className="empty" role="alert">
                <span>{tr("search_failed")}</span>
                <Button variant="secondary" size="sm" onClick={onRetry}>
                  {tr("retry")}
                </Button>
              </li>
            )}
            {phase === "loading" && items.length === 0 && (
              <li className="empty" role="status">
                {tr("loading")}
              </li>
            )}
            {phase === "ready" && resultsReady && items.length === 0 && (
              <li className="empty" role="status">
                <span>{tr(emptyKey)}</span>
                {filtered && (
                  <Button variant="secondary" size="sm" onClick={onClearFilters} data-testid="clear-filters">
                    {tr("clear_filters")}
                  </Button>
                )}
              </li>
            )}
            {phase !== "error" && items.map((it, i) => {
              const isMarked = marked.has(it.id);
              const heading = showSections && sections![i] !== sections![i - 1] ? sections![i] : null;
              return (
                <Fragment key={it.id}>
                {heading && (
                  <li className="listSection" role="presentation">
                    {tr(heading)}
                  </li>
                )}
                <li
                  id={`clip-${it.id}`}
                  className="row"
                  role="option"
                  aria-selected={marked.size > 0 ? isMarked : i === selected}
                  data-cursor={i === selected}
                  data-marked={isMarked || undefined}
                  data-leaving={leaving.has(it.id) || undefined}
                  draggable
                  onDragStart={(e) => onDragItem(it, e)}
                  onMouseDown={(e) => {
                    // Keep Shift-click from selecting text across rows.
                    if (e.shiftKey) e.preventDefault();
                  }}
                  onClick={(e) => onRowClick(i, e)}
                  onDoubleClick={() => actions.paste(it)}
                >
                  {i === selected && (
                    <motion.span
                      layoutId="history-selection"
                      className="rowHighlight"
                      aria-hidden="true"
                      // Quick enough to keep up with a held arrow key.
                      transition={reduce ? { duration: 0 } : { duration: motionTokens.duration.instant, ease: [...motionTokens.ease.enter] }}
                    />
                  )}
                  <span className="idx">{isMarked ? <Check size={13} strokeWidth={2.25} aria-hidden="true" /> : i < 9 ? i + 1 : null}</span>
                  <span className="kind">
                    <KindIcon item={it} />
                  </span>
                  {it.has_image ? (
                    <RowThumb id={it.id} caption={imageCaption(it, tr("kind_image"))} />
                  ) : (
                    <span className="preview">
                      <Highlight text={rowText(it)} terms={it.is_sensitive ? [] : terms} />
                    </span>
                  )}
                  {it.label && <span className="rowLabel"><Highlight text={it.label} terms={terms} /></span>}
                  {it.is_pinned && <Pin size={12} strokeWidth={1.75} className="pinDot" aria-label={tr("pin")} />}
                  <span className="meta">{when(it, showSections && sections![i] === "rel_yesterday")}</span>
                </li>
                </Fragment>
              );
            })}
            {hasMore && phase === "ready" && <li ref={moreRef} className="listMore" role="presentation" />}
            {moreFailed && resultsReady && (
              <li className="empty" role="alert">
                <span>{tr("more_failed")}</span>
                <Button variant="secondary" size="sm" onClick={onRetry}>
                  {tr("retry")}
                </Button>
              </li>
            )}
          </motion.ul>
        </LayoutGroup>
      </section>
      <section className="historyDetail" aria-label={tr("empty_detail")}>
        {markedItems.length > 1 ? (
          <MultiPanel
            tr={tr}
            items={markedItems}
            platform={platform}
            onQueue={multi.queue}
            onMergePaste={multi.mergePaste}
            onMergeCopy={multi.mergeCopy}
            onDelete={multi.del}
            onClear={multi.clear}
          />
        ) : (
          <Detail item={phase === "error" ? undefined : cursor} hint={items.length > 0} summon={summon} tr={tr} actions={actions} pasteBusy={pasteBusy} platform={platform} terms={terms} />
        )}
      </section>
    </div>
  );
}
