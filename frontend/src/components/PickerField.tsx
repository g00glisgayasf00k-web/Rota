"use client";

import { forwardRef, type ComponentProps, type MouseEvent } from "react";

type PickerType = "date" | "time" | "datetime-local";

type Props = Omit<ComponentProps<"input">, "type"> & { type: PickerType };

/** Native date/time inputs: any click in the field opens the picker, not just the small icon. */
export const PickerField = forwardRef<HTMLInputElement, Props>(function PickerField(
  { onClick, type, className, autoComplete, ...rest },
  ref,
) {
  const openIfSupported = (e: MouseEvent<HTMLInputElement>) => {
    const el = e.currentTarget as HTMLInputElement & { showPicker?: () => void };
    try {
      if (typeof el.showPicker === "function") {
        el.showPicker();
      }
    } catch {
      // Unsupported, privacy mode, or not user-activated; native affordances still apply
    }
  };

  return (
    <input
      ref={ref}
      type={type}
      autoComplete={autoComplete ?? "off"}
      className={["picker-field", className].filter(Boolean).join(" ")}
      onClick={(e) => {
        onClick?.(e);
        if (e.defaultPrevented) return;
        openIfSupported(e);
      }}
      {...rest}
    />
  );
});
