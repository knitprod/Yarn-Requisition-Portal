export const INTERNAL_AUTH_DOMAIN = 'yarnportal.local';

export function normalizeUserId(raw: string): string {
  return raw.toLowerCase().replace(/\s+/g, '').trim();
}

export function userIdToAuthEmail(userId: string): string {
  return `${normalizeUserId(userId)}@${INTERNAL_AUTH_DOMAIN}`;
}
