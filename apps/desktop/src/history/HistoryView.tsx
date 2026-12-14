import { useEffect, useRef, type DragEvent, type MouseEvent, type RefObject } from "react";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { Files, Image as ImageIcon, Link2, Lock, Pin, Plus, Search, Type, X } from "lucide-react";
import { Button } from "../components/arc/button/button";
import SegmentedControl from "../components/arc/segmented-control/segmented-control";
import { Input } from "../components/arc/input/input";
import { Select } from "../components/arc/select/select";
import { motionTokens } from "../components/arc/motion-tokens";
import type { Key, Tr } from "../i18n";
import { relTime } from "../lib/format";
import type { Filter, Item } from "../lib/types";
import { IconButton } from "../ui/IconButton";
import { Detail, type ItemActions } from "./Detail";
import { RowThumb } from "./images";
import { MultiPanel } from "./MultiPanel";

const FILTERS: Filter[] = ["all", "text", "url", "image", "files", "favorite", "key", "password"];
const FILTER_LABEL: Record<Filter, Key> = {
  all: "filter_all",
  text: "filter_text",
  url: "filter_url",
  image: "filter_image",
  files: "filter_files",
  favorite: "filter_favorite",
  key: "filter_key",
  password: "filter_password",
};

function KindIcon({ item }: { item: Item }) {
  const p = { size: 15, strokeWidth: 1.75, className: "kicon", "aria-hidden": true } as const;
  if (item.is_sensitive) return <Lock {...p} />;
  if (item.kind === "url") return <Link2 {...p} />;
  if (item.kind === "image") return <ImageIcon {...p} />;
  if (item.kind === "files") return <Files {...p} />;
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
  phase,
  resultsReady,
  pasteBusy,
  query,
  filter,
  source,
  sources,
  platform,
  searchRef,
  onQuery,
  onClearSearch,
  onRetry,
  onFilter,
  onSource,
  onPick,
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
  phase: Phase;
  resultsReady: boolean;
  pasteBusy: boolean;
  query: string;
  filter: Filter;
  source: string;
  sources: { value: string; label: string }[];
  platform: "mac" | "pc";
  searchRef: RefObject<HTMLInputElement | null>;
  onQuery: (q: string) => void;
  onClearSearch: () => void;
  onRetry: () => void;
  onFilter: (f: Filter) => void;
  onSource: (s: string) => void;
  onPick: (i: number) => void;
  onRowClick: (i: number, e: MouseEvent) => void;
  onDragItem: (it: Item, e: DragEvent) => void;
  onNewSnippet: () => void;
  actions: ItemActions;
  multi: MultiActions;
}) {
  const reduce = useReducedMotion();
  const listRef = useRef<HTMLUListElement>(null);

  // Keyboard moves keep the cursor row in view.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[data-cursor="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const markedItems = items.filter((it) => marked.has(it.id));
  const cursor = items[selected];
  // Why the list is empty decides what to tell the user to do next.
  const emptyKey: Key = query.trim() ? "empty_search" : filter !== "all" || source !== "all" ? "empty_filter" : "empty";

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
          {sources.length > 1 && (
            <div className="rowSelect sourceSelect" data-testid="source-filter">
              <Select label={tr("source_label")} value={source} options={sources} onValueChange={onSource} />
            </div>
          )}
        </div>
        <div className="filterBar" role="toolbar" aria-label={tr("nav_history")}>
          <SegmentedControl
            className="filterControl"
            label={tr("filter_label")}
            options={FILTERS.map((f) => ({ value: f, label: tr(FILTER_LABEL[f]) }))}
            value={filter}
            onValueChange={(v) => onFilter(v as Filter)}
          />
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
            {phase === "ready" && items.length === 0 && (
              <li className="empty" role="status">
                {tr(emptyKey)}
              </li>
            )}
            {phase !== "error" && items.map((it, i) => {
              const isMarked = marked.has(it.id);
              return (
                <li
                  key={it.id}
                  id={`clip-${it.id}`}
                  className="row"
                  role="option"
                  aria-selected={marked.size > 0 ? isMarked : i === selected}
                  data-cursor={i === selected}
                  data-marked={isMarked || undefined}
                  draggable
                  onDragStart={(e) => onDragItem(it, e)}
                  onMouseEnter={() => onPick(i)}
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
                      transition={reduce ? { duration: 0 } : motionTokens.spring.morph}
                    />
                  )}
                  <span className="idx" data-hot={i < 9 || undefined}>
                    {i + 1}
                  </span>
                  <span className="kind">
                    <KindIcon item={it} />
                  </span>
                  {it.has_image ? (
                    <RowThumb id={it.id} label={tr("kind_image")} />
                  ) : (
                    <span className="preview">{it.preview_text}</span>
                  )}
                  {it.label && <span className="rowLabel">{it.label}</span>}
                  {it.is_pinned && <Pin size={12} strokeWidth={1.75} className="pinDot" aria-label={tr("pin")} />}
                  <span className="meta">{relTime(it.updated_at)}</span>
                </li>
              );
            })}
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
          <Detail item={phase === "error" ? undefined : cursor} tr={tr} actions={actions} pasteBusy={pasteBusy} platform={platform} />
        )}
      </section>
    </div>
  );
}
