import { twMerge } from "tailwind-merge";

export const cn = (...inputs: ReadonlyArray<string | false | null | undefined>): string =>
  twMerge(inputs.filter((value): value is string => typeof value === "string" && value.length > 0));
