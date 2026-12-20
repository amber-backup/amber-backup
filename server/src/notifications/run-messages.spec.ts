import { emailPreview, renderEmailHtml, renderTeamsCard } from './channel-registry';
import { buildCheckMessage, buildJobRunMessage } from './run-messages';

jest.mock('../config/configuration', () => ({
  loadConfig: () => ({ publicBaseUrl: 'https://amber.example.com/' }),
}));

const error =
  'cannot reach the repository server 192.0.2.4:8000 (i/o timeout): check the network or VPN between this host and the target. restic: unable to open config file: Head "http://***:***@192.0.2.4:8000/x/config": dial tcp 192.0.2.4:8000: i/o timeout';

const failedRun = () =>
  buildJobRunMessage({
    status: 'failed',
    jobName: 'Web (Offsite)',
    agentName: 'web01',
    snapshotId: null,
    error,
    startedAt: new Date('2026-12-20T00:20:22Z'),
    finishedAt: new Date('2026-12-20T00:34:35Z'),
  });

describe('buildJobRunMessage', () => {
  it('names the host and keeps the error out of the detail rows', () => {
    const msg = failedRun();
    expect(msg.meta).toEqual([
      { label: 'Job', value: 'Web (Offsite)' },
      { label: 'Status', value: 'Failed' },
      { label: 'Host', value: 'web01 (agent)' },
      { label: 'Duration', value: '14 min 13s' },
    ]);
    expect(msg.error).toBe(error);
    expect(msg.url).toBe('https://amber.example.com/#/jobs');
  });

  it('puts the error on lines of its own in the plain-text body', () => {
    expect(failedRun().body).toBe(
      `Job: Web (Offsite)\nStatus: Failed\nHost: web01 (agent)\nDuration: 14 min 13s\n\nError:\n${error}`,
    );
  });

  it('carries no error for a successful run on the server', () => {
    const msg = buildJobRunMessage({
      status: 'success',
      jobName: 'Local',
      agentName: null,
      snapshotId: 'abcdef1234567890',
      error: null,
      startedAt: new Date('2026-12-20T00:00:00Z'),
      finishedAt: new Date('2026-12-20T00:00:42Z'),
      attempt: 2,
    });
    expect(msg.error).toBeUndefined();
    expect(msg.body).toBe(
      'Job: Local\nStatus: Success\nHost: Amber server\nDuration: 42s\nSnapshot: abcdef12\nAttempts: 2',
    );
  });
});

describe('buildCheckMessage', () => {
  it('reports a damaged repository with its error', () => {
    const msg = buildCheckMessage('failed', 'Web', { level: 'quick', damaged: true }, 'pack x: not found', null, null);
    expect(msg.title).toBe('🚨 Repository damaged: Web');
    expect(msg.error).toBe('pack x: not found');
    expect(msg.body).toContain('\n\nError:\npack x: not found');
  });
});

describe('renderEmailHtml', () => {
  it('starts the body with a hidden preview line carrying the error', () => {
    const html = renderEmailHtml(failedRun());
    const body = html.slice(html.indexOf('<body'));
    const preheader = /^<body[^>]*><div style="display:none;[^"]*">([^<]*)<\/div>/.exec(body);
    expect(preheader?.[1]).toBe(
      'cannot reach the repository server 192.0.2.4:8000 (i/o timeout): check the network or VPN between this host and the target. restic: unable to open config file: Head &quot;http://***:***@192.0.2.4:8000/x/config&quot;: dial tcp 192…',
    );
    expect(html).toContain('<title>❌ Backup failed: Web (Offsite)</title>');
  });

  it('renders the error once, escaped, in a block of its own', () => {
    const html = renderEmailHtml({ ...failedRun(), error: 'Stat(<config/>) failed' });
    expect(html).toContain('Stat(&lt;config/&gt;) failed</div>');
    expect(html).not.toContain('<config/>');
    expect(html.match(/Stat\(&lt;config/g)).toHaveLength(2); // preheader + block
  });

  it('falls back to the body for the preview of a message without an error', () => {
    expect(emailPreview({ status: 'success', title: 't', body: 'a\n\nb', jobName: 'j', url: 'u' })).toBe('a b');
  });
});

describe('renderTeamsCard', () => {
  it('adds the error as a monospace block', () => {
    const card = renderTeamsCard(failedRun()) as {
      attachments: { content: { body: { type: string; text?: string; fontType?: string }[] } }[];
    };
    const blocks = card.attachments[0].content.body;
    expect(blocks).toContainEqual(expect.objectContaining({ text: error, fontType: 'Monospace' }));
  });
});
