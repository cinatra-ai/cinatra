// @vitest-environment jsdom
/** cinatra#5375: the name field of a new project has no example, so it names no kind of project. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { NewProjectForm } from "@/app/projects/new/new-project-form";

// jsdom has none, and the ownership choice measures itself.
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(cleanup);

it("the project name field shows its label and nothing else", () => {
  render(<NewProjectForm teams={[]} organizations={[]} action={vi.fn()} />);
  const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Project name" });
  expect(field.value).toBe("");
  const item = field.closest('[data-slot="form-item"]')!;
  expect(item.textContent).toBe("Project name");
  expect(item.querySelectorAll("[placeholder], [title]")).toHaveLength(0);
});
