import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import GraphCommitDescription from "./GraphCommitDescription";
import { git, type Commit } from "./lib/git";
import { deferred } from "./test/fixtures";

it.each(["resolve", "reject"] as const)(
  "reloads refreshed commit metadata and ignores a superseded description that later %ss",
  async (completion) => {
    const commit: Commit = {
      id: "a".repeat(40),
      shortId: "aaaaaaa",
      parents: [],
      subject: "Reviewed",
      author: "Test",
      email: "test@example.invalid",
      date: "2026-11-15T12:00:00Z",
    };
    const obsolete = deferred<string>();
    const latest = deferred<string>();
    const read = vi
      .spyOn(git, "commitMessage")
      .mockResolvedValueOnce("Reviewed\n\nOriginal description")
      .mockReturnValueOnce(obsolete.promise)
      .mockReturnValueOnce(latest.promise);
    const { rerender } = render(<GraphCommitDescription path="/repository" commit={commit} />);
    await screen.findByText("Original description");
    rerender(<GraphCommitDescription path="/repository" commit={commit} />);
    expect(read).toHaveBeenCalledOnce();

    rerender(<GraphCommitDescription path="/repository" commit={{ ...commit }} />);
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Original description")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Loading");
    const updated = { ...commit, subject: "Replacement" };
    rerender(<GraphCommitDescription path="/repository" commit={updated} />);
    expect(read).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Replacement")).toBeTruthy();
    await act(async () => {
      if (completion === "resolve") obsolete.resolve("Obsolete\n\nObsolete description");
      else obsolete.reject({ key: "gitOutput", detail: "Obsolete failure" });
    });
    expect(screen.queryByText("Obsolete description")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toBeTruthy();

    await act(async () => latest.reject({ key: "gitOutput", detail: "Latest failure" }));
    expect(screen.getByRole("alert").textContent).toBe("Latest failure");
    read.mockResolvedValueOnce("Replacement\n\nCurrent description");
    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    await screen.findByText("Current description");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(read).toHaveBeenCalledTimes(4);
    expect(read).toHaveBeenLastCalledWith("/repository", commit.id);

    const supplied = { ...updated, description: "Description from the snapshot" };
    rerender(<GraphCommitDescription path="/repository" commit={supplied} />);
    expect(screen.getByText(supplied.description)).toBeTruthy();
    expect(screen.queryByText("Current description")).toBeNull();
    expect(read).toHaveBeenCalledTimes(4);
  },
);
