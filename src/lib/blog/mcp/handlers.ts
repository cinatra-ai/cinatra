// Core holds no blog tool of its own (cinatra#4862). The empty map stays while
// the in-process primitive registry still reads it.
export function createBlogContentPrimitiveHandlers() {
  return {} as const;
}
