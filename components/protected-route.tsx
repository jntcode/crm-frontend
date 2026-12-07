"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { isAuthenticated } from "@/lib/auth";

/**
 * Guards app routes. The auth state lives in localStorage, which does not
 * exist during server rendering, so the check runs after mount: that avoids
 * hydration mismatches and guarantees the redirect always happens client-side.
 * While the check is running a lightweight spinner shows instead of a blank
 * screen or an infinite skeleton.
 */
export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (isAuthenticated()) {
      setReady(true);
    } else {
      router.replace("/login");
    }
  }, [router]);

  if (!ready) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center" role="status" aria-label="Checking session">
        <div className="h-9 w-9 animate-spin rounded-full border-2 border-[var(--border)] border-t-[var(--accent)]" />
      </div>
    );
  }

  return <>{children}</>;
}
