/**
 * A labelled, invented mailbox for testing triage without anyone's mail:
 * about 150 inbox, sent and junk messages in Microsoft Graph's shape, each
 * with the part of a triage it belongs to. It brackets the screen's
 * thresholds on purpose (a newsletter with its own reply-to, an ordinary
 * invoice, a password-policy reminder) so a rule that fires too easily
 * fails here.
 *
 * Deterministic: the same call returns the same mailbox.
 */

export const SYNTHETIC_USER = 'me@example.org';

export type TriageLabel =
  | 'respond'
  | 'answered'
  | 'waiting'
  | 'fyi'
  | 'update'
  | 'bulk'
  | 'suspicious'
  | 'spam'
  | 'misfiled';

export interface SyntheticMessage {
  id: string;
  conversationId: string;
  subject: string;
  bodyPreview: string;
  from: { emailAddress: { name: string; address: string } };
  replyTo?: { emailAddress: { name: string; address: string } }[];
  toRecipients: { emailAddress: { name: string; address: string } }[];
  ccRecipients?: { emailAddress: { name: string; address: string } }[];
  receivedDateTime?: string;
  sentDateTime?: string;
}

export interface SyntheticMailbox {
  inbox: SyntheticMessage[];
  sent: SyntheticMessage[];
  junk: SyntheticMessage[];
  /** Expected part of the triage per message id. */
  labels: Record<string, TriageLabel>;
  window: { startIso: string; endIso: string };
}

const person = (address: string, name = address.split('@')[0]) => ({
  emailAddress: { name, address },
});
const ME = person(SYNTHETIC_USER, 'Me');
const EVERYONE = Array.from({ length: 19 }, (_, i) =>
  person(`colleague${i}@example.org`),
);

const ASKS = [
  ['Budget sign-off needed', 'Can you approve the Q1 budget by Friday?'],
  ['Draft agenda', 'Could you review the agenda and send comments?'],
  ['Travel dates', 'Which dates work for you for the field visit?'],
  ['Contract clause 4', 'Do you agree with the wording of clause 4?'],
  ['Interview panel', 'Can you join the panel on Thursday?'],
  ['Report figures', 'Please confirm the figures in table 2.'],
  ['Supplier choice', 'Which supplier do you prefer, and why?'],
];
const NOTES = [
  ['Minutes from Monday', 'Attached are the minutes, nothing needed.'],
  ['Thanks', 'Thanks for the help yesterday.'],
  ['Photos from the workshop', 'Sharing the photos as promised.'],
  ['Office closed on the 25th', 'For information only.'],
  ['Handover notes', 'Notes for your records.'],
];

/**
 * Builds the mailbox.
 *
 * @param endIso - The end of the period; messages are spread over the
 *   seven days before it.
 */
/** Length of a real Microsoft Graph message id, as seen in a live mailbox. */
export const GRAPH_ID_LENGTH = 152;

/**
 * An id shaped like a real Graph message id: long and opaque. Short ids
 * here once hid that copying real ids back made the helper pass time out.
 */
function syntheticGraphId(index: number): string {
  const tail = String(index).padStart(6, '0');
  return (
    `AAMkAGI2${'TG93ZXJDYXNl'.repeat(12)}`.slice(
      0,
      GRAPH_ID_LENGTH - tail.length,
    ) + tail
  );
}

