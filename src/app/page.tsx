import { redirect } from 'next/navigation';
import { requireClinicUser } from '@/lib/auth/session';

export default async function Home() {
  const s = await requireClinicUser();
  redirect(s.permissions.has('dashboard.view') ? '/dashboard' : '/clients');
}
