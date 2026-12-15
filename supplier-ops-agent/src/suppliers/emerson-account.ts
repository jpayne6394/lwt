/**
 * Undefined preserves a legacy deployment. Once the orders account is selected,
 * never use another user's password, an old cookie, or a generic website/feed.
 * Stock and cart preparation both receive this one selection at process start.
 */
export function pinnedEmersonAccount(env: NodeJS.ProcessEnv): { username?: string; password?: string } | undefined {
  const login = env.SUPPLIER_ORDERS_USERNAME_EMERSON_ECOLOGICS;
  const secret = env.SUPPLIER_ORDERS_PASSWORD_EMERSON_ECOLOGICS;
  if (login === undefined && secret === undefined) return undefined;
  const username = login?.trim();
  if (!username || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(username)) return {};

  // A deliberately blank orders password must not fall through to a prior one.
  if (secret !== undefined) return secret.trim() ? { username, password: secret } : { username };

  const matches = (user: unknown, password: unknown): password is string =>
    typeof user === "string" && user.trim().toLowerCase() === username.toLowerCase()
    && typeof password === "string" && password.trim().length > 0;

  const direct = env.SUPPLIER_PASSWORD_EMERSON_ECOLOGICS;
  if (matches(env.SUPPLIER_USERNAME_EMERSON_ECOLOGICS, direct)) return { username, password: direct };
  try {
    const site: unknown = JSON.parse(env.SUPPLIER_WEBSITE_CONFIG_EMERSON_ECOLOGICS ?? "{}");
    if (site && typeof site === "object" && !Array.isArray(site) && "username" in site && "password" in site
      && matches(site.username, site.password)) return { username, password: site.password };
  } catch { /* A parser error may contain supplier secrets. Leave the account disconnected. */ }
  return { username };
}
