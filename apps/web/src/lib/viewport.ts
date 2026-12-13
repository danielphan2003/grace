const MOBILE_QUERY = "(max-width: 820px)";

export const subscribeMobileViewport = (onChange: () => void): (() => void) => {
  if (typeof window === "undefined") return () => {};
  const mql = window.matchMedia(MOBILE_QUERY);
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
};

export const getMobileViewportSnapshot = (): boolean =>
  typeof window !== "undefined" ? window.matchMedia(MOBILE_QUERY).matches : false;
