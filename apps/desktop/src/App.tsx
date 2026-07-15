import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

interface Item {
  id: string;
  content_hash: string;
  kind: "text" | "url" | "image";
  preview_text: string;
  plain_text: string | null;
  has_image: boolean;
  source_app: string | null;
  is_favorite: boolean;
  is_sensitive: boolean;
  created_at: number;
  updated_at: number;
}

type Filter = "all" | "text" | "url" | "image" | "favorite";

const KIND_ICON: Record<Item["kind"], string> = {
  text: "¶",
  url: "↗",
  image: "▦",
};

function relTime(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function App() {
  const [items, setItems] = useState<Item[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  async function refresh() {
    setItems(await invoke<Item[]>("list_items", { limit: 200 }));
  }

  useEffect(() => {
    refresh();
    const un = listen("clip-added", () => refresh());
    return () => {
      un.then((f) => f());
    };
  }, []);

  // ponytail: client-side filter over already-loaded rows. Real FTS5 search is
  // phase 3; swap this for a backend search command then.
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      if (filter === "favorite" && !it.is_favorite) return false;
      if (filter !== "all" && filter !== "favorite" && it.kind !== filter) return false;
      if (!q) return true;
      return (
        it.preview_text.toLowerCase().includes(q) ||
        (it.plain_text?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [items, query, filter]);

  useEffect(() => {
    if (selected >= visible.length) setSelected(Math.max(0, visible.length - 1));
  }, [visible.length, selected]);

  async function copy(id: string) {
    try {
      await invoke("copy_item", { id });
    } catch {
      /* images have no text payload yet */
    }
  }
  async function del(id: string) {
    await invoke("delete_item", { id });
    refresh();
  }
  async function star(id: string) {
    await invoke("toggle_favorite", { id });
    refresh();
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => Math.min(visible.length - 1, s + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => Math.max(0, s - 1));
    } else if (e.key === "Enter") {
      const it = visible[selected];
      if (it) copy(it.id);
    } else if ((e.key === "Delete" || e.key === "Backspace") && e.metaKey) {
      const it = visible[selected];
      if (it) del(it.id);
    }
  }

  const filters: Filter[] = ["all", "text", "url", "image", "favorite"];

  return (
    <div className="app" onKeyDown={onKeyDown}>
      <header className="header">
        <span className="brand">Movo</span>
        <span className="count">{visible.length} items</span>
      </header>
      <input
        ref={searchRef}
        className="search"
        autoFocus
        placeholder="Search clipboard history…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="filters">
        {filters.map((f) => (
          <button
            key={f}
            className={filter === f ? "chip active" : "chip"}
            onClick={() => setFilter(f)}
          >
            {f}
          </button>
        ))}
      </div>
      <ul className="list">
        {visible.length === 0 && <li className="empty">No items</li>}
        {visible.map((it, i) => (
          <li
            key={it.id}
            className={i === selected ? "row selected" : "row"}
            onMouseEnter={() => setSelected(i)}
            onClick={() => copy(it.id)}
          >
            <span className="kind">{it.is_sensitive ? "🔒" : KIND_ICON[it.kind]}</span>
            <span className="preview">
              {it.has_image ? <ImagePreview id={it.id} /> : it.preview_text}
            </span>
            <span className="meta">{relTime(it.updated_at)}</span>
            <button
              className={it.is_favorite ? "act fav" : "act"}
              title="favorite"
              onClick={(e) => {
                e.stopPropagation();
                star(it.id);
              }}
            >
              {it.is_favorite ? "★" : "☆"}
            </button>
            <button
              className="act"
              title="delete"
              onClick={(e) => {
                e.stopPropagation();
                del(it.id);
              }}
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
      <footer className="hints">
        <span><kbd>↑↓</kbd> move</span>
        <span><kbd>Enter</kbd> copy</span>
        <span><kbd>⌘⌫</kbd> delete</span>
      </footer>
    </div>
  );
}

function ImagePreview({ id }: { id: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    invoke<string | null>("image_data", { id }).then(setSrc);
  }, [id]);
  return src ? <img className="thumb" src={src} alt="" /> : <span>image…</span>;
}
