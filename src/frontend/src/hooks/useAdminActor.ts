import { useCallback, useEffect, useRef, useState } from "react";
import type { backendInterface } from "../backend";
import { createActorWithConfig } from "../config";
import { getSecretParameter } from "../utils/urlParams";

/**
 * useAdminActor — creates a dedicated backend actor for admin operations and
 * ensures _initializeAccessControlWithSecret is called before any mutation.
 *
 * Returns { actor, adminActorReady, isFetching }.
 * actor is null until adminActorReady is true — callers must wait.
 */
export function useAdminActor() {
  const [adminActorReady, setAdminActorReady] = useState(false);
  const [isFetching, setIsFetching] = useState(false);
  const adminActorRef = useRef<backendInterface | null>(null);
  // Use a stable ref to prevent duplicate concurrent inits
  const initInProgressRef = useRef(false);

  const initAdminActor = useCallback(async (forceNew = false) => {
    if (initInProgressRef.current && !forceNew) return;
    if (localStorage.getItem("admin_authenticated") !== "true") {
      return;
    }

    initInProgressRef.current = true;
    setIsFetching(true);
    setAdminActorReady(false);
    localStorage.removeItem("admin_actor_ready");

    try {
      const actor = await createActorWithConfig();
      adminActorRef.current = actor;

      const adminToken = getSecretParameter("caffeineAdminToken") || "";
      await actor._initializeAccessControlWithSecret(adminToken);

      setAdminActorReady(true);
      localStorage.setItem("admin_actor_ready", "true");
    } catch (err) {
      console.error("[useAdminActor] Init failed:", err);
      // Retry once after a short delay
      try {
        await new Promise((r) => setTimeout(r, 1000));
        const actor = adminActorRef.current ?? (await createActorWithConfig());
        adminActorRef.current = actor;
        const adminToken = getSecretParameter("caffeineAdminToken") || "";
        await actor._initializeAccessControlWithSecret(adminToken);
        setAdminActorReady(true);
        localStorage.setItem("admin_actor_ready", "true");
      } catch (retryErr) {
        console.error("[useAdminActor] Retry failed:", retryErr);
        setAdminActorReady(false);
      }
    } finally {
      initInProgressRef.current = false;
      setIsFetching(false);
    }
  }, []);

  // On mount: init immediately if already logged in
  useEffect(() => {
    if (localStorage.getItem("admin_authenticated") === "true") {
      void initAdminActor();
    }
  }, [initAdminActor]);

  // Listen for login signal changes (cross-tab via storage events)
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === "admin_token_init_needed" && e.newValue) {
        void initAdminActor(true);
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [initAdminActor]);

  // Poll for same-tab login signal (storage events don't fire in same tab)
  useEffect(() => {
    let lastSeen = localStorage.getItem("admin_token_init_needed");
    const tick = () => {
      const current = localStorage.getItem("admin_token_init_needed");
      if (current && current !== lastSeen) {
        lastSeen = current;
        void initAdminActor(true);
      }
    };
    const id = setInterval(tick, 300);
    return () => clearInterval(id);
  }, [initAdminActor]);

  // Return a proxy actor that auto-reinits on Unauthorized errors
  const getWrappedActor = useCallback((): backendInterface | null => {
    if (!adminActorReady || !adminActorRef.current) return null;

    // Return a proxy that catches Unauthorized and reinits
    return new Proxy(adminActorRef.current, {
      get(target, prop) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const orig = (target as any)[prop as string];
        if (typeof orig !== "function") return orig;
        return async (...args: unknown[]) => {
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return await (orig as (...a: unknown[]) => Promise<unknown>).apply(
              target,
              args,
            );
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (
              msg.toLowerCase().includes("unauthorized") ||
              msg.toLowerCase().includes("caller is not admin")
            ) {
              console.warn("[useAdminActor] Unauthorized — reinitializing...");
              setAdminActorReady(false);
              await initAdminActor(true);
              // Retry once after reinit
              if (adminActorRef.current) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                return await (adminActorRef.current as any)[prop as string](
                  ...args,
                );
              }
            }
            throw err;
          }
        };
      },
    });
  }, [adminActorReady, initAdminActor]);

  return {
    actor: getWrappedActor(),
    adminActorReady,
    isFetching,
  };
}
