export type Theme = "light" | "dark";

export function loadTheme(): Theme {
  const v = localStorage.getItem("movo-theme");
  if (v === "light" || v === "dark") return v;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyTheme(theme: Theme) {
  document.documentElement.setAttribute("data-theme", theme);
}

export function saveTheme(theme: Theme) {
  localStorage.setItem("movo-theme", theme);
}
