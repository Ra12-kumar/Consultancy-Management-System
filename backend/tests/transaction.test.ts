import { describe, expect, it } from 'vitest';
import { prisma, runAtomically } from '../src/config/database.js';
import { useTestDb } from './helpers.js';

useTestDb();

describe('runAtomically', () => {
  it('rolls every write back when the work fails, and returns the result when it succeeds', async () => {
    await prisma.counter.create({ data: { id: 'seed', seq: 1 } });
    await expect(
      runAtomically(async (tx) => {
        await tx.counter.create({ data: { id: 'partial', seq: 1 } });
        await tx.counter.update({ where: { id: 'seed' }, data: { seq: 2 } });
        throw new Error('stop half way');
      }),
    ).rejects.toThrow('stop half way');
    // PostgreSQL always has transactions: nothing of the failed work is kept.
    expect(await prisma.counter.findUnique({ where: { id: 'partial' } })).toBeNull();
    expect((await prisma.counter.findUnique({ where: { id: 'seed' } }))!.seq).toBe(1);
    expect(await runAtomically(async () => 'done')).toBe('done');
  });
});
