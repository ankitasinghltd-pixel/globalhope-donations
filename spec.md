# GlobalHope Donations

## Current State

The app uses email/password login for the admin panel (`AdminPage.tsx`). After login, a localStorage key `admin_authenticated` is set to `"true"` and a timestamp is written to `admin_token_init_needed`. The `useActor` hook still wraps `InternetIdentityProvider` and reads `identity` from it, meaning the actor query key is always `["actor", "2vxsx-fae"]` (the anonymous principal). The actor is therefore always created anonymously and never has the admin token injected from the II path.

`useAdminActor` attempts to bridge the gap by polling localStorage every 500ms for `admin_token_init_needed` and calling `_initializeAccessControlWithSecret(adminToken)` on the anonymous actor. However there are several race conditions and bugs:

1. **`useActor` still depends on `useInternetIdentity`** — `identity` is always `undefined`, the actor query fires once and creates an anonymous actor with `staleTime: Infinity`. The actor is never recreated after login.
2. **`InternetIdentityProvider` is still wrapped around the entire app** in `main.tsx`, importing `@dfinity/auth-client` unnecessarily.
3. **`AdminPage.tsx` does `queryClient.removeQueries({ queryKey: ["actor"] })` after login** — this forces a new actor fetch, but the new actor is still anonymous and `_initializeAccessControlWithSecret` may not have run yet when the page navigates to `/admin/dashboard`, causing a race.
4. **`useAdminActor` uses `initializedForKeyRef`** to skip repeated init, but if the actor reference changes (because login triggered a cache clear) and initKey has not yet bumped, the `initializedForKeyRef.current === initKey` guard can skip initialization.
5. **`AdminCampaignFormPage`** uses `useIsCallerAdmin()` with a `refetchInterval: 2000` polling guard that redirects to `/admin` if the backend returns `false`. If init is slow, this can bounce the admin out before the token is set.
6. **No `adminActorReady` gate** — mutations (`createCampaign`, `updateCampaign`, `uploadImage`, `setCampaignStatus`, `setUpiQrCode`) can fire before `_initializeAccessControlWithSecret` completes, causing `Unauthorized` errors from the backend.

## Requested Changes (Diff)

### Add
- `adminActorReady: boolean` state exported from `useAdminActor` — becomes `true` only after `_initializeAccessControlWithSecret` resolves successfully.
- Auto-retry logic in `useAdminActor`: if the backend returns `Unauthorized` on any admin mutation, re-call `_initializeAccessControlWithSecret` and retry once.
- `useAdminActor` to listen to a `storage` event (cross-tab safe) in addition to polling, eliminating 500ms lag on same-tab login.
- On successful login in `AdminPage`, wait for actor invalidation to settle before navigating, so `useAdminActor` already has a fresh actor by the time dashboard mounts.

### Modify
- **`useActor.ts`** — Remove the `useInternetIdentity` import and dependency entirely. The hook should create an anonymous actor unconditionally (email/password app, no II). Remove the admin token injection from `useActor` (it belongs only in `useAdminActor`).
- **`useAdminActor.ts`** — Full rewrite: detect login state via localStorage, create a dedicated admin actor instance (separate from the anonymous actor used by `useActor`), call `_initializeAccessControlWithSecret` immediately on creation, export `adminActorReady`. Gate all returned actor access: return `null` actor until `adminActorReady === true`.
- **`main.tsx`** — Remove `InternetIdentityProvider` wrapper and import.
- **`AdminPage.tsx`** — After setting localStorage auth keys, wait for the admin actor to be ready before navigating (use a short polling check on the localStorage `admin_actor_ready` flag set by `useAdminActor`).
- **`AdminCampaignFormPage.tsx`** — Remove the `useIsCallerAdmin` polling redirect. Use `useAdminActor` readiness instead; block the form submit button until `adminActorReady`.
- **`useQueries.ts`** — All admin mutations (`useCreateCampaign`, `useUpdateCampaign`, `useDeleteCampaign`, `useSetCampaignStatus`, `useUploadImage`, `useSetUpiQrCode`, `useClearUpiQrCode`, `useSaveLegalPage`) must throw a descriptive error if actor is null (i.e. not yet ready) instead of silently failing.

### Remove
- `useInternetIdentity.ts` — entire file removed (or gutted to a no-op stub if any import would cause a build error; prefer full deletion).
- II-related imports: `@dfinity/auth-client`, `DelegationIdentity`, `isDelegationValid`, `II_URL` environment variable usage.
- The `InternetIdentityProvider` from `main.tsx`.

## Implementation Plan

1. Rewrite `useActor.ts` to remove II dependency; always return an anonymous actor. No admin token injection here.
2. Rewrite `useAdminActor.ts` with:
   - Dedicated actor instance (not shared with `useActor`)
   - `adminActorReady` boolean state (false until init resolves)
   - Immediate init on mount if already authenticated
   - `storage` event listener for cross-tab login
   - Retry on `Unauthorized` error (re-call init, then retry the mutation)
   - Sets `admin_actor_ready` in localStorage after successful init
3. Update `main.tsx` to remove `InternetIdentityProvider` import and wrapper.
4. Update `AdminPage.tsx` to poll `admin_actor_ready` in localStorage before navigating to dashboard, giving a max wait of 5 seconds.
5. Update `AdminCampaignFormPage.tsx` to remove the `useIsCallerAdmin` guard and instead disable the submit button based on `adminActorReady`.
6. Delete `useInternetIdentity.ts`.
7. Verify build passes.
