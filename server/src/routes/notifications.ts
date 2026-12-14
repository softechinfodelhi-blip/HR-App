// The bell. Every notification row also went out as an email when it was written.
import { Router } from 'express';
import { prisma } from '../db';
import type { RequestKind } from '../lib/notify';
import { localDateTime, now } from '../lib/time';
import { parse, zUuid } from '../lib/validate';
import { actorOf, requireAuth } from '../middleware/auth';
import { canManage, canView } from '../services/permissions';

type Payload = { text?: string; link?: string; requestId?: string; requestKind?: RequestKind };
interface RequestState { kind: RequestKind; status: 'pending' | 'approved' | 'rejected' | 'cancelled'; employee: { id: string; officeId: string }; }

/** Where the requests behind these notifications stand now. A row written before the kind was stored is about leave. */
async function requestStates(payloads: Payload[]): Promise<Map<string, RequestState>> {
  const ids: Record<RequestKind, Set<string>> = { leave: new Set(), correction: new Set(), wfh: new Set() };
  for (const p of payloads) if (p.requestId) (ids[p.requestKind ?? 'leave'] ?? ids.leave).add(p.requestId);
  const select = { id: true, status: true, employee: { select: { id: true, officeId: true } } } as const;
  const [leaves, corrections, wfhs] = await Promise.all([
    ids.leave.size ? prisma.leaveRequest.findMany({ where: { id: { in: [...ids.leave] } }, select }) : [],
    ids.correction.size ? prisma.correctionRequest.findMany({ where: { id: { in: [...ids.correction] } }, select }) : [],
    ids.wfh.size ? prisma.wfhRequest.findMany({ where: { id: { in: [...ids.wfh] } }, select }) : [],
  ]);
  const out = new Map<string, RequestState>();
  for (const [kind, rows] of [['leave', leaves], ['correction', corrections], ['wfh', wfhs]] as const) {
    for (const r of rows) out.set(r.id, { kind, status: r.status, employee: r.employee });
  }
  return out;
}

export function notificationRoutes(): Router {
  const r = Router();

  /** GET /notifications  The latest 30 for the signed-in person, with how many are unread. */
  r.get('/', requireAuth, async (req, res) => {
    const a = actorOf(req);
    const [rows, waiting] = await Promise.all([
      prisma.notification.findMany({ where: { userId: a.userId }, orderBy: { createdAt: 'desc' }, take: 30 }),
      prisma.notification.findMany({ where: { userId: a.userId, readAt: null }, select: { id: true, payload: true } }),
    ]);
    const states = await requestStates([...rows, ...waiting].map(n => n.payload as Payload));
    // A notification that asked for a decision is finished once the request is decided or withdrawn, whoever
    // did it and on whichever screen. It no longer counts as unread. Undoing the decision brings it back.
    const settled = (p: Payload) => !!p.requestId && states.get(p.requestId)?.status !== 'pending';
    const done = waiting.filter(n => settled(n.payload as Payload)).map(n => n.id);
    // Stored as read, so the unread list stays short however many requests a person decides without opening the bell.
    if (done.length) await prisma.notification.updateMany({ where: { id: { in: done }, readAt: null }, data: { readAt: now() } });
    res.json({
      unread: waiting.length - done.length,
      items: rows.map(n => {
        const p = n.payload as Payload;
        const s = p.requestId ? states.get(p.requestId) : undefined;
        return {
          id: n.id, userId: n.userId, type: n.type, text: p.text ?? '', link: p.link ?? '/', at: localDateTime(n.createdAt), read: !!n.readAt || settled(p),
          // Leave can be decided from the bell, as long as it is pending and this person may decide it. Corrections and work from home are decided on their own page.
          ...(s && canView(a, s.employee) ? { request: { id: p.requestId, kind: s.kind, status: s.status, canAct: s.kind === 'leave' && s.status === 'pending' && canManage(a, s.employee) } } : {}),
        };
      }),
    });
  });

  /** POST /notifications/read  Marks everything as read. */
  r.post('/read', requireAuth, async (req, res) => {
    await prisma.notification.updateMany({ where: { userId: actorOf(req).userId, readAt: null }, data: { readAt: now() } });
    res.status(204).end();
  });

  /** POST /notifications/:id/read  Marks one as read. Someone else's notification is left alone. */
  r.post('/:id/read', requireAuth, async (req, res) => {
    const id = parse(zUuid, req.params.id);
    await prisma.notification.updateMany({ where: { id, userId: actorOf(req).userId, readAt: null }, data: { readAt: now() } });
    res.status(204).end();
  });

  return r;
}
