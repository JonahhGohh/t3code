import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const START =
  "Implement the work below. Read the code and the docs of the area first. Test the behavior that can break, and run the checks of the project.\n\n";

/** Changes only the starter prompt; a prompt that the user edited stays as it is. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE kanban_categories
    SET prompt = ${`${START}End with the numbered requirements. For each one: done or not done, and how you checked it.`}
    WHERE category_id = 'implement-feature'
      AND prompt = ${`${START}End with a short summary: what changed, what you verified, and what you could not verify.`}
  `;
});
