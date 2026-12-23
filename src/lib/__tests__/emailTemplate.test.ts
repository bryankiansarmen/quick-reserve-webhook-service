import { describe, expect, it } from 'vitest';
import { escapeHtml, renderBookingEmail } from '../emailTemplate';

const base = {
  heading: 'Heading',
  name: 'Sam',
  introHtml: '<p>Intro</p>',
  rows: [['Label', 'Value']] as [string, string][],
};

describe('escapeHtml', () => {
  it('escapes the five HTML-significant characters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});

describe('renderBookingEmail', () => {
  it('escapes HTML in heading, name, row labels, row values and footer', () => {
    const html = renderBookingEmail({
      heading: '<h1>head</h1>',
      name: '<b>Sam</b>',
      introHtml: '<p>Intro</p>',
      rows: [['<i>L</i>', '<script>V</script>']],
      footer: '<u>foot</u>',
    });

    expect(html).not.toMatch(/<(b|i|u|script)>/);
    expect(html).toContain('&lt;h1&gt;head&lt;/h1&gt;');
    expect(html).toContain('Hi &lt;b&gt;Sam&lt;/b&gt;,');
    expect(html).toContain('&lt;i&gt;L&lt;/i&gt;');
    expect(html).toContain('&lt;script&gt;V&lt;/script&gt;');
    expect(html).toContain('&lt;u&gt;foot&lt;/u&gt;');
  });

  it('inserts introHtml as given', () => {
    expect(renderBookingEmail({ ...base, introHtml: '<p>Hi <strong>there</strong></p>' })).toContain(
      '<p>Hi <strong>there</strong></p>'
    );
  });

  it('omits the footer paragraph when none is given', () => {
    expect(renderBookingEmail(base)).not.toContain('font-size: 14px');
    expect(renderBookingEmail({ ...base, footer: 'Bye' })).toContain('font-size: 14px;">Bye</p>');
  });
});
