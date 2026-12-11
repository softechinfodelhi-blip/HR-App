// The bell. Every notification row also went out as an email when it was written.
import { Router } from 'express';
import { prisma } from '../db';
import { localDateTime, now } from '../lib/time';
import { actorOf, requireAuth } from '../middleware/auth';
import { canManage } from '../services/permissions';

export function notificationRoutes(): Router {
  const r = Router();

  /** GET /notifications  The latest 30 for the signed-in person, with how many are unread. */
  r.get('/', requireAuth, async (req, res) => {
    const a = actorOf(req);
    const [rows, unread] = await Promise.all([
      prisma.notification.findMany({ where: { userId: a.userId }, orderBy: { createdAt: 'desc' }, take: 30 }),
      prisma.notification.count({ where: { userId: a.userId, readAt: null } }),
    ]);
    // A notification about a leave request can be decided from the bell, as long as it is pending and this person may decide it.
    type Payload = { text?: string; link?: string; requestId?: string };
    const ids = [...new Set(rows.map(n => (n.payload as Payload).requestId).filter((x): x is string => !!x))];
    const leaves = ids.length && a.role !== 'employee'
      ? await prisma.leaveRequest.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, employee: { select: { id: true, officeId: true } } } })
      : [];
    const byId = new Map(leaves.map(l => [l.id, l]));
    res.json({
      unread,
      items: rows.map(n => {
        const p = n.payload as Payload;
        const l = p.requestId ? byId.get(p.requestId) : undefined;
        return {
          id: n.id, userId: n.userId, type: n.type, text: p.text ?? '', link: p.link ?? '/', at: localDateTime(n.createdAt), read: !!n.readAt,
          ...(l ? { request: { id: l.id, status: l.status, canAct: l.status === 'pending' && canManage(a, l.employee) } } : {}),
        };
      }),
    });
  });

  /** POST /notifications/read  Marks everything as read. */
  r.post('/read', requireAuth, async (req, res) => {
    await prisma.notification.updateMany({ where: { userId: actorOf(req).userId, readAt: null }, data: { readAt: now() } });
    res.status(204).end();
  });

  return r;
}
