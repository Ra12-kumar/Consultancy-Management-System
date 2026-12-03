import type { Request } from 'express';
import { env } from '../config/env.js';
import { prisma, type Prisma } from '../config/database.js';
import type { LEAD_STATUSES } from '../models/CallbackLead.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { actorFrom, audit } from './audit.service.js';
import { enqueueEmail } from './email.service.js';
import { ASSIGNABLE } from './enquiryShared.js';

// Landing-page callback requests in the Enquiries section: admins (enquiries.manage) see and assign all of
// them; a counsellor sees and updates only the ones assigned to them (anything else answers 404).

type LeadStatus = (typeof LEAD_STATUSES)[number];
export type LeadListQuery = { status?: LeadStatus; page: number; limit: number };
export type LeadPatch = { status?: LeadStatus; note?: string; assignedTo?: string | null };

const EDUCATION: Record<string, string> = { class_10: 'Class 10', class_12: 'Class 12', diploma: 'Diploma', undergraduate: 'Undergraduate', postgraduate: 'Postgraduate', other: 'Other' };
const invalid = (field: string, message: string) => new ApiError(422, 'VALIDATION_ERROR', message, [{ field, message }]);
const frontend = (path: string) => `${env.FRONTEND_URL.replace(/\/+$/, '')}${path}`;

type LeanLead = { id: string; name: string; mobile: string; role: string; education: string; interest?: string; status?: string; note?: string; source?: string; contactedAt?: Date | null; createdAt: Date; assignedTo?: { id: string; name: string } | null };
const toLead = (l: LeanLead) => ({
  id: l.id,
  name: l.name,
  mobile: l.mobile,
  role: l.role,
  education: l.education,
  interest: l.interest ?? '',
  status: l.status ?? 'new',
  note: l.note ?? '',
  source: l.source ?? 'landing',
  contactedAt: l.contactedAt ?? null,
  requestedAt: l.createdAt,
  assignedTo: l.assignedTo ? { id: l.assignedTo.id, name: l.assignedTo.name } : null,
});

const ASSIGNEE = { assignedTo: { select: { id: true, name: true } } } as const;

export async function listLeads(query: LeadListQuery, assignee?: string) {
  const where: Prisma.CallbackLeadWhereInput = { ...(query.status && { status: query.status }), ...(assignee && { assignedToId: assignee }) };
  const [rows, total, open] = await Promise.all([
    prisma.callbackLead.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (query.page - 1) * query.limit, take: query.limit, include: ASSIGNEE }),
    prisma.callbackLead.count({ where }),
    prisma.callbackLead.count({ where: { ...(assignee && { assignedToId: assignee }), status: 'new' } }),
  ]);
  return { items: rows.map(toLead), meta: { page: query.page, limit: query.limit, total, totalPages: Math.max(1, Math.ceil(total / query.limit)), new: open } };
}

// Admins may change anything; a counsellor (assignee set) may change the status and note of their own leads.
export async function updateLead(id: string, patch: LeadPatch, req: Request, assignee?: string) {
  if (!isObjectId(id)) throw ApiError.notFound('Callback request not found');
  const lead = await prisma.callbackLead.findFirst({ where: { id, ...(assignee && { assignedToId: assignee }) } });
  if (!lead) throw ApiError.notFound('Callback request not found');

  const data: Prisma.CallbackLeadUncheckedUpdateInput = {};
  let newAssignee: { id: string; name: string; email: string; role: string } | null = null;
  if (patch.assignedTo !== undefined && (lead.assignedToId ?? '') !== (patch.assignedTo ?? '')) {
    if (patch.assignedTo) {
      newAssignee = await prisma.user.findFirst({ where: { id: patch.assignedTo, ...ASSIGNABLE }, select: { id: true, name: true, email: true, role: true } });
      if (!newAssignee) throw invalid('assignedTo', 'Choose a counsellor from the list');
    }
    data.assignedToId = patch.assignedTo ?? null;
  }
  if (patch.status) {
    data.status = patch.status;
    if (patch.status !== 'new' && !lead.contactedAt) data.contactedAt = new Date();
  }
  if (patch.note !== undefined) data.note = patch.note;
  await prisma.callbackLead.update({ where: { id }, data });
  await audit(actorFrom(req), 'callback_lead.updated', { type: 'callback_lead', id }, req, { fields: Object.keys(patch) });

  // The new assignee hears about it by email (the phone number goes only in the protected parameters).
  if (newAssignee) {
    await enqueueEmail({
      to: newAssignee.email,
      template: 'callback_lead',
      params: { name: lead.name, role: lead.role === 'parent' ? 'Parent / guardian' : 'Student', education: EDUCATION[lead.education] ?? lead.education, interest: lead.interest || 'Not sure yet' },
      secretParams: { mobile: lead.mobile, link: frontend(newAssignee.role === 'counsellor' ? '/counsellor/enquiries' : '/admin/enquiries') },
      dedupeKey: `callback-lead-assigned:${id}:${newAssignee.id}`,
      related: { type: 'callback_lead', id },
    });
  }
  return toLead((await prisma.callbackLead.findUnique({ where: { id }, include: ASSIGNEE }))!);
}
