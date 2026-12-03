import mongoose from 'mongoose';
import { describe, expect, it } from 'vitest';
import { runAtomically } from '../src/config/database.js';
import { useTestDb } from './helpers.js';

useTestDb();

const probe = () => mongoose.connection.db!.collection('tx_probe');

describe('runAtomically', () => {
  it('rolls every write back on failure when the server supports transactions, and says so when it cannot', async () => {
    await probe().insertOne({ seed: true });
    let transactional = false;
    await expect(
      runAtomically(async (session) => {
        transactional = Boolean(session);
        await probe().insertOne({ partial: true }, { session });
        throw new Error('stop half way');
      }),
    ).rejects.toThrow('stop half way');
    // A standalone server has no transactions: the caller gets no session and must undo its own writes.
    expect(await probe().countDocuments({ partial: true })).toBe(transactional ? 0 : 1);
    expect(await runAtomically(async () => 'done')).toBe('done');
    const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
    expect(transactional).toBe(Boolean(hello.setName || hello.msg === 'isdbgrid'));
  });
});
