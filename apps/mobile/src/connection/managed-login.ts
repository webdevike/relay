/**
 * Account sign-in to a managed Relay server is opt-in per bundle: `EXPO_PUBLIC_MANAGED_LOGIN=1`
 * (read at bundle time, like `EXPO_PUBLIC_RELAY_ONLY_HOST`). Unset, the Sign in entry, its route and
 * the pairing screen's Sign in button do not exist and the app behaves as before.
 */
export function managedLoginEnabled(raw: string | undefined): boolean {
  return raw?.trim() === "1";
}

export const MANAGED_LOGIN = managedLoginEnabled(process.env.EXPO_PUBLIC_MANAGED_LOGIN);
