-- Data only. No table changes.
--
-- A notification that asks for a decision ("X asked for CL", "X's CL has waited 2 working days")
-- carries the id of its request, so the bell can show what became of the request and stop counting
-- it once it is decided. Rows written before that was stored have no id and stay as they were:
-- no "Approved", and unread until someone presses "Mark all read".
--
-- The audit log has the request id for every one of them, written at the same moment with the same
-- name and dates. This rebuilds each notification's text from its audit entry and, where the two are
-- equal, stores the request on the notification. A row that matches nothing is left alone.
with asked as (
  select
    a.entity_id as request_id,
    case a.entity when 'leave_request' then 'leave' when 'correction_request' then 'correction' else 'wfh' end as kind,
    a.created_at,
    case a.action
      when 'Request escalated' then regexp_replace(a.detail, '^(.*), (.*): no decision after (\d+) working days$', '\1''s \2 has waited \3 working days for a decision')
      when 'Leave requested' then regexp_replace(a.detail, '^(.*), (CL|PL|Unpaid leave) for (.*), [^,]*$', '\1 asked for \2, \3')
      when 'Correction requested' then regexp_replace(a.detail, '^(.*), ((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d+ [A-Za-z]+)\. .*$', '\1 asked to correct \2')
      when 'Client visit requested' then regexp_replace(a.detail, '^(.*), ((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d+ [A-Za-z]+)\. (.*)\. Left (\d+:\d+ [AP]M), out counted as .*$', '\1 left at \4 for a client visit (\3)')
      when 'Work from home requested' then regexp_replace(a.detail, '^(.*), (.*), [^,]*$', '\1 asked to work from home, \2')
    end as text
  from audit_log a
  where a.action in ('Request escalated', 'Leave requested', 'Correction requested', 'Client visit requested', 'Work from home requested')
    and a.entity in ('leave_request', 'correction_request', 'wfh_request')
    and a.entity_id is not null
), linked as (
  -- If one person asked twice for the same dates, the entry written closest in time is the right one.
  select distinct on (n.id) n.id, k.request_id, k.kind
  from notifications n
  join asked k on k.text = n.payload->>'text'
  where n.type in ('leave_requested', 'correction_requested', 'client_visit_requested', 'wfh_requested', 'request_escalated')
    and n.payload->>'requestId' is null
  order by n.id, abs(extract(epoch from (n.created_at - k.created_at)))
)
update notifications n
set payload = n.payload || jsonb_build_object('requestId', l.request_id, 'requestKind', l.kind)
from linked l
where n.id = l.id;
