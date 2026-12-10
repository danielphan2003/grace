import { cva, type VariantProps } from "class-variance-authority";
import type { ButtonHTMLAttributes } from "react";

import { cn } from "../../lib/cn.ts";

const buttonVariants = cva(
  [
    "relative inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full",
    "text-sm font-medium transition-[background-color,border-color,color,transform,opacity] duration-150",
    "select-none cursor-pointer active:scale-[0.96]",
    "disabled:pointer-events-none disabled:opacity-35",
    "pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:content-['']",
  ],
  {
    variants: {
      variant: {
        primary: "bg-white text-black font-semibold hover:bg-zinc-200 shadow-sm",
        secondary:
          "bg-surface text-ink border border-white/[0.09] hover:bg-elevated hover:border-white/[0.15]",
        ghost: "bg-transparent text-ink-secondary hover:bg-white/[0.07] hover:text-ink",
        icon: "bg-transparent text-ink-secondary hover:bg-white/[0.08] hover:text-ink rounded-full",
        play: "rounded-full bg-white text-black shadow-[0_6px_20px_rgba(0,0,0,0.45)] hover:scale-[1.04] hover:bg-zinc-100",
      },
      size: {
        xs: "h-7 px-3 text-xs",
        sm: "h-8 px-3.5 text-xs",
        md: "h-9 px-4 text-sm",
        icon: "h-9 w-9 p-0",
        "icon-sm": "h-8 w-8 p-0",
        "icon-lg": "h-11 w-11 p-0",
        play: "h-10 w-10 p-0",
        "play-lg": "h-14 w-14 p-0",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "md",
    },
  },
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {}

export function Button({ className, variant, size, type = "button", ...props }: ButtonProps) {
  return (
    <button type={type} className={cn(buttonVariants({ variant, size }), className)} {...props} />
  );
}
