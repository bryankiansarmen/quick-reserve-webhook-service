export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface BookingEmailInput {
  heading: string;
  name: string;
  /** Raw HTML placed after the greeting. Build it with `escapeHtml`. */
  introHtml: string;
  rows: [label: string, value: string][];
  footer?: string;
  /**
   * Keep the divider under the last row. The request emails have always drawn
   * it; the confirmation and cancellation emails have not.
   */
  dividerAfterLastRow?: boolean;
}

const CELL = 'padding: 8px;';
const DIVIDER = ' border-bottom: 1px solid #eee;';

/**
 * The one layout shared by every booking email. Everything is escaped except
 * `introHtml`.
 */
export function renderBookingEmail(input: BookingEmailInput): string {
  const rows = input.rows
    .map(([label, value], index) => {
      const divider = index < input.rows.length - 1 || input.dividerAfterLastRow ? DIVIDER : '';
      return `<tr><td style="${CELL}${divider} font-weight: bold;">${escapeHtml(label)}</td><td style="${CELL}${divider}">${escapeHtml(value)}</td></tr>`;
    })
    .join('');
  const footer = input.footer
    ? `<p style="color: #666; font-size: 14px;">${escapeHtml(input.footer)}</p>`
    : '';
  return `
    <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #1a1a1a;">
      <h1 style="color: #4f46e5;">${escapeHtml(input.heading)}</h1>
      <p>Hi ${escapeHtml(input.name)},</p>
      ${input.introHtml}
      <table style="border-collapse: collapse; margin: 16px 0; width: 100%;">${rows}</table>
      ${footer}
    </div>
  `;
}
