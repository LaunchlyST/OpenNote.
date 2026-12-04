/**
 * Desknoty's transactional email templates.
 *
 * Table-based HTML with inline styles (what every mail client renders the
 * same), a plain-text twin for clients that block HTML, and a hidden preheader
 * for the inbox preview line. Every value that reaches the HTML is escaped.
 */

export type EmailKind = 'reset-password' | 'verify-email' | 'test' | 'waitlist-welcome' | 'waitlist-signup' | 'waitlist-launch' | 'order-receipt' | 'welcome' | 'claim-link' | 'creator-invite'

/** What a template may fill in. `email` and `count` are used by the waitlist emails. */
export interface EmailData {
  url: string
  name?: string
  email?: string
  count?: number
  /** Receipt only: the amount actually charged, already formatted (e.g. £12.00). */
  amount?: string
}

export interface RenderedEmail {
  subject: string
  html: string
  text: string
}

const BRAND = {
  ink: '#191919',
  body: '#4a4a46',
  muted: '#8f8e8a',
  line: '#ececea',
  paper: '#f7f7f5',
  lime: '#bef264',
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

/** The Desknoty calendar mark, drawn with tables so it survives Outlook. */
function logo(): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0"><tr>
    <td style="width:28px;height:28px;border:1.5px solid ${BRAND.ink};border-radius:7px;border-top-width:7px;text-align:center;font:600 12px/18px Inter,Segoe UI,Arial,sans-serif;color:${BRAND.ink}">✓</td>
    <td style="padding-left:10px;font:600 17px/1 Inter,Segoe UI,Arial,sans-serif;color:${BRAND.ink};letter-spacing:-0.02em">Desknoty</td>
  </tr></table>`
}

function layout(opts: {
  preheader: string
  heading: string
  paragraphs: string[]
  action: string
  url: string
  footnote: string
}): string {
  const url = esc(opts.url)
  const font = 'Inter,Segoe UI,Helvetica,Arial,sans-serif'
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><title>${esc(opts.heading)}</title></head>
<body style="margin:0;padding:0;background:${BRAND.paper};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(opts.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.paper}"><tr><td align="center" style="padding:40px 16px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px">
    <tr><td style="padding:0 4px 20px">${logo()}</td></tr>
    <tr><td style="background:#ffffff;border:1px solid ${BRAND.line};border-radius:16px;padding:32px">
      <h1 style="margin:0 0 12px;font:600 22px/1.3 ${font};color:${BRAND.ink};letter-spacing:-0.02em">${esc(opts.heading)}</h1>
      ${opts.paragraphs.map((p) => `<p style="margin:0 0 14px;font:400 15px/1.6 ${font};color:${BRAND.body}">${esc(p)}</p>`).join('')}
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0 6px"><tr>
        <td style="border-radius:10px;background:${BRAND.ink}">
          <a href="${url}" style="display:inline-block;padding:12px 22px;font:600 15px/1 ${font};color:#ffffff;text-decoration:none;border-radius:10px">${esc(opts.action)}</a>
        </td></tr></table>
      <p style="margin:22px 0 0;padding-top:18px;border-top:1px solid ${BRAND.line};font:400 12px/1.6 ${font};color:${BRAND.muted}">
        If the button doesn't work, copy this link into your browser:<br>
        <a href="${url}" style="color:${BRAND.muted};word-break:break-all">${url}</a>
      </p>
    </td></tr>
    <tr><td style="padding:18px 4px 0;font:400 12px/1.6 ${font};color:${BRAND.muted}">${esc(opts.footnote)}</td></tr>
  </table>
</td></tr></table>
</body></html>`
}

function text(heading: string, paragraphs: string[], action: string, url: string, footnote: string): string {
  return [`Desknoty`, '', heading, '', ...paragraphs.flatMap((p) => [p, '']), `${action}:`, url, '', '—', footnote].join('\n')
}

