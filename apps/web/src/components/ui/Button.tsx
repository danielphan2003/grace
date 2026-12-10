import { cva, type VariantProps } from "class-variance-authority";
import type { ButtonHTMLAttributes } from "react";

import { cn } from "../../lib/cn.ts";

const buttonVariants = cva(
  [
    "relative inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg",
    "text-sm font-medium transition-[background-color,border-color,color,transform,opacity] duration-150",
    "select-none cursor-pointer active:scale-[0.97]",
    "disabled:pointer-events-none disabled:opacity-40",
    "pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:content-['']",
  ],
  {
    variants: {
      variant: {
        primary:
          "bg-amber-accent text-amber-ink font-semibold shadow-[0_1px_0_rgba(255,255,255,0.28)_inset,0_6px_20px_rgba(230,172,76,0.22)] hover:brightness-105",
        secondary:
          "bg-surface text-ink border border-white/[0.09] hover:bg-elevated hover:border-white/[0.15]",
        ghost: "bg-transparent text-ink-secondary hover:bg-white/[0.06] hover:text-ink",
        icon: "bg-transparent text-ink-secondary hover:bg-white/[0.07] hover:text-ink rounded-full",
        play: [
          "rounded-full bg-amber-accent text-amber-ink",
          "shadow-[0_1px_0_rgba(255,255,255,0.34)_inset,0_8px_24px_rgba(230,172,76,0.28)]",
          "hover:brightness-105",
        ],
      },
      size: {
        xs: "h-7 px-2.5 text-xs",
        sm: "h-8 px-3 text-xs",
        md: "h-9 px-3.5 text-sm",
        icon: "h-9 w-9 p-0",
        "icon-sm": "h-8 w-8 p-0",
        play: "h-10 w-10 p-0",
        "play-lg": "h-12 w-12 p-0",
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
