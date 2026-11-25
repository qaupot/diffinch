import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, expect, it, vi } from "vitest";
import SigningPassphrase from "./SigningPassphrase";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});

it.each(["disposable passphrase", ""])(
  "submits a masked passphrase and clears the field",
  (value) => {
    const onAnswer = vi.fn();
    render(<SigningPassphrase signingKey="test-key" onAnswer={onAnswer} />);
    const input = screen.getByLabelText<HTMLInputElement>("GPG passphrase");
    expect(input.type).toBe("password");
    expect(input.autocomplete).toBe("off");
    expect(screen.getByText(/test-key/)).toBeTruthy();
    fireEvent.change(input, { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Sign commit" }));
    expect(onAnswer).toHaveBeenCalledWith(value);
    expect(input.value).toBe("");
  },
);

it.each(["button", "escape", "close"])("discards the secret when cancelled with %s", (method) => {
  const onAnswer = vi.fn();
  render(<SigningPassphrase signingKey="" onAnswer={onAnswer} />);
  const input = screen.getByLabelText<HTMLInputElement>("GPG passphrase");
  fireEvent.change(input, { target: { value: "disposable passphrase" } });
  if (method === "escape") fireEvent(screen.getByRole("dialog"), new Event("cancel"));
  else
    fireEvent.click(screen.getByRole("button", { name: method === "close" ? "Close" : "Cancel" }));
  expect(onAnswer).toHaveBeenCalledWith(null);
  expect(input.value).toBe("");
});

it("keeps the same dialog open while checking and focuses the cleared field for retry", () => {
  const onAnswer = vi.fn();
  const { rerender } = render(<SigningPassphrase signingKey="test-key" onAnswer={onAnswer} />);
  const dialog = screen.getByRole("dialog");
  const input = screen.getByLabelText<HTMLInputElement>("GPG passphrase");
  fireEvent.change(input, { target: { value: "wrong passphrase" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign commit" }));
  rerender(<SigningPassphrase signingKey="test-key" busy onAnswer={onAnswer} />);
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(input.disabled).toBe(true);
  expect(input.value).toBe("");
  fireEvent.submit(input.closest("form")!);
  expect(onAnswer).toHaveBeenCalledTimes(1);
  rerender(
    <SigningPassphrase
      signingKey="test-key"
      error={{ key: "incorrectSigningPassphrase" }}
      onAnswer={onAnswer}
    />,
  );
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(screen.getByRole("alert").textContent).toBe("Incorrect passphrase. Try again.");
  expect(input.disabled).toBe(false);
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "correct passphrase" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign commit" }));
  expect(onAnswer).toHaveBeenLastCalledWith("correct passphrase");
});
