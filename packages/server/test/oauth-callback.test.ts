import { describe, expect, it } from 'vitest';
import type { AmberChestApp } from '@amberchest/core';
import { AuthGuard } from '../src/auth.js';
import { createServer } from '../src/index.js';

describe('OAuth callback page', () => {
  async function setup(completeAuthorization: () => Promise<void> = async () => undefined) {
    const stub = {
      isInitialized: true,
      isUnlocked: true,
      oauth: { completeAuthorization },
    } as unknown as AmberChestApp;
    const auth = AuthGuard.fromEnvironment({ AMBERCHEST_UI_PASSWORD: 'admin-pw' });
    return createServer({ app: stub, auth });
  }

  it('escapes the error parameter and forbids scripts', async () => {
    const server = await setup();
    const response = await server.inject({
      method: 'GET',
      url: '/api/oauth/callback?error=' + encodeURIComponent('<script>alert(1)</script>'),
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('<script>');
    expect(response.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('escapes the message of a failed authorization', async () => {
    const server = await setup(async () => {
      throw new Error('<img src=x onerror=alert(1)>');
    });
    const response = await server.inject({ method: 'GET', url: '/api/oauth/callback?code=c&state=s' });
    expect(response.body).not.toContain('<img');
    expect(response.body).toContain('&lt;img');
  });
});
