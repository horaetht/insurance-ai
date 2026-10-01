import type { Client } from "./client";

// Loads the same synthetic fixtures the Python validator checks; nothing else is bundled.
const modules = import.meta.glob<Client>("../../../data/examples/*.json", { eager: true, import: "default" });

export const cases: Client[] = Object.values(modules)
  .filter((client) => client.synthetic === true)
  .sort((a, b) => a.case_id.localeCompare(b.case_id));

// No product file has passed review yet (see #2), so the catalogue is intentionally empty.
export const verifiedProductCount = 0;
