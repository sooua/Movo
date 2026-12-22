export interface Item {
  id: string;
  content_hash: string;
  kind: "text" | "url" | "image" | "files";
  preview_text: string;
  plain_text: string | null;
  has_image: boolean;
  has_html: boolean;
  source_app: string | null;
  is_favorite: boolean;
  is_pinned: boolean;
  is_sensitive: boolean;
  secret_kind: string;
  created_at: number;
  updated_at: number;
  ocr_text: string | null;
  label: string;
  /** Text-expander abbreviation; "" when unset. */
  abbrev: string;
}

export type Filter = "all" | "text" | "url" | "image" | "files" | "sensitive";

/** How far back the list goes. */
export type Since = "any" | "today" | "week" | "month";

export interface Config {
  hotkey: string | null;
  excluded_apps: string[];
  max_items: number | null;
  retention_days: number | null;
  sensitive_ttl_minutes: number | null;
  ocr_enabled: boolean;
  expander_enabled: boolean;
  ai_base_url: string;
  ai_model: string;
  backup_dir: string | null;
  backup_interval_hours: number | null;
}

export interface DeviceRow {
  recipient: string;
  name: string;
  endpoint_id: string;
  added_at: number;
}

export interface SyncInfo {
  name: string;
  recipient: string;
  epoch: number;
}

export interface PairingInfo {
  code: string;
  token: string;
}
