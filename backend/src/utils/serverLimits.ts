import type { Server } from 'node:http';

// Limits against slow or never-ending requests, which would otherwise hold connections open.
export function applyServerLimits(server: Server) {
  // Longer than the reverse proxy's keep-alive (65 s), so the proxy never reuses a connection being closed.
  server.keepAliveTimeout = 70_000;
  // A client has this long to send its headers, and this long to send the whole request (large uploads included).
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  server.maxHeadersCount = 100;
  // After this many requests a kept-alive connection is closed and reopened.
  server.maxRequestsPerSocket = 1000;
  return server;
}
