import { renderHook } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { expect, it } from "vitest";
import { LocaleContext, useTranslation } from ".";

it.each([
  ["en", "Date unavailable"],
  ["ko", "날짜 정보 없음"],
  ["ja", "日時不明"],
] as const)(
  "formats supported dates and handles unavailable dates in %s",
  (locale, unavailable) => {
    const { result } = renderHook(() => useTranslation(), {
      wrapper: ({ children }: PropsWithChildren) => (
        <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>
      ),
    });
    const date = new Date(2026, 10, 16, 12, 34, 56);
    expect(result.current.dateTime(date.toISOString())).toBe("2026-11-16 12:34:56");
    expect(result.current.dateTime(date.getTime())).toBe("2026-11-16 12:34:56");
    expect(result.current.dateTime(0)).toBe(result.current.dateTime("1970-01-01T00:00:00Z"));
    expect(result.current.dateTime(0)).not.toBe(unavailable);
    for (const value of [
      "",
      "not a date",
      "287168-08-24T16:00:00Z",
      9e15,
      -9e15,
      NaN,
      Infinity,
      -Infinity,
    ])
      expect(result.current.dateTime(value)).toBe(unavailable);
  },
);

it.each(["en", "ko", "ja"] as const)(
  "formats file sizes using the selected %s locale",
  (locale) => {
    const { result } = renderHook(useTranslation, {
      wrapper: ({ children }: PropsWithChildren) => (
        <LocaleContext value={locale}>{children}</LocaleContext>
      ),
    });
    const { bytes, t } = result.current;
    expect(bytes(12345)).toBe(t("imageBytes", { count: 12345 }));
    expect(bytes(1536, true)).toBe("1.5 KiB");
    expect(bytes(1.5 * 1024 * 1024, true)).toBe("1.5 MiB");
  },
);
