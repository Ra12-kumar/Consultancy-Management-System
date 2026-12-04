import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const app = createApp();
const token = 'test-metrics-token-0123456789abcdef';

describe('GET /api/metrics', () => {
  it('requires the bearer token', async () => {
    expect((await request(app).get('/api/metrics')).status).toBe(401);
    expect((await request(app).get('/api/metrics').set('Authorization', 'Bearer wrong-token-wrong-token-wrong')).status).toBe(401);
    expect((await request(app).get('/api/metrics').set('Authorization', `Bearer ${token.slice(0, -1)}`)).status).toBe(401);
  });

  it('serves Prometheus text with route-pattern labels and no raw URLs or identifiers', async () => {
    await request(app).get('/api/health');
    await request(app).get('/api/colleges/some-private-looking-slug-12345?q=secret-search-term');
    const res = await request(app).get('/api/metrics').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toMatch(/^process_cpu_user_seconds_total /m);
    expect(res.text).toMatch(/^http_request_duration_seconds_bucket/m);
    expect(res.text).toMatch(/dependency_up\{name="postgresql"\}/);
    expect(res.text).not.toMatch(/some-private-looking-slug|secret-search-term/);
  });
});
