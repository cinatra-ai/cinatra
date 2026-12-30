import type { Answers } from "./service"

// What the services outside the product answer to the listed connectors, by method and address without the query.
// Every answer is made up, and is sent with the status 200. The first answer of this kind still stands in service.ts.
export const answers: Answers = {}
