import { extendTailwindMerge } from "tailwind-merge";

const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["2xs", "3xs"] }],
    },
  },
});

export type ClassInput = string | false | null | undefined;

export const cn = (...inputs: ReadonlyArray<ClassInput>): string =>
  twMerge(inputs.filter((value): value is string => typeof value === "string" && value.length > 0));
