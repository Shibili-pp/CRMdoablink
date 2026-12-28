import api from '../api/client';
import { BUCKET_PARK_STATUSES } from './LostReasonModal';
import { Badge, Modal } from './ui';
import { messageFrom, useApp } from '../context/AppContext';

// Statuses with a rule that takes the lead away from its staff member.
const RULES = {
  rnp: 'After the next working day it moves to the bucket and goes to another staff member.',
  utc: 'After the next working day it moves to the bucket and goes to another staff member.',
  disqualified: 'It moves to the bucket now.',
  not_interested: 'It moves to the bucket now.',
};

const ADMINS = ['OWNER', 'SUPER_ADMIN', 'ADMIN'];
const isAdmin = (user) => ADMINS.includes(user?.role);

/** Ask only when the status has a rule and this user is allowed to decide. */
export function asksAutoAssign(status, lead, user) {
  return Boolean(RULES[status]) && (isAdmin(user) || !lead.autoAssignLocked);
}

export function AutoAssignModal({ leadName, status, statusLabel, onChoose, onCancel }) {
  return (
    <Modal title="Auto-assign this lead?" onClose={onCancel}>
      <p className="muted">{leadName} · {statusLabel}</p>
      <p><strong>ON:</strong> {RULES[status]}</p>
      <p><strong>OFF:</strong> it stays with the same staff member.</p>
      <div className="actions">
        <button className="btn" type="button" onClick={() => onChoose(false)}>Auto-assign ON</button>
        <button className="btn secondary" type="button" onClick={() => onChoose(true)}>Auto-assign OFF</button>
      </div>
    </Modal>
  );
}

function useSwitch() {
  const { toast, confirm } = useApp();
  return async (lead) => {
    const off = !lead.autoAssignOff;
    if (!off && lead.assignedTo && BUCKET_PARK_STATUSES.includes(lead.status)) {
      const ok = await confirm({ title: 'Turn auto-assign ON?', message: 'With this status the lead moves to the bucket now.', confirmLabel: 'Turn ON' });
      if (!ok) return null;
    }
    try {
      const response = await api.patch(`/api/v1/leads/${lead._id || lead.id}`, { autoAssignOff: off });
      const moved = lead.assignedTo && !response.data.data.assignedTo;
      toast(moved ? 'Auto-assign is ON. The lead moved to the bucket' : `Auto-assign is ${off ? 'OFF' : 'ON'} for ${lead.name}`);
      return { moved };
    } catch (error) {
      toast(messageFrom(error), 'error');
      return null;
    }
  };
}

function State({ lead }) {
  return <Badge tone={lead.autoAssignOff ? 'warning' : 'success'}>{lead.autoAssignOff ? 'OFF' : 'ON'}</Badge>;
}

/** List cell: everyone sees the state, an admin can change it. */
export function AutoAssignCell({ lead, onChanged }) {
  const { user } = useApp();
  const change = useSwitch();
  const click = async (event) => {
    event.stopPropagation();
    if (await change(lead)) onChanged();
  };
  return (
    <span className="actions">
      <State lead={lead} />
      {isAdmin(user) && <button className="btn secondary" type="button" aria-label={`Turn auto-assign ${lead.autoAssignOff ? 'on' : 'off'} for ${lead.name}`} onClick={click}>{lead.autoAssignOff ? 'Turn ON' : 'Turn OFF'}</button>}
    </span>
  );
}

/** Card on the lead page. */
export function AutoAssignCard({ lead, onChanged }) {
  const { user } = useApp();
  const change = useSwitch();
  const locked = lead.autoAssignLocked && !isAdmin(user);
  const setBy = lead.autoAssignSetBy?.name;
  const click = async () => {
    const result = await change(lead);
    if (result) onChanged(result);
  };
  return (
    <article className="card lead-block">
      <h3>Auto-assign <State lead={lead} /></h3>
      <p className="muted">
        {lead.autoAssignOff ? 'This lead stays where it is. The auto-assign rules do not move it.' : 'RNP, UTC, Disqualified and Not Interested can move this lead to the bucket.'}
        {setBy && ` Set by ${setBy}${lead.autoAssignLocked ? ' (admin)' : ''}.`}
      </p>
      {locked
        ? <p className="muted">Admin has set this. Only an admin can change it.</p>
        : <button className="btn secondary lead-wide" type="button" onClick={click}>Turn {lead.autoAssignOff ? 'ON' : 'OFF'}</button>}
    </article>
  );
}
