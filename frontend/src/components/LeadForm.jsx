import { useEffect, useState } from 'react';
import api from '../api/client';
import { Field } from './ui';
import { messageFrom, useApp } from '../context/AppContext';

const empty = { name: '', phone: '', alternatePhone: '', email: '', company: '', consultancyName: '', district: '', city: '', state: '', country: 'India', source: '', leadRole: '', firm: '', priority: 'high', expectedRevenue: 0, notes: '', comment: '', remarks: '' };

// The one form for a new lead. `phoneLocked` is for a number that comes from a call.
export default function LeadForm({ initial, phoneLocked = false, onSave }) {
  const { user, toast } = useApp();
  const clients = user?.managingClients || [];
  const [form, setForm] = useState({ ...empty, leadRole: clients.length === 1 ? clients[0] : '', ...initial });
  const [options, setOptions] = useState({ sources: [], leadRoles: [], leadFirms: [] });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.get('/api/v1/meta').then((response) => {
      const { sources = [], leadRoles = [], leadFirms = [] } = response.data.data;
      setOptions({ sources, leadRoles, leadFirms });
    }).catch((error) => toast(messageFrom(error), 'error'));
  }, []);

  const bind = (key) => ({ value: form[key], onChange: (event) => setForm({ ...form, [key]: event.target.value }) });

  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      await onSave({ ...form, name: form.name.trim(), expectedRevenue: Number(form.expectedRevenue) || 0 });
    } catch (error) {
      toast(messageFrom(error), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="form-grid" onSubmit={submit}>
      <Field label="Name"><input {...bind('name')} placeholder="Enter the name" minLength={2} required /></Field>
      <Field label="Phone"><input {...bind('phone')} readOnly={phoneLocked} required /></Field>
      <Field label="Client">
        <select aria-label="Client type" {...bind('leadRole')} required>
          <option value="">Choose</option>
          {options.leadRoles.map((role) => <option key={role.key} value={role.key}>{role.label}</option>)}
        </select>
      </Field>
      <Field label="Firm">
        <select aria-label="Firm" {...bind('firm')} required>
          <option value="">Choose</option>
          {options.leadFirms.map((firm) => <option key={firm.key} value={firm.key}>{firm.label}</option>)}
        </select>
      </Field>
      <Field label="Source">
        <select aria-label="Source" {...bind('source')} required>
          <option value="">Choose</option>
          {options.sources.map((source) => <option key={source}>{source}</option>)}
        </select>
      </Field>
      <Field label="Priority"><select {...bind('priority')}>{['low', 'medium', 'high', 'urgent'].map((item) => <option key={item}>{item}</option>)}</select></Field>
      <Field label="Alternate phone"><input {...bind('alternatePhone')} /></Field>
      <Field label="Email"><input type="email" {...bind('email')} /></Field>
      <Field label="Company"><input {...bind('company')} /></Field>
      <Field label="Consultancy name"><input {...bind('consultancyName')} /></Field>
      <Field label="District"><input {...bind('district')} /></Field>
      <Field label="City"><input {...bind('city')} /></Field>
      <Field label="State"><input {...bind('state')} /></Field>
      <Field label="Expected revenue"><input type="number" min="0" {...bind('expectedRevenue')} /></Field>
      <Field label="Comment" full><textarea {...bind('comment')} /></Field>
      <Field label="Remark" full><textarea {...bind('remarks')} /></Field>
      <Field label="Notes" full><textarea {...bind('notes')} /></Field>
      <div className="full actions"><button className="btn" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save lead'}</button></div>
    </form>
  );
}
