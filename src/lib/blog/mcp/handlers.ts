// Core holds no blog tool of its own (cinatra#4862). The empty map stays while
// the in-process primitive registry and the blog MCP registration still read it.
export function createBlogContentPrimitiveHandlers() {
  return {} as const;
}
