import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Bell, Contact, FolderOpen, Link2, PhoneCall, PhoneForwarded, Zap } from 'lucide-react';
import api from '../api/client';
import { useApp } from '../context/AppContext';
import { Badge } from './ui';

function readStatus() {
  try {
    return JSON.parse(window.OrbitNative.phoneStatus());
  } catch (_) {
    return null;
  }
}

/** What this phone is allowed to do. Null in a normal browser. Read again every 2 seconds, so a change shows at once. */
function usePhoneStatus() {
  const [status, setStatus] = useState(readStatus);
  useEffect(() => {
    if (!window.OrbitNative?.phoneStatus) return undefined;
    const timer = setInterval(() => setStatus(readStatus()), 2000);
    return () => clearInterval(timer);
  }, []);
  return status;
}

function recordingText({ chosen, folder, found, sent }) {
  if (!chosen) return 'Choose the folder where this phone saves call recordings.';
  if (!found) return `No recordings found in the folder "${folder}". Make a recorded call, or choose the right folder.`;
  return `${found} in the folder "${folder}". ${sent} sent to the CRM.`;
}

function partsOf(status) {
  const recordings = status.recordings || {};
  return [
    { key: 'callLog', icon: PhoneCall, name: 'Call history', ok: status.callLog, text: 'Lets the CRM read the calls made on this phone.' },
    { key: 'crm', icon: Link2, name: 'Link to the CRM', ok: status.linked, busy: status.connecting, text: 'Sends the calls of this phone under your name.' },
    { key: 'recordings', icon: FolderOpen, name: 'Call recordings', ok: Boolean(recordings.chosen && recordings.found), text: recordingText(recordings), change: 'Change folder' },
    { key: 'phoneState', icon: PhoneForwarded, name: 'Send right after a call', ok: status.phoneState, text: 'Lets the app notice when a call ends.' },
    { key: 'battery', icon: Zap, name: 'Run in the background', ok: status.battery, text: 'Sends calls while the app is closed.' },
    { key: 'contacts', icon: Contact, name: 'Contacts', ok: status.contacts, optional: true, text: 'Shows saved names beside the numbers.' },
    { key: 'notifications', icon: Bell, name: 'Notifications', ok: status.notifications, optional: true, text: 'Shows calls that wait for you.' },
  ];
}

const problemsOf = (status) => partsOf(status).filter((part) => !part.ok && !part.optional);
const connect = (part) => window.OrbitNative.connectPhone(part);
const when = (value) => (value ? new Date(value).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : 'not yet');

/** On a computer: the phones the CRM knows for this person. The permissions can only be changed on the phone. */
function KnownPhones() {
  const [phones, setPhones] = useState(null);
  useEffect(() => {
    api.get('/api/v1/android/sync-status')
      .then((response) => setPhones((response.data.data?.devices || []).filter((row) => row.status === 'active')))
      .catch(() => setPhones([]));
  }, []);
  return (
    <article className="card">
      <p>Open this page in the DoablinkOrbit app on your phone to check or connect it.</p>
      {phones?.map((phone) => (
        <div className="phone-part" key={phone._id}>
          <div className="phone-part-text">
            <strong>{phone.deviceName}</strong>
            <span className="muted">App {phone.appVersion || 'unknown'} · Last calls received: {when(phone.lastSyncAt)}</span>
          </div>
        </div>
      ))}
      {phones && !phones.length && <p className="muted">No phone is linked to your account.</p>}
    </article>
  );
}

export function PhoneConnectionPanel() {
  const status = usePhoneStatus();
  if (!status) return <KnownPhones />;
  const problems = problemsOf(status);
  return (
    <>
      <article className={`card phone-summary ${problems.length ? 'bad' : 'good'}`} role="status">
        <strong>{problems.length ? `${problems.length} thing${problems.length === 1 ? '' : 's'} to connect` : 'Everything is connected'}</strong>
        <span className="muted">Last sync: {when(status.lastSyncAt)}{status.lastSyncMessage ? ` · ${status.lastSyncMessage}` : ''}</span>
        <button className="btn secondary" type="button" onClick={() => connect('sync')}>Sync now</button>
      </article>
      <article className="card">
        {partsOf(status).map(({ key, icon: Icon, name, ok, busy, optional, text, change }) => (
          <div className="phone-part" key={key}>
            <Icon size={20} aria-hidden="true" />
            <div className="phone-part-text">
              <strong>{name}{optional ? ' (optional)' : ''}</strong>
              <span className="muted">{text}</span>
            </div>
            <div className="phone-part-state">
              <Badge tone={ok ? 'success' : optional ? '' : 'danger'}>{ok ? 'Connected' : 'Not connected'}</Badge>
              {!ok && <button className="btn" type="button" disabled={busy} aria-label={`Connect ${name}`} onClick={() => connect(key)}>{busy ? 'Connecting…' : 'Connect'}</button>}
              {ok && change && <button className="btn secondary" type="button" onClick={() => connect(key)}>{change}</button>}
            </div>
          </div>
        ))}
        {status.autostart && (
          <div className="phone-part">
            <div className="phone-part-text">
              <strong>Autostart</strong>
              <span className="muted">This phone can stop closed apps. Turn on Autostart for DoablinkOrbit in the phone settings. The app cannot check this for you.</span>
            </div>
            <div className="phone-part-state"><button className="btn secondary" type="button" onClick={() => connect('settings')}>Open settings</button></div>
          </div>
        )}
      </article>
    </>
  );
}

/** On every page of the app while something is not connected. */
export function PhoneBanner() {
  const { user } = useApp();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const status = usePhoneStatus();
  const [settled, setSettled] = useState(false);

  // A phone links itself a few seconds after signing in.
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), 6000);
    return () => clearTimeout(timer);
  }, []);

  if (!settled || !status || status.connecting || pathname === '/phone-connection') return null;
  if (!['STAFF', 'TEAM_LEADER'].includes(user?.role)) return null;
  const problems = problemsOf(status);
  if (!problems.length) return null;
  return (
    <div className="banner" role="status">
      <span><strong>This phone is not fully connected.</strong> {problems.map((part) => part.name).join(', ')}</span>
      <button className="btn" type="button" onClick={() => navigate('/phone-connection')}>Connect</button>
    </div>
  );
}
