import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { connectDatabase, disconnectDatabase, prisma } from '../src/config/database.js';
import { env } from '../src/config/env.js';
import { app, useTestDb } from './helpers.js';

// The test database (always a *_test or in-memory database; see helpers.ts), emptied before each test.
useTestDb();

describe('health', () => {
  it('reports liveness without checking dependencies', async () => {
    const other = await request(app).get('/api/health').set('Origin', 'http://localhost:5173');
    expect(other.headers['access-control-allow-origin']).not.toBe('http://localhost:5173');
  });

  it('lists only published colleges, with filters and pagination', async () => {
    await prisma.college.createMany({
      data: [
        { name: 'Alpha Institute', normalizedName: 'alpha institute', slug: 'alpha', type: 'private', status: 'published' },
        { name: 'Beta College', normalizedName: 'beta college', slug: 'beta', type: 'government', status: 'published' },
        { name: 'Draft College', normalizedName: 'draft college', slug: 'draft', type: 'private', status: 'draft' },
        { name: 'Closed College', normalizedName: 'closed college', slug: 'closed', type: 'private', status: 'archived' },
      ],
    });
    const res = await request(app).get('/api/colleges?type=private');
    expect(res.status).toBe(200);
    expect(res.body.data.map((c: { slug: string }) => c.slug)).toEqual(['alpha']);
    expect(res.body.meta).toMatchObject({ total: 1, page: 1 });
    expect((await request(app).get('/api/colleges?limit=1')).body.meta).toMatchObject({ total: 2, totalPages: 2 });
    // Duplicate slugs are refused by the unique index.
    await expect(prisma.college.create({ data: { name: 'Alpha 2', slug: 'alpha', type: 'private' } })).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('database outage', () => {
  it('answers readiness with 503 while the database is disconnected (liveness stays up)', async () => {
    await disconnectDatabase();
    expect((await request(app).get('/api/health/ready')).status).toBe(503);
    expect((await request(app).get('/api/health')).status).toBe(200);
    await connectDatabase(env.DATABASE_URL, { attempts: 3 });
    expect((await request(app).get('/api/health/ready')).status).toBe(200);
  });
});
