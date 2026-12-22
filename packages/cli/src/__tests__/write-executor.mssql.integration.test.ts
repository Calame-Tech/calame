import { describe, expect, it } from 'vitest';
import { executeApprovedWrite } from '../write-executor.js';

// Runs only against the throwaway SQL Server of scripts/mssql-test-up.sh
// (see docs/mssql-testing.md); skipped when CALAME_TEST_MSSQL_DSN is unset.
const dsn = process.env.CALAME_TEST_MSSQL_DSN;

describe.skipIf(!dsn)('executeApprovedWrite (SQL Server integration)', () => {
  const run = (sql: string, params: unknown[]) => executeApprovedWrite('mssql', dsn!, sql, params);

  // Vitest runs test files in parallel and the connectors' suite compares
  // COUNT(*) of dbo.products around rolled-back writes: commit elsewhere, in a
  // table that no other suite reads rows from.
  it('commits an approved write with bound parameters', async () => {
    const nom = `CALAME-IT-${process.pid}-${Date.now()}`;
    try {
      const inserted = await run(
        'INSERT INTO rh.employes (nom, prenom, poste, salaire, date_embauche) VALUES (@p1, @p2, @p3, @p4, @p5)',
        [nom, 'Zoé', "Chargée d'études", 1234.5, '2026-01-15'],
      );
      expect(inserted.rows).toEqual([{ changes: 1 }]);

      // Each call opens its own pool: seeing the row proves it was committed.
      const read = await run('SELECT prenom, poste, salaire FROM rh.employes WHERE nom = @p1', [
        nom,
      ]);
      expect(read.rows).toEqual([{ prenom: 'Zoé', poste: "Chargée d'études", salaire: 1234.5 }]);
    } finally {
      await run('DELETE FROM rh.employes WHERE nom = @p1', [nom]);
    }
  });
});
