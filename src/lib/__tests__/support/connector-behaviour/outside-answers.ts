import type { Answers } from "./service"

// What the services outside the product answer to the listed connectors, by method and address without the query.
// Every answer is made up, and is sent with the status 200.
// Only https on its own port, 443, leads to a listed service. The first answer of this kind still stands in service.ts.
export const answers: Answers = {
  "GET https://api.apify.com/v2/users/me": { data: { id: "made-up-account", username: "made-up-name" } },
  "GET https://api.apollo.io/v1/auth/health": { healthy: true, is_logged_in: true },
  "POST https://api.apollo.io/api/v1/mixed_people/api_search": { total_entries: 0, people: [] },
}
