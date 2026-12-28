import api from '../api/client';
import LeadForm from './LeadForm';
import { Modal } from './ui';
import { useApp } from '../context/AppContext';

// `call` needs id, phoneDisplay and contactName. The lead goes to the employee who made the call.
export default function AddLeadFromCall({ call, onClose, onAdded }) {
  const { toast, user } = useApp();
  const save = async (form) => {
    const response = await api.post(`/api/v1/calls/${call.id}/create-lead`, form);
    toast(response.data.message);
    onAdded(response.data.data);
  };
  return (
    <Modal title="Add to Lead Management" onClose={onClose}>
      <p className="muted">
        {user?.role === 'STAFF' ? 'This number will be added to your leads.' : 'This number will be added to the leads of the employee who made this call.'}
        {!call.contactName && ' It has no name saved in the phone, so enter one.'}
      </p>
      <LeadForm initial={{ name: call.contactName || '', phone: call.phoneDisplay }} phoneLocked onSave={save} />
    </Modal>
  );
}
