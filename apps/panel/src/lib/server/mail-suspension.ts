/**
 * Mail of a suspended website. Mailcow's mailbox state 2, "Disallow login (incoming mail is still accepted)", refuses every login
 * path (IMAP, POP3, SMTP AUTH, Sieve, SOGo, ActiveSync, DAV, app passwords) while Postfix and Dovecot keep delivering, so no sender
 * gets a bounce. A domain set inactive would refuse its mail instead, so a domain is never switched off. Mailcow cuts no open
 * session and keeps a cached login up to five minutes. Checked against mailcow-dockerized 2026-11b (docs.mailcow.email and the
 * source: data/Dockerfiles/postfix/postfix.sh, data/web/inc/functions.auth.inc.php).
 *
 * Reading and changing are separate, so the caller records the list before the change: a change Mailcow applies but does not
 * confirm is still on record and can be undone.
 */
import { domainMailboxes, mailcowRequest, mailcowStatus, type MailboxState } from './mailcow';

type Options = Parameters<typeof mailcowRequest>[2];

/** Open: login and delivery. */
const OPEN: MailboxState = 1;
/** Login disallowed, mail still delivered. */
const LOGIN_DISALLOWED: MailboxState = 2;

/** The domain's open mailboxes, except those to keep open (the customer's own contact address). */
export async function mailToShut(domain: string, keepOpen: string[], opts: Options = {}): Promise<string[]> {
	const keep = new Set(keepOpen.map((address) => address.toLowerCase()));
	return (await domainMailboxes(domain, opts)).filter((row) => row.state === OPEN && !keep.has(row.address)).map((row) => row.address);
}

/** Of the recorded mailboxes, those still shut: one the team changed since stays as it is. */
export async function mailToReopen(domain: string, recorded: string[], opts: Options = {}): Promise<string[]> {
	if (!recorded.length) return [];
	const wanted = new Set(recorded.map((address) => address.toLowerCase()));
	return (await domainMailboxes(domain, opts)).filter((row) => row.state === LOGIN_DISALLOWED && wanted.has(row.address)).map((row) => row.address);
}

async function setState(addresses: string[], state: MailboxState, opts: Options): Promise<void> {
	if (addresses.length) await mailcowRequest('edit/mailbox', { items: addresses, attr: { active: String(state) } }, opts);
}

/** Disallows login on the mailboxes, in one change. */
export const shutMail = (addresses: string[], opts: Options = {}) => setState(addresses, LOGIN_DISALLOWED, opts);

/** Opens the mailboxes again, in one change. */
export const reopenMail = (addresses: string[], opts: Options = {}) => setState(addresses, OPEN, opts);

/** Whether the panel can reach Mailcow at all; without it a suspension leaves mail alone. */
export const mailEnabled = () => mailcowStatus().configured;
