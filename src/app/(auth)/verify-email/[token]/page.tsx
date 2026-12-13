import { ActionForm } from '@/components/ActionForm';
import { confirmEmailAction } from '../actions';

export default async function ConfirmEmailPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return (
    <div className="auth">
      <div className="card">
        <h1>Confirm your email</h1>
        <p>One tap and you’re done.</p>
        <ActionForm action={confirmEmailAction} submitLabel="Confirm my email" pendingLabel="Confirming…">
          <input type="hidden" name="token" value={token} />
        </ActionForm>
      </div>
    </div>
  );
}
