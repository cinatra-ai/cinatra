// @vitest-environment jsdom
/** cinatra#5375: the name field of a new project had an example that named a campaign. It has no placeholder now. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { NewProjectForm } from "@/app/projects/new/new-project-form";

// jsdom has none, and the ownership choice measures itself.
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(cleanup);

it("the project name field has no placeholder", () => {
  render(<NewProjectForm teams={[]} organizations={[]} action={vi.fn()} />);
  const field = screen.getByRole("textbox", { name: "Project name" });
  expect(field.hasAttribute("placeholder")).toBe(false);
});
