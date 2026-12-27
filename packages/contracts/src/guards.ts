export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

export const isSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

export const isNonNegativeSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export const isNullOrString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

export const isNullOrSafeInt = (value: unknown): value is number | null =>
  value === null || Number.isSafeInteger(value);

export const isNullOrFinite = (value: unknown): value is number | null =>
  value === null || Number.isFinite(value);
