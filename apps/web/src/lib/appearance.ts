export type GraceAppearanceMode = "system" | "light" | "dark";

const isGraceAppearanceMode = (value: unknown): value is GraceAppearanceMode =>
  value === "system" || value === "light" || value === "dark";

const key = "grace:appearance:v1";
const system = window.matchMedia("(prefers-color-scheme: dark)");
function apply(mode: GraceAppearanceMode) {
  const dark = mode === "dark" || (mode === "system" && system.matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.classList.toggle("light", mode === "light");
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", dark ? "#000000" : "#F7F8FF");
}
export function initialMode() {
  try {
    const mode: unknown = JSON.parse(localStorage.getItem(key) ?? "{}").mode;
    if (isGraceAppearanceMode(mode)) return mode;
  } catch {
    // Storage can be disabled.
  }
  return "system";
}
let current = initialMode();
export function setAppearance(mode: GraceAppearanceMode) {
  current = mode;
  apply(mode);
  try {
    localStorage.setItem(key, JSON.stringify({ mode }));
  } catch {
    // Keep the selection for this session.
  }
}
export function initAppearance() {
  apply(current);
  system.addEventListener("change", () => apply(current));
}
