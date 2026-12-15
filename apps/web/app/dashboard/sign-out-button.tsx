'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';

export default function SignOutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  return (
    <button
      type="button"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const { error } = await createClient().auth.signOut();
        if (error) {
          setBusy(false);
          setFailed(true);
          return;
        }
        router.push('/');
        router.refresh();
      }}
      className="linkish small"
    >
      {busy ? 'Signing out…' : failed ? 'Sign-out failed. Try again' : 'Sign out'}
    </button>
  );
}
