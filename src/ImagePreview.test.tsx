import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import ImagePreviewView, { type ImagePreviewOptions } from "./ImagePreview";
import type { ImagePreview as Preview } from "./lib/git";

function ImagePreview({ images }: { images: Preview[] }) {
  const [options, setOptions] = useState<ImagePreviewOptions>({
    actualSize: false,
    background: "checkerboard",
  });
  return <ImagePreviewView images={images} options={options} onOptionsChange={setOptions} />;
}

function preview(): Preview {
  const version = (color: string) => ({
    dataUrl: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900"><path fill="${color}" d="M0 0h10v10H0z"/></svg>`)}`,
    size: 120,
    error: null,
  });
  return {
    path: "icon.svg",
    originalPath: null,
    before: version("white"),
    after: version("black"),
  };
}

it("changes image backgrounds in memory while retaining scale and original image elements", () => {
  const stored = vi.spyOn(Storage.prototype, "setItem");
  const original = preview();
  const { container, rerender } = render(<ImagePreview images={[original]} />);
  const images = screen.getAllByRole<HTMLImageElement>("img");
  const background = screen.getByRole<HTMLSelectElement>("combobox", { name: "Image background" });
  const previews = container.querySelector<HTMLElement>(".image-previews")!;
  expect(background.value).toBe("checkerboard");
  expect(previews.dataset.background).toBe("checkerboard");
  fireEvent.click(screen.getByRole("button", { name: "100%" }));
  for (const value of ["light", "dark", "checkerboard", "dark"]) {
    fireEvent.change(background, { target: { value } });
    expect(previews.dataset.background).toBe(value);
    expect(screen.getByRole("button", { name: "100%" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByRole("img")).toEqual(images);
    expect(images[0].getAttribute("src")).toBe(original.before!.dataUrl);
    expect(images[1].getAttribute("src")).toBe(original.after!.dataUrl);
  }
  rerender(<ImagePreview images={[{ ...original, path: "another.svg" }]} />);
  expect(background.value).toBe("dark");
  expect(screen.getByRole("button", { name: "100%" }).getAttribute("aria-pressed")).toBe("true");
  expect(stored).not.toHaveBeenCalled();
});

it("makes available images keyboard-scrollable at actual size without adding empty tab stops", () => {
  const original = preview();
  const { rerender } = render(<ImagePreview images={[original]} />);
  const scale = within(screen.getByRole("group", { name: "Image size" }));
  expect(scale.getByRole("button", { name: "Fit", pressed: true })).toBeTruthy();
  expect(screen.queryByRole("region")).toBeNull();
  fireEvent.click(scale.getByRole("button", { name: "100%" }));
  expect(scale.getByRole("button", { name: "100%", pressed: true })).toBeTruthy();
  const before = screen.getByRole<HTMLElement>("region", { name: "icon.svg before changes" });
  const after = screen.getByRole<HTMLElement>("region", { name: "icon.svg after changes" });
  expect(before.tabIndex).toBe(0);
  expect(after.tabIndex).toBe(0);
  before.focus();
  expect(document.activeElement).toBe(before);
  expect(fireEvent.keyDown(before, { key: "ArrowDown" })).toBe(true);
  expect(fireEvent.keyDown(before, { key: "PageDown" })).toBe(true);
  after.focus();
  expect(document.activeElement).toBe(after);
  fireEvent.error(screen.getByRole("img", { name: "icon.svg before changes" }));
  expect(screen.queryByRole("region", { name: "icon.svg before changes" })).toBeNull();
  expect(screen.getByRole("region", { name: "icon.svg after changes" })).toBe(after);
  rerender(<ImagePreview images={[{ ...original, before: null }]} />);
  expect(screen.getAllByRole("region")).toEqual([after]);
  fireEvent.click(scale.getByRole("button", { name: "Fit" }));
  expect(screen.queryByRole("region")).toBeNull();
});

it("keeps renamed image state distinct when filenames contain the key separator", () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const images: Preview[] = [
    {
      originalPath: "old.svg:old.svg",
      path: "new.svg",
      before: null,
      after: {
        dataUrl: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"/>')}`,
        size: 61,
        error: null,
      },
    },
    {
      originalPath: "old.svg",
      path: "old.svg:new.svg",
      before: null,
      after: {
        dataUrl: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="30" height="40"/>')}`,
        size: 61,
        error: null,
      },
    },
  ];
  const { rerender } = render(<ImagePreview images={images} />);
  const first = screen.getByRole<HTMLImageElement>("img", { name: "new.svg after changes" });
  const second = screen.getByRole<HTMLImageElement>("img", {
    name: "old.svg:new.svg after changes",
  });
  Object.defineProperties(first, { naturalWidth: { value: 10 }, naturalHeight: { value: 20 } });
  Object.defineProperties(second, { naturalWidth: { value: 30 }, naturalHeight: { value: 40 } });
  fireEvent.load(first);
  fireEvent.load(second);
  expect(screen.getByText(/30 × 40/)).toBeTruthy();
  rerender(<ImagePreview images={[images[1]]} />);
  // Removing a different rename must not replace the surviving image or lose
  // its already-loaded dimensions while waiting for another image event.
  expect(screen.getByText(/30 × 40/)).toBeTruthy();
  expect(screen.getByRole("img", { name: "old.svg:new.svg after changes" })).toBe(second);
  expect(screen.queryByRole("img", { name: "new.svg after changes" })).toBeNull();
  rerender(<ImagePreview images={[images[1], images[0]]} />);
  expect(screen.getByRole("img", { name: "old.svg:new.svg after changes" })).toBe(second);
  expect(screen.getByText(/30 × 40/)).toBeTruthy();
  expect(errors).not.toHaveBeenCalled();
});
