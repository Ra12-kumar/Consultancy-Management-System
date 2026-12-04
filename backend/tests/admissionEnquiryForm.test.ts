import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { prisma } from '../src/config/database.js';
import { loadEnquiry } from '../src/services/enquiryAdmin.service.js';
import { enquiryBody, enquiryWorld } from './enquiryFixtures.js';
import { app, createLimitedAdmin, registerStudent, useTestDb } from './helpers.js';

useTestDb();

// The student admission enquiry form: qualification, passing year, percentage / CGPA, course, country, intake,
// city / state and a message. Contact details always come from the signed-in account.
const form = (w: Awaited<ReturnType<typeof enquiryWorld>>, extra: object = {}) =>
  enquiryBody(w, {
    colleges: [],
    locations: [],
    qualification: 'class_12',
    passingYear: new Date().getFullYear() - 1,
    scoreType: 'percentage',
    score: 88.5,
    country: 'India',
    intake: 'September 2027',
    admissionYear: new Date().getFullYear() + 1,
    city: 'Patna',
    state: 'Bihar',
    counsellingRequest: 'Please call after 6 pm',
    ...extra,
  });

describe('admission enquiry form', () => {
  it('saves the form with the student’s own name, mobile and email taken from the account, and shows all of it to admins', async () => {
    const w = await enquiryWorld();
    const r = await w.student.c.post('/api/enquiries', form(w));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ status: 'NEW', duplicate: false });
    expect(r.body.data.reference).toMatch(/^ENQ-\d{4}-\d{6}$/);

    const stored = await loadEnquiry({ reference: r.body.data.reference });
    expect(String(stored!.student)).toBe(w.student.id);
    expect(stored!.studentSnapshot).toMatchObject({ name: 'Priya Sharma', email: w.student.email, qualification: 'class_12', percentage: 88.5, cgpa: null, city: 'Patna', state: 'Bihar' });
    expect(stored!.preferences).toMatchObject({ country: 'India', intake: 'September 2027', counsellingRequest: 'Please call after 6 pm' });

    const list = await w.admin.c.get(`/api/admin/enquiries?q=${r.body.data.reference}`);
    expect(list.body.data).toHaveLength(1);
    const detail = (await w.admin.c.get(`/api/admin/enquiries/${list.body.data[0].id}`)).body.data;
    expect(detail.student).toMatchObject({ name: 'Priya Sharma', email: w.student.email, qualification: 'class_12', percentage: 88.5, passingYear: new Date().getFullYear() - 1, city: 'Patna', state: 'Bihar' });
    expect(detail.preferences).toMatchObject({ country: 'India', intake: 'September 2027', counsellingRequest: 'Please call after 6 pm' });
    expect(detail.createdAt).toBeTruthy();
    // Admins can search it, filter by status and move it along.
    expect((await w.admin.c.get('/api/admin/enquiries?status=NEW')).body.data).toHaveLength(1);
    expect((await w.admin.c.get('/api/admin/enquiries?status=CONTACTED')).body.data).toHaveLength(0);
  });

  it('never trusts contact details or a student id sent by the browser', async () => {
    const w = await enquiryWorld();
    for (const extra of [{ email: 'evil@example.com' }, { mobile: '9999999999' }, { name: 'Someone Else' }, { student: w.admin.id }, { studentId: w.admin.id }, { status: 'PENDING_REVIEW' }]) {
      expect((await w.student.c.post('/api/enquiries', form(w, extra))).status, JSON.stringify(extra)).toBe(422);
    }
    expect(await prisma.enquiry.count()).toBe(0);
  });

  it('keeps a CGPA as a CGPA and checks percentage, CGPA scale and passing year', async () => {
    const w = await enquiryWorld();
    const cgpa = await w.student.c.post('/api/enquiries', form(w, { scoreType: 'cgpa', score: 8.4, cgpaScale: 10 }));
    expect(cgpa.status, JSON.stringify(cgpa.body)).toBe(201);
    expect((await loadEnquiry({ reference: cgpa.body.data.reference }))!.studentSnapshot).toMatchObject({ cgpa: 8.4, cgpaScale: 10, percentage: null });

    const bad: Array<[string, object]> = [
      ['percentage over 100', { score: 101 }],
      ['negative percentage', { score: -1 }],
      ['CGPA above its scale', { scoreType: 'cgpa', score: 4.5, cgpaScale: 4 }],
      ['CGPA without a scale', { scoreType: 'cgpa', score: 7 }],
      ['passing year in the far future', { passingYear: new Date().getFullYear() + 5 }],
      ['passing year far in the past', { passingYear: 1950 }],
      ['unknown qualification', { qualification: 'phd' }],
      ['no course', { courses: [] }],
    ];
    for (const [label, extra] of bad) {
      const r = await w.student.c.post('/api/enquiries', form(w, extra));
      expect(r.status, label).toBe(422);
    }
  });

  it('refuses a repeat submission: the same form sent twice gives one enquiry, a second open one for the same course is refused', async () => {
    const w = await enquiryWorld();
    const body = form(w);
    const [a, b] = await Promise.all([w.student.c.post('/api/enquiries', body), w.student.c.post('/api/enquiries', body)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(await prisma.enquiry.count()).toBe(1);
    const again = await w.student.c.post('/api/enquiries', form(w));
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('DUPLICATE_ENQUIRY');
  });

  it('still accepts the older payload without the new fields', async () => {
    const w = await enquiryWorld();
    const r = await w.student.c.post('/api/enquiries', enquiryBody(w));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const stored = await loadEnquiry({ reference: r.body.data.reference });
    expect(stored!.studentSnapshot).toMatchObject({ city: 'Chennai', percentage: 82 }); // from the profile
  });

  it('is private: no sign-in, other students and counsellors without access are turned away', async () => {
    const w = await enquiryWorld();
    const r = await w.student.c.post('/api/enquiries', form(w));
    const other = await registerStudent({ name: 'Arjun Mehta' });
    expect((await request(app).post('/api/enquiries').set('Origin', 'http://localhost:3000').send(form(w))).status).toBe(401);
    expect((await other.c.get(`/api/enquiries/${r.body.data.reference}`)).status).toBe(404);
    expect((await other.c.get('/api/enquiries')).body.data).toEqual([]);
    expect((await other.c.get('/api/admin/enquiries')).status).toBe(403);
    expect((await w.student.c.get('/api/admin/enquiries')).status).toBe(403);
    const limited = await createLimitedAdmin(['catalog.manage']);
    expect((await limited.c.get('/api/admin/enquiries')).status).toBe(403);
    // Injection-style input is rejected as a plain validation error, never run as a query.
    expect((await w.student.c.post('/api/enquiries', form(w, { city: { $ne: '' } }))).status).toBe(422);
    expect((await w.admin.c.get('/api/admin/enquiries?status[$ne]=NEW')).status).toBe(422);
  });
});
