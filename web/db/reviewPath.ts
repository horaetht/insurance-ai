// The controlled review path (#46) for schema-level tests: a review_status change, or a replacement insert, together
// with its one product_fact_review_events row in the same transaction, as product_fact_review_* write them. Tests of
// the #31 guard (legal transitions, reviewer immutability, supersession links) use these instead of a lone UPDATE,
// which the database now refuses at commit.
import type { Transaction } from "@electric-sql/pglite";

const ACTION: Record<string, string | undefined> = { approved: "approve", rejected: "reject" };

/** UPDATE review fields; for approved / rejected also the matching event (needs_review or superseded get none). */
export async function decide(tx: Transaction, update: string, params: unknown[], factId: string, status: string,
                             reviewer: string | null, note: string | null): Promise<void> {
  await tx.query(update, params);
  const action = ACTION[status];
  if (action && reviewer) {
    await tx.query(
      "insert into public.product_fact_review_events (product_fact_id, action, reviewer_id, note) values ($1, $2, $3, $4)",
      [factId, action, reviewer, action === "approve" ? note : (note ?? "test decision")],
    );
  }
}

/** The event that must accompany the insert of a replacement fact (supersedes_fact_id = originalId). */
export const replacementEvent = (tx: Transaction, replacementId: string, originalId: string, reviewer: string) =>
  tx.query(
    `insert into public.product_fact_review_events (product_fact_id, action, reviewer_id, note, related_fact_id)
     values ($1, 'create_replacement', $2, 'test correction', $3)`,
    [replacementId, reviewer, originalId],
  );

/** original → superseded (its approver, if any, is kept) and the 'supersede' event naming the replacement. */
export async function supersede(tx: Transaction, originalId: string, replacementId: string, reviewer: string): Promise<void> {
  await tx.query(
    `update public.product_facts set review_status = 'superseded',
       reviewed_by = coalesce(reviewed_by, $2::uuid), reviewed_at = coalesce(reviewed_at, now())
     where id = $1`,
    [originalId, reviewer],
  );
  await tx.query(
    `insert into public.product_fact_review_events (product_fact_id, action, reviewer_id, note, related_fact_id)
     values ($1, 'supersede', $2, 'test correction', $3)`,
    [originalId, reviewer, replacementId],
  );
}
