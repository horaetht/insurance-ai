import type { Client } from "./client";

// Tests only (#64): the synthetic evaluation cases the Python validator checks. The adviser app never imports this
// module, so no case reaches the production bundle (scripts/bundle-check.mjs checks that).
const modules = import.meta.glob<Client>("../../../data/examples/*.json", { eager: true, import: "default" });

export const cases: Client[] = Object.values(modules)
  .filter((client) => client.synthetic === true)
  .sort((a, b) => a.case_id.localeCompare(b.case_id));