export function renderEmail(kind: EmailKind, data: EmailData): RenderedEmail {
  const hello = data.name ? `Hi ${data.name},` : 'Hi,'
  const footnote = 'You received this email because of activity on your Desknoty account. Desknoty will never ask for your password by email.'

  const receiptFootnote = 'You received this email because you bought a digital product from a store hosted on Desknoty. Payments are processed by Stripe on the seller’s behalf.'
  const waitlistFootnote =
    kind === 'waitlist-signup'
      ? 'You receive these emails because this address is set as the Desknoty waitlist contact.'
      : 'You received this email because this address was added to the Desknoty waitlist. Reply to this email if that wasn’t you.'

  const spec = {
    'reset-password': {
      subject: 'Reset your Desknoty password',
      preheader: 'Use this link within one hour to choose a new password.',
      heading: 'Reset your password',
      paragraphs: [
        hello,
        'We received a request to reset the password for your Desknoty account. The link below works once and expires in one hour.',
        "If you didn't ask for this, you can safely ignore this email — your password won't change.",
      ],
      action: 'Choose a new password',
    },
    'verify-email': {
      subject: 'Confirm your Desknoty email',
      preheader: 'One click to finish setting up your Desknoty account.',
      heading: 'Confirm your email address',
      paragraphs: [hello, 'Thanks for signing up for Desknoty. Confirm your email address to finish creating your account.'],
      action: 'Confirm email',
    },
    welcome: {
      subject: 'Welcome to Desknoty',
      preheader: 'Your email is confirmed. Your account is ready.',
      heading: 'You’re all set',
      paragraphs: [hello, 'Your email address is confirmed and your Desknoty account is ready to use.'],
      action: 'Open Desknoty',
    },
    'claim-link': {
      subject: `Your download link: ${data.name ?? 'your free product'}`,
      preheader: `Open this link to get ${data.name ?? 'your free product'} from ${data.email ?? 'the store'}.`,
      heading: 'Your free download',
      paragraphs: [
        'Hi,',
        `You asked for ${data.name ?? 'a free product'} from ${data.email ?? 'a store on Desknoty'}. Open the button below to confirm this is your email and get your download.`,
        'The link is private to you and expires in 24 hours. If you didn’t ask for this, ignore this email.',
      ],
      action: 'Get my download',
    },
    'order-receipt': {
      subject: `Your download: ${data.name ?? 'your purchase'}`,
      preheader: `Thanks for buying from ${data.email ?? 'this store'}. Your download is ready.`,
      heading: 'Your download is ready',
      paragraphs: [
        'Hi,',
        `Thanks for buying ${data.name ?? 'your product'} from ${data.email ?? 'this store'}.${data.amount ? ` You paid ${data.amount}.` : ''} Payment is confirmed.`,
        'Use the button below any time to get a fresh download link. Keep this email: the link is private to your order.',
      ],
      action: 'Get your download',
    },
    'waitlist-welcome': {
      subject: 'You’re on the Desknoty waitlist',
      preheader: 'Thanks for joining. We’ll email you the moment Desknoty launches.',
      heading: 'You’re on the list',
      paragraphs: [
        'Hi,',
        'Thanks for joining the Desknoty waitlist. Desknoty is one place to write notes, plan tasks and keep track of what matters, without switching between apps.',
        'We’ll send you another email as soon as Desknoty launches, so you can be one of the first in. Nothing else to do for now.',
      ],
      action: 'Visit Desknoty',
    },
    'waitlist-signup': {
      subject: `New waitlist signup: ${data.email ?? 'someone'}`,
      preheader: `${data.email ?? 'Someone'} just joined the Desknoty waitlist.`,
      heading: 'Someone joined your waitlist',
      paragraphs: [
        `${data.email ?? 'A new visitor'} just joined the Desknoty waitlist.`,
        typeof data.count === 'number'
          ? `That makes ${data.count} ${data.count === 1 ? 'person' : 'people'} on the list.`
          : 'They were sent a welcome email.',
      ],
      action: 'Open Desknoty',
    },
    'waitlist-launch': {
      subject: 'Desknoty is launching — your access link',
      preheader: 'Desknoty is in beta. Use this link to open it.',
      heading: 'Desknoty is launching',
      paragraphs: [
        'Hi,',
        'You joined the Desknoty waitlist, and Desknoty is now in beta. Use the link below to open it — it signs you in to the beta automatically.',
        'Desknoty is one place to write notes, plan tasks and keep track of what matters, without switching between apps.',
      ],
      action: 'Open Desknoty',
    },
    'creator-invite': {
      subject: `${data.name ?? 'Someone'} invited you to their Desknoty Creator workspace`,
      preheader: 'Accept the invitation to join their Creator team.',
      heading: 'You’re invited to a Creator workspace',
      paragraphs: [
        'Hi,',
        `${data.name ?? 'A Desknoty Pro member'} invited ${data.email ?? 'you'} to help manage their Desknoty Creator workspace${data.amount ? ` as ${data.amount}` : ''}.`,
        'Creator is part of Desknoty Pro. Sign in (or create an account) with this email address, then accept the invitation. The link expires in 7 days.',
      ],
      action: 'Accept invitation',
    },
    test: {
      subject: 'Desknoty test email',
      preheader: 'Your Desknoty email setup is working.',
      heading: 'Your email setup works',
      paragraphs: ['This is a test from your Desknoty server. Password reset and verification emails are sent the same way.'],
      action: 'Open Desknoty',
    },
  }[kind]

  return {
    subject: spec.subject,
    html: layout({ ...spec, url: data.url, footnote: kind.startsWith('waitlist') ? waitlistFootnote : kind === 'order-receipt' || kind === 'claim-link' ? receiptFootnote : footnote }),
    text: text(spec.heading, spec.paragraphs, spec.action, data.url, kind.startsWith('waitlist') ? waitlistFootnote : kind === 'order-receipt' ? receiptFootnote : footnote),
  }
}
