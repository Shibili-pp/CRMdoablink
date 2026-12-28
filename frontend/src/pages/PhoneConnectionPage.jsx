import { PhoneConnectionPanel } from '../components/PhoneConnection';
import { Page } from '../components/ui';

export default function PhoneConnectionPage() {
  return (
    <Page title="Phone connection" subtitle="Call history and call recordings from this phone">
      <PhoneConnectionPanel />
    </Page>
  );
}