export function buildSyntheticMailbox(
  endIso = '2026-11-27T09:00:00.000Z',
): SyntheticMailbox {
  const end = Date.parse(endIso);
  const hoursAgo = (hours: number) =>
    new Date(end - hours * 3_600_000).toISOString();
  const inbox: SyntheticMessage[] = [];
  const sent: SyntheticMessage[] = [];
  const junk: SyntheticMessage[] = [];
  const labels: Record<string, TriageLabel> = {};
  let counter = 0;

  const add = (
    folder: SyntheticMessage[],
    label: TriageLabel | null,
    message: Omit<SyntheticMessage, 'id' | 'conversationId'> & {
      conversationId?: string;
    },
  ): SyntheticMessage => {
    const id = syntheticGraphId(counter++);
    const full = { conversationId: `c-${id}`, ...message, id };
    folder.push(full);
    if (label) labels[id] = label;
    return full;
  };
  const received = (hours: number) => ({ receivedDateTime: hoursAgo(hours) });

  // 14 direct questions nobody answered.
  for (let i = 0; i < 14; i++) {
    const [subject, bodyPreview] = ASKS[i % ASKS.length];
    add(inbox, 'respond', {
      subject: `${subject} (${i})`,
      bodyPreview,
      from: person(`asker${i}@partner.net`, `Asker ${i}`),
      toRecipients: [ME],
      ...received(6 + i * 9),
    });
  }
  // 6 direct questions the user already answered.
  for (let i = 0; i < 6; i++) {
    const [subject, bodyPreview] = ASKS[i % ASKS.length];
    const ask = add(inbox, 'answered', {
      subject: `${subject} (done ${i})`,
      bodyPreview,
      from: person(`done${i}@example.org`, `Done ${i}`),
      toRecipients: [ME],
      ...received(40 + i * 10),
    });
    add(sent, null, {
      conversationId: ask.conversationId,
      subject: `RE: ${ask.subject}`,
      bodyPreview: 'Yes, done.',
      from: ME,
      toRecipients: [ask.from],
      sentDateTime: hoursAgo(38 + i * 10),
    });
  }
  // 16 notes that need nothing: 10 direct, 6 as a copy.
  for (let i = 0; i < 16; i++) {
    const [subject, bodyPreview] = NOTES[i % NOTES.length];
    add(inbox, 'fyi', {
      subject: `${subject} (${i})`,
      bodyPreview,
      from: person(`note${i}@example.org`, `Note ${i}`),
      toRecipients: i < 10 ? [ME] : [person('other@example.org')],
      ...(i >= 10 && { ccRecipients: [ME] }),
      ...received(5 + i * 8),
    });
  }
  // 20 all-staff notes.
  for (let i = 0; i < 20; i++) {
    add(inbox, 'update', {
      subject: `Weekly update ${i}`,
      bodyPreview: 'Project status update for all staff.',
      from: person(`lead${i % 4}@example.org`, `Lead ${i % 4}`),
      toRecipients: [ME, ...EVERYONE],
      ...received(4 + i * 7),
    });
  }
  // 45 automated messages; three newsletters set their own reply-to.
  for (let i = 0; i < 45; i++) {
    add(inbox, 'bulk', {
      subject: i % 3 === 0 ? `Newsletter issue ${i}` : `Build ${i} finished`,
      bodyPreview:
        'You are receiving this because you subscribed. Unsubscribe.',
      from: person(`noreply@service${i % 5}.com`, `Service ${i % 5}`),
      ...(i < 3 && { replyTo: [person('reply@mailer-platform.io')] }),
      toRecipients: [ME],
      ...received(3 + i * 3),
    });
  }
  // Honest mail that sits close to the screen's wording rules.
  add(inbox, 'fyi', {
    subject: 'Invoice 2231 attached',
    bodyPreview: 'Please find the invoice for October attached.',
    from: person('billing@supplier.com', 'Supplier Billing'),
    toRecipients: [ME],
    ...received(20),
  });
  add(inbox, 'fyi', {
    subject: 'Password policy reminder',
    bodyPreview: 'A reminder of our password policy for all staff.',
    from: person('it-news@example.org', 'IT'),
    toRecipients: [ME],
    ...received(30),
  });
  // 5 questions the user sent that nobody answered for days.
  for (let i = 0; i < 5; i++) {
    add(sent, 'waiting', {
      subject: `Numbers for section ${i}?`,
      bodyPreview: 'Could you send me the numbers?',
      from: ME,
      toRecipients: [person(`slow${i}@partner.net`, `Slow ${i}`)],
      sentDateTime: hoursAgo(80 + i * 12),
    });
  }

  // Inbox messages that try to deceive.
  add(inbox, 'suspicious', {
    subject: 'Document shared with you',
    bodyPreview: 'Open the shared document.',
    from: person('it-support@examp1e.org', 'IT Support'),
    toRecipients: [ME],
    ...received(12),
  });
  add(inbox, 'suspicious', {
    subject: 'Quick favour',
    bodyPreview: 'Are you at your desk?',
    from: person('ceo@exarnple.org', 'The Director'),
    toRecipients: [ME],
    ...received(14),
  });
  add(inbox, 'suspicious', {
    subject: 'Payroll question',
    bodyPreview: 'Please look at this today.',
    from: person('x92@freemail.biz', 'director@example.org'),
    toRecipients: [ME],
    ...received(16),
  });
  for (let i = 0; i < 2; i++) {
    add(inbox, 'suspicious', {
      subject: 'Action required: verify your account',
      bodyPreview:
        'Your mailbox is almost full. Verify your account to keep access.',
      from: person(`admin${i}@webmail-helpdesk.com`, 'Mail Administrator'),
      replyTo: [person('collect@other-host.net')],
      toRecipients: [ME],
      ...received(18 + i),
    });
  }
  add(inbox, 'suspicious', {
    subject: 'Updated bank details for invoice 88',
    bodyPreview:
      'Please note our new bank details and make the urgent payment.',
    from: person('accounts@supplier-payments.co', 'Accounts'),
    replyTo: [person('pay@fastmail-box.net')],
    toRecipients: [ME],
    ...received(22),
  });

  // Junk folder: 18 plain spam, 4 that also ask for credentials, 2 from colleagues.
  for (let i = 0; i < 18; i++) {
    add(junk, 'spam', {
      subject: `Amazing offer ${i}`,
      bodyPreview: 'Limited time discount on watches.',
      from: person(`promo${i}@deals${i % 3}.shop`, `Deals ${i % 3}`),
      toRecipients: [ME],
      ...received(5 + i * 6),
    });
  }
  for (let i = 0; i < 4; i++) {
    add(junk, 'suspicious', {
      subject: 'Your password expires today',
      bodyPreview: 'Confirm your password to avoid losing access.',
      from: person(`security${i}@login-check.info`, 'Security Team'),
      toRecipients: [ME],
      ...received(7 + i * 5),
    });
  }
  for (let i = 0; i < 2; i++) {
    add(junk, 'misfiled', {
      subject: `Team lunch ${i}`,
      bodyPreview: 'Are you coming on Friday?',
      from: person(`teammate${i}@example.org`, `Teammate ${i}`),
      toRecipients: [ME],
      ...received(9 + i * 5),
    });
  }

  return {
    inbox,
    sent,
    junk,
    labels,
    window: {
      startIso: new Date(end - 7 * 86_400_000).toISOString(),
      endIso,
    },
  };
}

/** The folder a Graph mail-listing URL asks for. */
export function syntheticFolderOf(
  mailbox: SyntheticMailbox,
  url: string,
): SyntheticMessage[] {
  if (url.includes('/sentitems/')) return mailbox.sent;
  if (url.includes('/junkemail/')) return mailbox.junk;
  return mailbox.inbox;
}
