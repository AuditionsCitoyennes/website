// How an account signs in, as the administration lists show it: from Auth's
// providers of the account's identities, which the account cannot write.

const LABELS: Record<string, string> = { email: "mot de passe", google: "Google" };

/** "mot de passe, Google"; a provider without a label is shown by its name. */
export function signInMethods(providers: readonly string[]): string {
  if (providers.length === 0) return "aucune";
  return providers.map((p) => (Object.hasOwn(LABELS, p) ? LABELS[p] : p)).join(", ");
}

/** Whether the account signs in with a password (it then chooses one once approved). */
export const signsInWithPassword = (providers: readonly string[]) => providers.includes("email");
