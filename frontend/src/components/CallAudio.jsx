import { useState } from 'react';
import { Play } from 'lucide-react';
import api from '../api/client';
import { API_URL } from '../api/config';
import { messageFrom, useApp } from '../context/AppContext';

// Plays one stored call recording. The private link is only asked for when Play is pressed.
export default function CallAudio({ id, label = 'recording' }) {
  const { toast } = useApp();
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [unsupported, setUnsupported] = useState(false);

  const play = async (event) => {
    event.stopPropagation();
    setBusy(true);
    try {
      const { data } = (await api.get(`/api/v1/call-recordings/${id}/play`)).data;
      if (data.playable) setUrl(data.url.startsWith('/') ? `${API_URL}${data.url}` : data.url);
      else toast(data.reason, 'error');
    } catch (error) {
      toast(messageFrom(error), 'error');
    } finally {
      setBusy(false);
    }
  };

  if (unsupported) return <a href={url} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>Cannot play here. Open the file</a>;
  if (url) return <audio className="call-audio" controls autoPlay src={url} aria-label={label} onClick={(event) => event.stopPropagation()} onError={() => setUnsupported(true)} />;
  return <button className="btn secondary" type="button" aria-label={`Play ${label}`} disabled={busy} onClick={play}><Play size={14} /> {busy ? 'Opening…' : 'Play'}</button>;
}
