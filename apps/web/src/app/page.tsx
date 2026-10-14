"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { api } from "@/lib/api";
import { readLanding } from "@/lib/landing";
import { useSession } from "@/lib/session";

export default function Home() {
  const router = useRouter();
  const { status } = useSession();
  useEffect(() => {
    if (status === "loading") return;
    if (status !== "anonymous") return router.replace(readLanding());
    api<{ setupRequired: boolean }>("GET", "/setup/status")
      .then((s) => router.replace(s.setupRequired ? "/setup" : "/login"))
      .catch(() => router.replace("/login"));
  }, [status, router]);
  return null;
}
