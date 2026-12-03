import type { Request } from 'express';
import { prisma, type Prisma } from '../config/database.js';
import { logger } from '../utils/logger.js';

export type Actor = { user: string | null; role: string; label: string };
export const SYSTEM_ACTOR: Actor = { user: null, role: 'system', label: 'System' };

export const actorFrom = (req: Request): Actor =>
  req.user ? { user: req.user.id, role: req.user.role, label: `${req.user.name} <${req.user.email}>` } : { user: null, role: 'anonymous', label: 'Anonymous' };

// Appends an audit record (the table is append-only). A failure is logged loudly but never undoes the action that
// already happened.
export async function audit(actor: Actor, action: string, target: { type: string; id: string } | null, req?: Request, metadata?: Record<string, unknown>) {
  try {
    await prisma.auditLog.create({
      data: {
        actorUserId: actor.user,
        actorRole: actor.role.slice(0, 20),
        actorLabel: actor.label.slice(0, 160),
        action,
        targetType: target?.type ?? null,
        targetId: target?.id ?? null,
        ip: (req?.ip ?? '').slice(0, 60),
        requestId: ((req as (Request & { id?: string }) | undefined)?.id ?? '').slice(0, 80),
        metadata: (metadata ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  } catch (err) {
    logger.error({ err: { name: (err as Error).name, message: (err as Error).message }, action }, 'Audit write failed');
  }
}
