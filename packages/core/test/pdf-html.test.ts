import { describe, expect, it } from 'vitest';
import { messageToPrintableHtml } from '../src/export/pdf.js';
import type { MessageContent } from '../src/search/message.js';

describe('printable message document', () => {
  const message = {
    subject: 'Hello',
    from: 'a@example.org',
    to: 'b@example.org',
    cc: '',
    date: '2026-01-01T10:00:00Z',
    folderPath: 'INBOX',
    attachments: [],
    text: null,
    html: '<p>Hi</p><img src=x onerror="fetch(\'http://127.0.0.1:9/x\')"><img src=http://127.0.0.1:9/y>',
  } as unknown as MessageContent;

  it('puts a policy first in the head that forbids scripts and network access', () => {
    const html = messageToPrintableHtml(message);
    const head = html.slice(html.indexOf('<head>'));
    const csp = head.indexOf('Content-Security-Policy');
    expect(csp).toBeGreaterThan(-1);
    expect(csp).toBeLessThan(head.indexOf('<title>'));
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/script-src|connect-src/);
    expect(html).toContain('img-src data:');
  });
});
