import "server-only";

import { registerBlogContentPrimitives } from "../mcp/registry";
import { registerBlogObjectTypes } from "./register-object-types";

export function createBlogContentModule() {
  registerBlogObjectTypes();
  return {
    registerCapabilities: registerBlogContentPrimitives,
  };
}
