import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

function useImage(id: string) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    invoke<string | null>("image_data", { id }).then((s) => alive && setSrc(s));
    return () => {
      alive = false;
    };
  }, [id]);
  return src;
}

export function ImagePreview({ id }: { id: string }) {
  const src = useImage(id);
  return src ? <img className="detailImage" src={src} alt="" /> : <span className="imageLoading" />;
}

// Small inline thumbnail for image rows in the list, with what the image says
// beside it. Loads the full PNG data-URL per image row (no separate thumb size),
// which is fine at personal scale.
export function RowThumb({ id, caption }: { id: string; caption: string }) {
  const src = useImage(id);
  return (
    <span className="preview previewImg">
      {src && <img className="rowThumb" src={src} alt="" />}
      <span className="previewCaption">{caption}</span>
    </span>
  );
}
