export { Hub } from "./hub.js";

// ponytail: one hub for everything; one hub per tenant when hosting for others
export default {
  fetch: (req, env) => env.HUB.get(env.HUB.idFromName("main")).fetch(req),
};
