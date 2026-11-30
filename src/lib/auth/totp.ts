import { authenticator } from 'otplib';

// RFC 6238 defaults (30s, 6 digits, SHA-1) for authenticator app compatibility.
// Allow one step of clock drift either side.
authenticator.options = { window: 1 };

export function newTotpSecret() {
  return authenticator.generateSecret(20);
}

export function totpUri(email: string, secret: string, issuer = 'Clinic CRM') {
  return authenticator.keyuri(email, issuer, secret);
}

export function verifyTotp(code: string, secret: string) {
  const clean = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  return authenticator.check(clean, secret);
}

export function currentTotp(secret: string) {
  return authenticator.generate(secret);
}
